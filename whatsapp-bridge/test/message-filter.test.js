const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

// Stand-ins so the client can be tested without WhatsApp or Chromium.
class FakeClient extends EventEmitter {
    constructor() {
        super();
        this.info = { wid: { user: '15550001111', _serialized: '15550001111@c.us' } };
        this.onSend = () => {};
    }
    async getContactLidAndPhone([id]) {
        return [{ lid: id === '15550001111@c.us' ? '999888@lid' : '777666@lid' }];
    }
    async sendMessage(to, body) { await this.onSend(to, body); }
}
const stubs = {
    'whatsapp-web.js': { Client: FakeClient, LocalAuth: class {} },
    qrcode: {}, 'qrcode-terminal': {},
    './logger': { info() {}, warn() {}, error() {}, debug() {} }
};
const load = Module._load;
Module._load = (name, ...rest) => stubs[name] || load(name, ...rest);
const WhatsAppClient = require('../src/whatsapp-client');

async function setup() {
    const wa = new WhatsAppClient();
    const forwarded = [];
    wa.handleIncomingMessage = async (m) => forwarded.push(m.body);
    wa.client.emit('ready');
    await new Promise(setImmediate);
    return { wa, forwarded };
}
const mine = (to, body, from = '15550001111@c.us') => ({ fromMe: true, from, to, body });

test('forwards notes to self, by phone number or LID', async () => {
    const { wa, forwarded } = await setup();
    wa.client.emit('message_create', mine('15550001111@c.us', 'by phone'));
    wa.client.emit('message_create', mine('999888@lid', 'by lid'));
    assert.deepEqual(forwarded, ['by phone', 'by lid']);
});

test('never forwards messages to other people, groups or status', async () => {
    const { wa, forwarded } = await setup();
    for (const to of ['15552223333@c.us', '777666@lid', '123-456@g.us', 'status@broadcast', undefined]) {
        wa.client.emit('message_create', mine(to, 'private'));
    }
    assert.deepEqual(forwarded, []);
});

test('replies to self do not loop, even when WhatsApp reports a LID', async () => {
    const { wa, forwarded } = await setup();
    wa.client.onSend = (to, body) => wa.client.emit('message_create', mine(to, body + '\n'));
    await wa.sendMessage('15550001111@c.us', 'reply');
    wa.client.emit('message_create', mine('15550001111@c.us', 'reply')); // late echo
    assert.deepEqual(forwarded, []);
});

test('own chat is recognised if the LID lookup fails; others stay blocked', async () => {
    const wa = new WhatsAppClient();
    const forwarded = [];
    wa.handleIncomingMessage = async (m) => forwarded.push(m.body);
    wa.client.getContactLidAndPhone = async () => { throw new Error('nope'); };
    wa.client.emit('ready');
    await new Promise(setImmediate);
    wa.client.emit('message_create', mine('999888@lid', 'self', '999888@lid'));
    wa.client.emit('message_create', mine('777666@lid', 'other', '999888@lid'));
    assert.deepEqual(forwarded, ['self']);
});
