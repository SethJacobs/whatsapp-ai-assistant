// Decides which of the account owner's own messages may reach the assistant.

// '15551234567:12@c.us' -> '15551234567'
const userPart = (jid) => String(jid || '').split('@')[0].split(':')[0];

const normalizeBody = (body) => String(body || '').replace(/\r\n/g, '\n').trim();

/**
 * True only for the owner's "message yourself" chat. Anything unrecognised is
 * treated as a message to someone else, so it is never forwarded.
 */
function isSelfChat(message, selfUsers) {
    const to = String(message.to || '');
    if (!to.endsWith('@c.us') && !to.endsWith('@lid')) return false;
    const toUser = userPart(to);
    if (!toUser) return false;
    return selfUsers.has(toUser) || toUser === userPart(message.from);
}

/**
 * Remembers what the bridge itself sent, so replies are not fed back in as new
 * messages. Matches on text only: WhatsApp may report the recipient as a phone
 * number or as a LID.
 */
class RecentSends {
    constructor(holdMs = 60000) {
        this.holdMs = holdMs;
        this.counts = new Map();
    }

    // Call before sending. Call the returned function once the send settles.
    track(body) {
        const key = normalizeBody(body);
        this.counts.set(key, (this.counts.get(key) || 0) + 1);
        return () => {
            const timer = setTimeout(() => {
                const left = (this.counts.get(key) || 1) - 1;
                if (left > 0) this.counts.set(key, left);
                else this.counts.delete(key);
            }, this.holdMs);
            timer.unref?.();
        };
    }

    has(body) {
        return this.counts.has(normalizeBody(body));
    }
}

module.exports = { isSelfChat, RecentSends, userPart };
