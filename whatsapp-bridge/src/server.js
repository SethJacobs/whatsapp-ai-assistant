const express = require('express');
const WhatsAppClient = require('./whatsapp-client');
const logger = require('./logger');
const auth = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(auth);

// Initialize WhatsApp client
const whatsappClient = new WhatsAppClient();

// Routes
const sendRoute = require('./routes/send')(whatsappClient);
const qrRoute = require('./routes/qr')(whatsappClient);
const webhookRoute = require('./routes/webhook')(whatsappClient);
const healthRoute = require('./routes/health')(whatsappClient);
const chatsRoute = require('./routes/chats')(whatsappClient);

app.use('/bridge/send', sendRoute);
app.use('/bridge/qr', qrRoute);
app.use('/bridge/webhook', webhookRoute);
app.use('/bridge/health', healthRoute);
app.use('/bridge/chats', chatsRoute);

// Root endpoint
app.get('/', (req, res) => {
    res.json({
        name: 'WhatsApp Bridge API',
        version: '1.0.0',
        endpoints: {
            send: 'POST /bridge/send',
            qr: 'GET /bridge/qr',
            webhook: 'POST /bridge/webhook',
            health: 'GET /bridge/health',
            chats: 'GET /bridge/chats',
            messages: 'GET /bridge/chats/:id/messages',
            search: 'GET /bridge/chats/search/messages?q='
        }
    });
});

// Error handler
app.use((err, req, res, next) => {
    logger.error('Unhandled error:', err);
    res.status(500).json({
        error: 'Internal server error',
        message: err.message
    });
});

// Start server
app.listen(PORT, async () => {
    logger.info(`WhatsApp Bridge listening on port ${PORT}`);

    // Set webhook URL from environment variable
    const webhookUrl = process.env.WEBHOOK_URL;
    if (webhookUrl) {
        whatsappClient.setWebhook(webhookUrl);
        logger.info(`Webhook configured: ${webhookUrl}`);
    } else {
        logger.warn('No WEBHOOK_URL configured - messages will not be forwarded');
    }

    // Initialize WhatsApp client
    try {
        await whatsappClient.initialize();
    } catch (error) {
        logger.error('Failed to initialize WhatsApp client:', error);
    }
});

// Graceful shutdown
process.on('SIGINT', async () => {
    logger.info('Shutting down gracefully...');
    if (whatsappClient.client) {
        await whatsappClient.client.destroy();
    }
    process.exit(0);
});

process.on('SIGTERM', async () => {
    logger.info('Shutting down gracefully...');
    if (whatsappClient.client) {
        await whatsappClient.client.destroy();
    }
    process.exit(0);
});
