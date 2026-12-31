const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const logger = require('./logger');

class WhatsAppClient {
    constructor() {
        this.client = null;
        this.qrCode = null;
        this.isReady = false;
        this.webhookUrl = null;
        this.sentMessages = new Set(); // Track messages sent by bot
        this.initializeClient();
    }

    initializeClient() {
        this.client = new Client({
            authStrategy: new LocalAuth({
                dataPath: './.wwebjs_auth'
            }),
            puppeteer: {
                headless: true,
                protocolTimeout: 600000,
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-accelerated-2d-canvas',
                    '--no-first-run',
                    '--no-zygote',
                    '--disable-gpu'
                ]
            }
        });

        this.setupEventHandlers();
    }

    setupEventHandlers() {
        this.client.on('qr', (qr) => {
            logger.info('QR Code received, scan to authenticate');

            // Display in terminal
            qrcodeTerminal.generate(qr, { small: true });

            // Generate data URI for API
            qrcode.toDataURL(qr, (err, url) => {
                if (err) {
                    logger.error('Failed to generate QR code:', err);
                } else {
                    this.qrCode = url;
                }
            });
        });

        this.client.on('ready', () => {
            logger.info('WhatsApp client is ready!');
            this.isReady = true;
            this.qrCode = null;
        });

        this.client.on('authenticated', () => {
            logger.info('WhatsApp client authenticated');
        });

        this.client.on('auth_failure', (msg) => {
            logger.error('Authentication failure:', msg);
        });

        this.client.on('disconnected', (reason) => {
            logger.warn('WhatsApp client disconnected:', reason);
            this.isReady = false;
        });

        this.client.on('message', async (message) => {
            await this.handleIncomingMessage(message);
        });

        this.client.on('message_create', async (message) => {
            // Handle fromMe messages (bot responses OR user self-messages)
            if (message.fromMe) {
                const messageKey = `${message.to}:${message.body}`;

                // Check if this is a message we sent (bot response)
                if (this.sentMessages.has(messageKey)) {
                    logger.debug('Bot response sent:', message.body);
                    return; // Don't forward bot responses
                }

                // DEBUG: Log message properties to understand structure
                const botNumber = this.client.info?.wid?.user;
                logger.info(`[DEBUG] fromMe message - from: ${message.from}, to: ${message.to}, botNumber: ${botNumber}, body: ${message.body.substring(0, 50)}`);

                // For now, forward all fromMe messages (except bot responses)
                // TODO: Filter to only self-messages once we understand the message structure
                logger.debug('Forwarding fromMe message');
                await this.handleIncomingMessage(message);
            }
        });
    }

    async handleIncomingMessage(message) {
        try {
            // Ignore status updates
            if (message.from === 'status@broadcast') {
                return;
            }

            const isGroup = message.from.includes('@g.us');
            const source = isGroup ? `group ${message.from}` : message.from;
            logger.info(`Received message from ${source}: ${message.body}`);

            // Forward to webhook if configured
            if (this.webhookUrl) {
                await this.forwardToWebhook(message);
            }
        } catch (error) {
            logger.error('Error handling incoming message:', error);
        }
    }

    async forwardToWebhook(message) {
        try {
            const isGroup = message.from.includes('@g.us');

            let payload = {
                from: message.from,
                text: message.body,
                timestamp: message.timestamp,
                isGroup: isGroup
            };

            if (isGroup) {
                // Group message
                const chat = await message.getChat();
                const contact = await message.getContact();
                // contact.id resolves to the real phone-based JID even when the
                // raw message envelope uses a privacy LID (contact.number is
                // misleadingly the LID itself, not the phone number - don't use it).
                const resolvedParticipant = contact.id?._serialized || message.author;

                payload.groupId = message.from;
                payload.groupName = chat.name || 'Unknown Group';
                payload.participant = resolvedParticipant; // Sender's phone number
                payload.name = contact.pushname || contact.name || resolvedParticipant;

                logger.debug(`Group message: ${chat.name} from ${contact.pushname || resolvedParticipant}`);
            } else {
                // Individual message
                const contact = await message.getContact();
                const resolvedFrom = contact.id?._serialized || message.from;
                payload.from = resolvedFrom;
                payload.name = contact.pushname || contact.name || resolvedFrom;
            }

            const response = await fetch(this.webhookUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            if (!response.ok) {
                logger.error(`Webhook returned ${response.status}`);
            } else {
                logger.debug(`Message forwarded to webhook successfully`);
            }
        } catch (error) {
            logger.error('Error forwarding to webhook:', error);
        }
    }

    async initialize() {
        logger.info('Initializing WhatsApp client...');
        await this.client.initialize();
    }

    async sendMessage(to, message) {
        if (!this.isReady) {
            throw new Error('WhatsApp client is not ready');
        }

        // Format chat ID (ensure it's in WhatsApp format)
        let chatId = to;
        if (!to.includes('@')) {
            // Individual chat - add @c.us
            chatId = to.replace(/[^0-9]/g, '') + '@c.us';
        }
        // Groups already have @g.us, so pass through as-is

        // Track this message to prevent echo in message_create
        const messageKey = `${chatId}:${message}`;
        this.sentMessages.add(messageKey);

        // Clean up after 5 seconds (message_create should fire immediately)
        setTimeout(() => {
            this.sentMessages.delete(messageKey);
        }, 5000);

        // Resolve phone-number chats to LID for new contacts (WhatsApp LID migration)
        if (chatId.endsWith('@c.us')) {
            try {
                const res = await this.client.getContactLidAndPhone([chatId]);
                logger.info('LID resolve ' + JSON.stringify(res)); if (res && res[0] && res[0].lid) chatId = res[0].lid;
            } catch (e) { logger.warn('getNumberId failed: ' + e.message); }
        }
        await this.client.sendMessage(chatId, message);

        const isGroup = chatId.includes('@g.us');
        logger.info(`Message sent to ${isGroup ? 'group' : 'individual'} ${chatId}`);
    }

    setWebhook(url) {
        this.webhookUrl = url;
        logger.info(`Webhook URL set to: ${url}`);
    }

    getStatus() {
        return {
            ready: this.isReady,
            hasQr: !!this.qrCode,
            authenticated: this.client?.authStrategy?.authenticated || false
        };
    }

    getQrCode() {
        return {
            qr_code: this.qrCode,
            status: this.isReady ? 'ready' : (this.qrCode ? 'pending' : 'initializing')
        };
    }

    async getInfo() {
        if (!this.isReady) {
            return null;
        }

        const info = this.client.info;

        // Try to get battery level if available (not all versions support this)
        let battery = null;
        try {
            if (typeof this.client.getBatteryLevel === 'function') {
                battery = await this.client.getBatteryLevel();
            }
        } catch (error) {
            // Battery level not available, skip it
        }

        return {
            phone: info.wid.user,
            platform: info.platform,
            pushname: info.pushname,
            battery: battery
        };
    }
}

module.exports = WhatsAppClient;
