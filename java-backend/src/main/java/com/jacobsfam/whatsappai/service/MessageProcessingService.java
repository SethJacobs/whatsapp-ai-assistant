package com.jacobsfam.whatsappai.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.jacobsfam.whatsappai.model.ChatContext;
import com.jacobsfam.whatsappai.model.ExecutionContext;
import com.jacobsfam.whatsappai.model.Tool;
import com.jacobsfam.whatsappai.model.ToolExecutionResult;
import com.jacobsfam.whatsappai.model.dto.*;
import com.jacobsfam.whatsappai.service.bridge.WhatsAppBridgeClient;
import com.jacobsfam.whatsappai.service.conversation.ConversationService;
import com.jacobsfam.whatsappai.service.gateway.GatewayClient;
import com.jacobsfam.whatsappai.service.routing.MessageRouter;
import com.jacobsfam.whatsappai.service.security.SecurityService;
import com.jacobsfam.whatsappai.service.tools.ToolExecutor;
import com.jacobsfam.whatsappai.service.tools.ToolRegistry;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.nio.file.*;
import java.time.*;
import java.time.format.DateTimeFormatter;

/**
 * Service for async message processing with proper transaction management.
 * Contains all business logic for processing WhatsApp messages.
 */
@Service
@Slf4j
public class MessageProcessingService {

    // Hard caps so a free model cannot loop tool calls forever (Jan 1 2027 incident:
    // 16+ memory-tool rounds, never replied). A reply is ALWAYS sent.
    static final int MAX_TOOL_ROUNDS = 1; // Ezra is Muse stand-in; 1 round max (Jan 1)
    static final long MESSAGE_DEADLINE_MS = 150_000; // 45s tool round + 90s final answer
    static final String FALLBACK_REPLY =
        "I'm here \u2014 covering for Muse. The model timed out; ask me again.";

    @Autowired
    private WhatsAppBridgeClient bridgeClient;

    @Autowired
    private SecurityService securityService;

    @Autowired
    private ConversationService conversationService;

    @Autowired
    private MessageRouter messageRouter;

    @Autowired
    private GatewayClient gatewayClient;

    @Autowired
    private ToolRegistry toolRegistry;

    @Autowired
    private ToolExecutor toolExecutor;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private com.jacobsfam.whatsappai.service.memory.MemoryExtractionService memoryExtractionService;

    /**
     * Process message asynchronously with proper transaction management.
     * The @Transactional annotation ensures Hibernate session is available
     * throughout the async execution, preventing LazyInitializationException.
     */
    @Async
    @Transactional
    public void processMessageAsync(WhatsAppMessage message) {
        boolean isGroup = Boolean.TRUE.equals(message.getIsGroup());
        String source = isGroup ? "group " + message.getGroupId() : message.getFrom();

        try {
            String responseText = processMessage(message);

            // Only send response if not null (null = unauthorized or read-only)
            if (responseText != null) {
                String recipient = isGroup ? message.getGroupId() : message.getFrom();
                bridgeClient.sendMessage(recipient, responseText);
            }

        } catch (Exception e) {
            log.error("Error processing message from {}", source, e);

            // Only send sanitized error messages to authorized users
            String sender = isGroup ? message.getParticipant() : message.getFrom();
            if (securityService.isPhoneAllowed(sender)) {
                String recipient = isGroup ? message.getGroupId() : message.getFrom();
                // Sanitize error - don't expose internal details
                bridgeClient.sendMessage(recipient,
                    "❌ Sorry, something went wrong processing your request.");
            }
        }
    }

    /**
     * Main message processing logic.
     */
    private String processMessage(WhatsAppMessage message) {
        String messageText = message.getText();
        boolean isGroup = Boolean.TRUE.equals(message.getIsGroup());

        // Determine chat ID and sender
        String chatId = isGroup ? message.getGroupId() : message.getFrom();
        String senderPhone = isGroup ? message.getParticipant() : message.getFrom();

        // Get chat context (authorization + permissions)
        ChatContext chatContext = securityService.getChatContext(chatId, senderPhone);

        if (chatContext == null) {
            // Not authorized - silently ignore
            log.warn("Unauthorized access attempt from {} (group: {}) - ignoring message",
                    senderPhone, isGroup);
            return null;
        }

        // Check if read-only mode
        if (chatContext.isReadOnly()) {
            log.info("Read-only group {} - processing for context but not responding", chatId);
            processForContext(message, chatContext);
            return null;
        }

        // Create execution context
        ExecutionContext context = ExecutionContext.builder()
            .userPhone(senderPhone)
            .sessionId(UUID.randomUUID().toString())
            .groupId(isGroup ? message.getGroupId() : null)
            .isGroup(isGroup)
            .build();

        // Route message (command vs LLM)
        MessageRouter.RouteResult routeResult = messageRouter.route(messageText, context);

        // Handle command
        if (routeResult.isCommand()) {
            autoLog(messageText, routeResult.getResponse(), List.of(), false);
            return routeResult.getResponse();
        }

        // Handle routing error
        if (routeResult.isError()) {
            return routeResult.getResponse();
        }

        // Handle LLM (natural language query)
        return processLlmMessage(message, context);
    }

