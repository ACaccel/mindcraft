// Who answers a line of open chat when several bots hear it: the rules (router.js), the gathering of the bots'
// reports, and the MindServer's side of it over its socket, with sockets standing in for agent processes.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { io as connect } from 'socket.io-client';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-router-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const { route, mentions, ChatRouter } = await import('../../src/mindcraft/router.js');
const mindserver = await import('../../src/mindcraft/mindserver.js');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const bot = (name, more = {}) => ({ name, nicknames: [], distance: null, looked_at: false, idle: false, spoke_ago_ms: null, ...more });
const konata = (more) => bot('Konata_ac', { nicknames: ['此方', 'Konata'], ...more });
const kagami = (more) => bot('Kagami_ac', { nicknames: ['鏡', 'Kagami'], ...more });
const tsukasa = (more) => bot('Tsukasa_ac', { nicknames: ['司'], ...more });

test('a name in Latin letters has to be a word of its own, others are found anywhere', () => {
    assert.equal(mentions('ann, come here', ['Ann']), true);
    assert.equal(mentions('I cannot come', ['Ann']), false);
    assert.equal(mentions('hey Konata_ac!', ['Konata_ac']), true);
    assert.equal(mentions('此方你過來', ['此方']), true);
    assert.equal(mentions('過來', ['此方', '']), false);
});

test('a named bot answers, and several when several are named', () => {
    const bots = [konata({ distance: 3 }), kagami({ distance: 50 }), tsukasa()];
    assert.deepEqual(route('鏡，幫我挖這裡', bots), { names: ['Kagami_ac'], rule: 'named' });
    assert.deepEqual(route('此方和司去砍樹', bots).names, ['Konata_ac', 'Tsukasa_ac']);
    assert.deepEqual(route('kagami come', bots).names, ['Kagami_ac']);
});

test('a word for everyone is answered by all', () => {
    const bots = [konata(), kagami(), tsukasa()];
    assert.deepEqual(route('大家來幫忙', bots), { names: ['Kagami_ac', 'Konata_ac', 'Tsukasa_ac'], rule: 'everyone' });
    assert.equal(route('hello everyone', bots).rule, 'everyone');
});

test('without a name the one the speaker just spoke with answers, then the one looked at, then the nearest', () => {
    assert.deepEqual(route('然後呢', [konata({ distance: 2 }), kagami({ distance: 40, spoke_ago_ms: 30000 })]), { names: ['Kagami_ac'], rule: 'partner' });
    // a talk that ended long ago does not hold
    assert.deepEqual(route('然後呢', [konata({ distance: 2 }), kagami({ distance: 40, spoke_ago_ms: 10 * 60000 })]), { names: ['Konata_ac'], rule: 'nearest' });
    assert.deepEqual(route('這個幫我拿', [konata({ distance: 2 }), kagami({ distance: 9, looked_at: true })]), { names: ['Kagami_ac'], rule: 'looked at' });
    assert.deepEqual(route('過來', [konata({ distance: 12 }), kagami({ distance: 5 }), tsukasa()]), { names: ['Kagami_ac'], rule: 'nearest' });
});

test('with nobody near an idle bot answers, and someone always does', () => {
    assert.deepEqual(route('有人在嗎', [konata({ distance: 60 }), kagami({ idle: true }), tsukasa({ idle: true })]), { names: ['Kagami_ac'], rule: 'idle' });
    assert.deepEqual(route('有人在嗎', [konata({ distance: 60 }), kagami({ distance: 30 })]), { names: ['Kagami_ac'], rule: 'fallback' });
    assert.deepEqual(route('有人在嗎', [tsukasa(), konata()]), { names: ['Konata_ac'], rule: 'fallback' });
    assert.deepEqual(route('hi', []), { names: [], rule: 'nobody' });
});

test('the reports of one line are gathered, and one bot is told to answer', async () => {
    const routed = [];
    const router = new ChatRouter({ wait_ms: 40, onRouted: (speaker, text, decided) => routed.push(decided.names) });
    const answers = await Promise.all([
        router.heard('steve', 'come here', konata({ distance: 9 })),
        router.heard('steve', 'come here', kagami({ distance: 4 })),
        router.heard('steve', 'come here', tsukasa()),
    ]);
    assert.deepEqual(answers, [false, true, false]);
    assert.deepEqual(routed, [['Kagami_ac']]);
    // a bot that reports after the others were answered answers only if it was named
    assert.equal(await router.heard('steve', 'come here', bot('Late_ac', { distance: 1 })), false);
    router.heard('steve', '司 come', konata());
    await sleep(60);
    assert.equal(await router.heard('steve', '司 come', tsukasa()), true);
});

