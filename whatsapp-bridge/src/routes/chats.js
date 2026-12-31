const express = require('express');
const router = express.Router();
const logger = require('../logger');

// Read-only chat access for agent connectors (e.g. Muse).
// All routes sit behind the bearer-token middleware in server.js.
module.exports = (whatsappClient) => {
    const ready = (res) => {
        if (!whatsappClient.isReady) {
            res.status(503).json({ error: 'WhatsApp client not ready' });
            return false;
        }
        return true;
    };

    // GET /bridge/chats?limit=50&q=name
    router.get('/', async (req, res) => {
        if (!ready(res)) return;
        try {
            const limit = Math.min(parseInt(req.query.limit) || 50, 200);
            const q = (req.query.q || '').toLowerCase();
            let chats = await whatsappClient.client.getChats();
            if (q) chats = chats.filter(c => (c.name || '').toLowerCase().includes(q));
            res.json({
                chats: chats.slice(0, limit).map(c => ({
                    id: c.id._serialized,
                    name: c.name || null,
                    isGroup: c.isGroup,
                    unreadCount: c.unreadCount,
                    lastMessageAt: c.timestamp ? new Date(c.timestamp * 1000).toISOString() : null,
                    lastMessage: c.lastMessage ? c.lastMessage.body : null
                }))
            });
        } catch (error) {
            logger.error('Error listing chats:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // GET /bridge/chats/search/messages?q=text&limit=20  (searches recent messages across chats)
    router.get('/search/messages', async (req, res) => {
        if (!ready(res)) return;
        const q = (req.query.q || '').toLowerCase();
        if (!q) return res.status(400).json({ error: 'Missing q' });
        try {
            const limit = Math.min(parseInt(req.query.limit) || 20, 100);
            const chats = await whatsappClient.client.getChats();
            const hits = [];
            for (const chat of chats.slice(0, 50)) {
                const messages = await chat.fetchMessages({ limit: 50 });
                for (const m of messages) {
                    if ((m.body || '').toLowerCase().includes(q)) {
                        hits.push({
                            chatId: chat.id._serialized,
                            chatName: chat.name || null,
                            fromMe: m.fromMe,
                            body: m.body,
                            timestamp: new Date(m.timestamp * 1000).toISOString()
                        });
                        if (hits.length >= limit) break;
                    }
                }
                if (hits.length >= limit) break;
            }
            res.json({ query: q, hits });
        } catch (error) {
            logger.error('Error searching messages:', error);
            res.status(500).json({ error: error.message });
        }
    });


    // GET /bridge/chats/:id/messages?limit=50
    router.get('/:id/messages', async (req, res) => {
        if (!ready(res)) return;
        try {
            const limit = Math.min(parseInt(req.query.limit) || 50, 200);
            const chat = await whatsappClient.client.getChatById(req.params.id);
            const messages = await chat.fetchMessages({ limit });
            res.json({
                chatId: req.params.id,
                messages: messages.map(m => ({
                    id: m.id._serialized,
                    fromMe: m.fromMe,
                    author: m.author || m.from,
                    body: m.body,
                    type: m.type,
                    timestamp: new Date(m.timestamp * 1000).toISOString()
                }))
            });
        } catch (error) {
            logger.error('Error fetching messages:', error);
            res.status(500).json({ error: error.message });
        }
    });

    // POST /bridge/chats/:id/read  (mark chat as read)
    router.post('/:id/read', async (req, res) => {
        if (!ready(res)) return;
        try {
            const chat = await whatsappClient.client.getChatById(req.params.id);
            const ok = await chat.sendSeen();
            res.json({ chatId: req.params.id, markedRead: !!ok });
        } catch (error) {
            logger.error('Error marking chat read:', error);
            res.status(500).json({ error: error.message });
        }
    });

    return router;
};