    private String processLlmMessage(WhatsAppMessage message, ExecutionContext context) {
        String userPhone = message.getFrom();
        long deadline = System.currentTimeMillis() + MESSAGE_DEADLINE_MS;

        consumeHandoffFreshFlag(userPhone);
        List<ChatMessage> history = conversationService.getConversationHistory(userPhone);
        history.add(ChatMessage.user(message.getText()));

        Set<String> seenToolCalls = new HashSet<>();
        List<String> toolsUsed = new ArrayList<>();
        boolean fallbackUsed = false;
        ChatMessage assistantMessage = null;

        for (int round = 0; ; round++) {
            boolean toolsAllowed = round < MAX_TOOL_ROUNDS
                && System.currentTimeMillis() < deadline;
            if (!toolsAllowed && round > 0) {
                // Final forced-answer call: no tools offered.
                history.add(ChatMessage.system(
                    "Tool budget exhausted. Answer Seth now in plain text. "
                    + "Do not request tools. Be brief and direct."));
            }
            ChatCompletionRequest.ChatCompletionRequestBuilder req =
                ChatCompletionRequest.builder().messages(history);
            if (toolsAllowed) {
                req.tools(toolRegistry.getToolDefinitionsForGateway());
            } else {
                req.toolChoice("none");
            }
            try {
                assistantMessage = gatewayClient.chat(req.build(), toolsAllowed ? 45 : 90).getFirstMessage();
            } catch (Exception e) {
                log.error("Gateway call failed round {}: {}", round, e.getMessage());
                if (toolsAllowed) {
                    // Tool round failed/timed out: still try forced final answer.
                    continue;
                }
                fallbackUsed = true;
                assistantMessage = ChatMessage.assistant(FALLBACK_REPLY);
                break;
            }
            boolean wantsTools = assistantMessage != null
                && assistantMessage.getToolCalls() != null
                && !assistantMessage.getToolCalls().isEmpty();
            if (!wantsTools) break;
            if (!toolsAllowed) {
                log.warn("Model requested tools after cap/deadline; using fallback reply");
                fallbackUsed = true;
                assistantMessage = ChatMessage.assistant(
                    assistantMessage.getContent() != null
                        && !assistantMessage.getContent().isBlank()
                        ? assistantMessage.getContent() : FALLBACK_REPLY);
                break;
            }
            history.add(assistantMessage);
            executeToolCalls(assistantMessage, history, context, seenToolCalls, toolsUsed);
            if (System.currentTimeMillis() >= deadline) {
                log.warn("Message deadline exceeded after tool round {}", round);
                // loop once more with toolsAllowed=false for forced answer,
                // unless that call itself would be too late
                if (System.currentTimeMillis() > deadline + 30_000) {
                    assistantMessage = ChatMessage.assistant(FALLBACK_REPLY);
                    break;
                }
            }
        }

        if (assistantMessage == null || assistantMessage.getContent() == null
                || assistantMessage.getContent().isBlank()) {
            fallbackUsed = true;
            assistantMessage = ChatMessage.assistant(FALLBACK_REPLY);
        }
        autoLog(message.getText(), assistantMessage.getContent(), toolsUsed, fallbackUsed);
        try {
            conversationService.saveConversation(userPhone, history);
            conversationService.addMessage(userPhone, assistantMessage);
            List<ChatMessage> recent = new ArrayList<>(history);
            recent.add(assistantMessage);
            memoryExtractionService.extractAndStore(recent);
        } catch (Exception e) {
            log.error("Failed to save conversation (reply still sent): {}", e.getMessage());
        }
        return assistantMessage.getContent();
    }