test('bots that answer one line are given turns', async () => {
    const router = new ChatRouter({ wait_ms: 5000, expected: () => 2 });
    const answers = await Promise.all([router.heard('steve', '大家過來', konata()), router.heard('steve', '大家過來', kagami())]);
    assert.deepEqual(answers, [true, true]);
    const first = ['Konata_ac', 'Kagami_ac'].find(name => router.turnOf('steve', '大家過來', name).length === 0);
    const second = first === 'Konata_ac' ? 'Kagami_ac' : 'Konata_ac';
    assert.deepEqual(router.turnOf('steve', '大家過來', second), [first]);
    // one that heard the line late answers after both; a line nobody reported has no turns
    assert.deepEqual(router.turnOf('steve', '大家過來', 'Tsukasa_ac'), [first, second]);
    assert.deepEqual(router.turnOf('steve', 'something else', 'Konata_ac'), []);
});

test('the same words said again a moment later are answered again', async () => {
    const router = new ChatRouter({ wait_ms: 5000, expected: () => 2 });
    const once = await Promise.all([router.heard('steve', 'hi', konata({ idle: true })), router.heard('steve', 'hi', kagami())]);
    const again = await Promise.all([router.heard('steve', 'hi', konata({ idle: true })), router.heard('steve', 'hi', kagami())]);
    assert.deepEqual(once, [true, false]);
    assert.deepEqual(again, [true, false]);
});

test('with every bot heard from the choice does not wait', async () => {
    const router = new ChatRouter({ wait_ms: 5000, expected: () => 2 });
    const began = Date.now();
    const answers = await Promise.all([router.heard('steve', 'hi', konata({ idle: true })), router.heard('steve', 'hi', kagami())]);
    assert.deepEqual(answers, [true, false]);
    assert.ok(Date.now() - began < 1000);
});

// ---- over the MindServer's socket

const PORT = 8143;
const settingsFor = (name) => ({ host: '127.0.0.1', port: 25565, minecraft_version: 'auto', auth: 'offline', base_profile: 'survival', profile: { name, model: 'test-model' } });
mindserver.createMindServer(false, PORT, { agent_control: { createAgent: () => {}, stopAgent: () => {}, startAgent: () => {}, destroyAgent: () => {} } });
const sockets = [];
async function agentSocket(name) {
    mindserver.registerAgent(settingsFor(name));
    const socket = connect(`http://localhost:${PORT}`);
    sockets.push(socket);
    await new Promise(resolve => socket.on('connect', resolve));
    socket.emit('login-agent', name);
    return socket;
}
after(async () => { for (const socket of sockets) socket.close(); await mindserver.closeMindServer(); });

test('the MindServer answers each agent that heard a line, and takes its name from the connection', async () => {
    const ann = await agentSocket('Ann_ac');
    const bo = await agentSocket('Bo_ac');
    await sleep(50);
    const ask = (socket, text, report) => new Promise(resolve => socket.emit('chat-heard', 'steve', text, report, resolve));
    // a report can not pass for another agent's
    const [a, b] = await Promise.all([
        ask(ann, 'dig here', { name: 'Bo_ac', nicknames: [], distance: 3 }),
        ask(bo, 'dig here', { nicknames: [], distance: 8 }),
    ]);
    assert.deepEqual([a, b], [{ answer: true, after: [] }, { answer: false, after: [] }]);
    const [c, d] = await Promise.all([ask(ann, 'bo_ac dig here', { distance: 3 }), ask(bo, 'bo_ac dig here', { distance: 8 })]);
    assert.deepEqual([c, d], [{ answer: false, after: [] }, { answer: true, after: [] }]);
    // both are spoken to: one answers after the other
    const [e, f] = await Promise.all([ask(ann, 'everyone dig here', { distance: 3 }), ask(bo, 'everyone dig here', { distance: 8 })]);
    assert.deepEqual([e.answer, f.answer], [true, true]);
    assert.deepEqual([e.after, f.after].sort((x, y) => x.length - y.length), [[], [e.after.length ? 'Bo_ac' : 'Ann_ac']]);
    // a page, which is no agent, is refused
    const page = connect(`http://localhost:${PORT}`);
    sockets.push(page);
    await new Promise(resolve => page.on('connect', resolve));
    assert.ok((await ask(page, 'hi', {})).error);
});
