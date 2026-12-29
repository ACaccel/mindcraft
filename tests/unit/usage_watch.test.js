// The usage notice: the count over the last hour (usage_watch.js), and the MindServer having one agent say it, with
// sockets that stand in for the agent processes. No Minecraft server and no model.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { io as connect } from 'socket.io-client';
import { UsageWatch, fillUsageNotice } from '../../src/mindcraft/usage_watch.js';
import * as mindserver from '../../src/mindcraft/mindserver.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';
import { Prompter } from '../../src/models/prompter.js';

// the MindServer writes its firehose under ./bots: a folder of this test's own
globalThis.process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-usage-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const HOUR = 60 * 60 * 1000;

/** The thresholds reported by `count` requests at this time. */
const fired = (watch, thresholds, count, now, name = 'ann') =>
    Array.from({ length: count }, () => watch.record(name, thresholds, now)?.threshold).filter(Boolean);

test('each threshold fires once on the way up', () => {
    assert.deepEqual(fired(new UsageWatch(), [3, 5], 8, 0), [3, 5]);
});

test('a threshold fires again only after the total has fallen clearly below it', () => {
    const watch = new UsageWatch();
    assert.deepEqual(fired(watch, [10], 10, 0), [10]);
    // one leaves the window and one comes: the total stays around the threshold, and that is not said again
    for (let i = 1; i <= 5; i++) {
        watch.requests.shift();
        assert.deepEqual(fired(watch, [10], 1, i * 1000), []);
    }
    // an hour later all of them are gone, and the way up is said anew
    assert.deepEqual(fired(watch, [10], 9, 2 * HOUR), []);
    assert.deepEqual(fired(watch, [10], 1, 2 * HOUR + 1000), [10]);
});

test('the window slides', () => {
    const watch = new UsageWatch();
    fired(watch, [3], 2, 0);
    assert.deepEqual(fired(watch, [3], 1, HOUR), [], 'the two of an hour ago do not count');
    assert.equal(watch.requests.length, 1, 'and are not kept');
});

test('the requests of all bots are summed, and listed by bot', () => {
    const watch = new UsageWatch();
    watch.record('bo', [4], 0); watch.record('ann', [4], 0); watch.record('bo', [4], 0);
    assert.deepEqual(watch.record('bo', [4], 0), { threshold: 4, total: 4, by_bot: { bo: 3, ann: 1 } });
});

test('no thresholds, nothing is said', () => {
    assert.deepEqual(fired(new UsageWatch(), [], 50, 0), []);
});

test('the notice is filled in, the bot with the most first', () => {
    assert.equal(fillUsageNotice('$TOTAL requests: $BY_BOT', { total: 4, by_bot: { ann: 1, bo: 3 } }), '4 requests: bo 3、ann 1');
});

test('an agent without a MindServer connection reports to nobody', () => {
    assert.doesNotThrow(() => serverProxy.reportModelRequest('ann'));
});

test('every request is reported, one that fails or gives no usage too', async () => {
    const reported = [];
    serverProxy.socket = { emit: (...args) => reported.push(args) };
    const ask = (request) => Prompter.prototype._ask.call({ agent: { name: 'ann' } }, {}, 'chat', request);
    try {
        await ask(() => Promise.resolve('hi'));
        await assert.rejects(ask(() => Promise.reject(new Error('no answer'))));
    } finally {
        serverProxy.socket = null;
    }
    assert.deepEqual(reported, [['model-request', 'ann'], ['model-request', 'ann']]);
});

const PORT = 8149;
mindserver.createMindServer(false, PORT);
const sockets = [];
after(async () => { sockets.forEach(socket => socket.close()); await mindserver.closeMindServer(); });

/** A socket in place of an agent process: in the game if `login`, and keeping what it is told to say. */
async function fakeAgent(name, login) {
    mindserver.registerAgent({ profile: { name }, usage_notice: { per_hour: [2, 4], text: '$TOTAL: $BY_BOT' } });
    const socket = connect(`http://localhost:${PORT}`);
    sockets.push(socket);
    const said = [];
    socket.on('say', text => said.push(text));
    await new Promise(resolve => socket.on('connect', resolve));
    socket.emit(login ? 'login-agent' : 'connect-agent-process', name);
    return { socket, said };
}

test('the MindServer has one agent in the game say it, the reporting one if it can', async () => {
    const ann = await fakeAgent('ann', true);
    const bo = await fakeAgent('bo', true);
    const cy = await fakeAgent('cy', false); // not in the game
    const report = async (agent, name) => {
        // the name given is not what counts: a request is the connection's own
        agent.socket.emit('model-request', name === 'ann' ? 'bo' : name);
        await new Promise(resolve => setTimeout(resolve, 50));
    };
    await report(ann, 'ann');
    await report(bo, 'bo');
    assert.deepEqual(bo.said, ['2: ann 1、bo 1']);
    assert.deepEqual(ann.said, []);
    await report(cy, 'cy');
    await report(cy, 'cy');
    assert.deepEqual(ann.said, ['4: cy 2、ann 1、bo 1']);
    assert.equal(bo.said.length, 1);
    assert.deepEqual(cy.said, []);
});