    private void executeToolCalls(ChatMessage assistantMessage, List<ChatMessage> history,
                                  ExecutionContext context, Set<String> seenToolCalls, List<String> toolsUsed) {
        for (ToolCall toolCall : assistantMessage.getToolCalls()) {
            String toolName = toolCall.getFunction().getName();
            String argumentsJson = toolCall.getFunction().getArguments();
            String dedupeKey = toolName + ":" + argumentsJson;
            if (!seenToolCalls.add(dedupeKey)) {
                log.warn("Duplicate tool call suppressed: {}", dedupeKey);
                history.add(ChatMessage.tool(toolCall.getId(), toolName,
                    "Duplicate tool call suppressed. You already have this result. "
                    + "Stop calling tools and answer Seth in plain text now."));
                continue;
            }
            toolsUsed.add(toolName);
            log.info("Executing tool: {} with args: {}", toolName, argumentsJson);
            Tool tool = toolRegistry.getTool(toolName);
            if (tool == null) {
                history.add(ChatMessage.tool(toolCall.getId(), toolName,
                    "Error: Unknown tool. Answer in plain text."));
                continue;
            }
            Map<String, Object> arguments;
            try {
                arguments = objectMapper.readValue(argumentsJson, Map.class);
            } catch (Exception e) {
                history.add(ChatMessage.tool(toolCall.getId(), toolName,
                    "Error: Invalid arguments format. Answer in plain text."));
                continue;
            }
            ExecutionContext toolContext = context.toBuilder()
                .toolCallId(toolCall.getId()).build();
            ToolExecutionResult result;
            try {
                result = toolExecutor.execute(tool, arguments, toolContext);
            } catch (Exception e) {
                log.error("Tool {} threw: {}", toolName, e.getMessage());
                history.add(ChatMessage.tool(toolCall.getId(), toolName,
                    "Error: tool failed. Answer Seth in plain text with what you know."));
                continue;
            }
            String resultContent = result.isSuccess()
                ? result.getOutput()
                : "Error: " + result.getErrorMessage()
                    + ". Do not retry this tool; answer in plain text.";
            history.add(ChatMessage.tool(toolCall.getId(), toolName, resultContent));
            log.info("Tool {} executed with result: {}", toolName,
                result.isSuccess() ? "success" : "error");
        }
    }

    /** Handover: sync script touches /app/data/.handoff-fresh; clear stale
     *  conversation so Ezra starts with system+handoff only. */
    private void consumeHandoffFreshFlag(String userPhone) {
        try {
            Path flag = Path.of(System.getenv().getOrDefault("HANDOFF_FRESH_FLAG", "/app/data/.handoff-fresh"));
            if (Files.isRegularFile(flag)) {
                Files.deleteIfExists(flag);
                conversationService.clearConversation(userPhone);
                log.info("Handoff fresh flag consumed; conversation cleared");
            }
        } catch (Exception e) {
            log.warn("Handoff fresh flag check failed: {}", e.getMessage());
        }
    }

    /** Auto-log in code (model never reliably wrote it). Never blocks reply. */
    private void autoLog(String incoming, String reply, List<String> tools, boolean fallback) {
        try {
            Path f = Path.of(System.getenv().getOrDefault("EZRA_LOG_FILE", "/app/data/ezra-log.md"));
            if (f.getParent() != null) Files.createDirectories(f.getParent());
            String ts = ZonedDateTime.now(ZoneId.of("America/New_York"))
                .format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss z"));
            String entry = "\n## " + ts + (fallback ? " [FALLBACK]" : "") + "\n"
                + "- Seth: " + trunc(incoming, 500) + "\n"
                + "- Ezra: " + trunc(reply, 1000) + "\n"
                + "- Tools: " + (tools.isEmpty() ? "none" : String.join(", ", tools)) + "\n";
            Files.writeString(f, entry, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (Exception e) {
            log.warn("ezra-log append failed: {}", e.getMessage());
        }
    }

    private static String trunc(String s, int max) {
        if (s == null) return "";
        String one = s.replaceAll("\\s+", " ").trim();
        return one.length() <= max ? one : one.substring(0, max) + "...";
    }

    /**
     * Process message from read-only groups for context building.
     */
    private void processForContext(WhatsAppMessage message, ChatContext chatContext) {
        String chatId = chatContext.getChatId();
        String senderName = message.getName() != null ? message.getName() : "Unknown";
        String messageText = message.getText();

        // Format message with sender name for group context
        String contextMessage = String.format("[%s]: %s", senderName, messageText);

        // Save to conversation history
        ChatMessage userMessage = ChatMessage.user(contextMessage);
        conversationService.addMessage(chatId, userMessage);

        log.debug("Saved read-only message from group {} for context", chatContext.getDisplayName());
    }
}
