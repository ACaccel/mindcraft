// The board of what each bot is doing and the jobs bots post for each other: the board itself (board.js), the
// MindServer's side over its socket with sockets standing in for agent processes, and the commands.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { io as connect } from 'socket.io-client';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-board-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const { Board, claimsOf, overlaps, renderBoard } = await import('../../src/mindcraft/board.js');
const mindserver = await import('../../src/mindcraft/mindserver.js');
const { serverProxy } = await import('../../src/agent/mindserver_proxy.js');
const { getCommand } = await import('../../src/agent/commands/index.js');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('the places a command works on are read from its params', () => {
    assert.deepEqual(claimsOf({ type: 'air', x1: 5, y1: 64, z1: -8, x2: 0, y2: 60, z2: -8 }), [{ box: [0, 60, -8, 5, 64, -8] }]);
    assert.deepEqual(claimsOf({ target: '(-44, 36, -89)', closeness: 3 }), [{ box: [-44, 36, -89, -44, 36, -89] }]);
    assert.deepEqual(claimsOf({ prompt: 'dig from (1, 2, 3) to (4, 5, 6)' }).map(claim => claim.box[0]), [1, 4]);
    assert.deepEqual(claimsOf({ type: 'oak_log', num: 8 }), []);
    // a param left out is no coordinate: null and '' would read as 0
    assert.deepEqual(claimsOf({ x: null, y: '', z: false }), []);
    assert.deepEqual(claimsOf(null), []);
    assert.deepEqual(claimsOf({ x: '3', y: 4, z: -5 }), [{ box: [3, 4, -5, 3, 4, -5] }]);
    assert.deepEqual(claimsOf(undefined), []);
});

test('boxes overlap when they share a block, and a single block reaches a little around it', () => {
    const box = (...corners) => ({ box: corners });
    assert.equal(overlaps(box(0, 60, 0, 5, 64, 5), box(5, 64, 5, 9, 70, 9)), true);
    assert.equal(overlaps(box(0, 60, 0, 5, 64, 5), box(6, 60, 0, 9, 64, 5)), false);
    assert.equal(overlaps(box(0, 60, 0, 0, 60, 0), box(2, 60, 0, 2, 60, 0)), true, 'a chest and the block next but one to it');
    assert.equal(overlaps(box(0, 60, 0, 0, 60, 0), box(4, 60, 0, 4, 60, 0)), false);
});

test('the board holds what each bot reports, and says whether a report changed it', () => {
    const board = new Board();
    assert.equal(board.update('ann', { goal: 'build a wall', step: 'lay the first row', action: 'fillBlocks', position: [1.2, 64, 3], claims: [{ box: [0, 64, 0, 5, 64, 0] }, { box: 'bad' }] }), true);
    assert.equal(board.update('ann', { goal: 'build a wall', step: 'lay the first row', action: 'fillBlocks', position: [1, 64, 3], claims: [{ box: [0, 64, 0, 5, 64, 0] }] }), false);
    assert.equal(board.bots.ann.claims.length, 1);
    assert.equal(board.update('ann', { goal: 'x'.repeat(500) }), true);
    assert.ok(board.bots.ann.goal.length <= 100);
    assert.equal(board.remove('ann'), true);
    assert.equal(board.remove('ann'), false);
});

test('a job is taken by one bot only, finished by it, and freed when it leaves', () => {
    let now = 0;
    const board = new Board(() => now);
    assert.ok(board.post('ann', []).error);
    assert.deepEqual(board.post('ann', ['dig the north half', 'dig the south half']), { ids: [1, 2] });
    assert.equal(board.take('bo', 1).task.taken_by, 'bo');
    assert.match(board.take('cy', 1).error, /bo has taken job 1/);
    assert.match(board.take('bo', 1).error, /You have job 1/);
    assert.match(board.take('cy', 9).error, /no job 9/);
    assert.match(board.finish('cy', 1).error, /bo's/);
    assert.equal(board.finish('bo', 1, 'all dug').task.state, 'done');
    assert.match(board.take('cy', 1).error, /done already, by bo/);
    assert.equal(board.take('cy', 2).task.taken_by, 'cy');
    assert.equal(board.drop('cy', 2).task.state, 'open');
    assert.ok(board.drop('cy', 2).error);
    board.take('cy', 2);
    board.remove('cy');
    assert.equal(board.tasks.find(task => task.id === 2).state, 'open', 'the job of a bot that left is free again');
    // the poster can close a job nobody took
    assert.equal(board.finish('ann', 2, 'did it myself').task.taken_by, 'ann');
    // done jobs leave the board after a while, and the board has room for twenty that are not done
    now = 31 * 60 * 1000;
    assert.deepEqual(board.snapshot().tasks, []);
    assert.ok(board.post('ann', Array.from({ length: 21 }, (_, i) => `job ${i}`)).error);
});

test('a prompt is shown the other bots and the jobs, and nothing when alone', () => {
    const board = new Board();
    board.update('ann', { goal: 'build a wall', step: 'lay the first row', action: 'fillBlocks', position: [1, 64, 3], claims: [{ box: [0, 64, 0, 5, 64, 0] }] });
    assert.equal(renderBoard(board.snapshot(), 'ann'), '');
    board.update('bo', {});
    board.post('ann', ['dig the north half']);
    board.take('bo', 1);
    const text = renderBoard(board.snapshot(), 'bo');
    assert.match(text, /- ann at \(1, 64, 3\): goal "build a wall", on step "lay the first row"; now fillBlocks at \(0, 64, 0\) to \(5, 64, 0\)/);
    assert.match(text, /- job 1 from ann: "dig the north half" \(taken by you\)/);
    assert.ok(!text.includes('- bo'));
    assert.match(renderBoard(board.snapshot(), 'ann'), /- bo: nothing in hand\n[\s\S]*job 1 from you.*taken by bo/);
    assert.equal(renderBoard(null, 'ann'), '');
});

// ---- over the MindServer's socket

const PORT = 8145;
const settingsFor = (name) => ({ host: '127.0.0.1', port: 25565, minecraft_version: 'auto', auth: 'offline', base_profile: 'survival', profile: { name, model: 'test-model' } });
mindserver.createMindServer(false, PORT, { agent_control: { createAgent: () => {}, stopAgent: () => {}, startAgent: () => {}, destroyAgent: () => {} } });
const sockets = [];
async function agentSocket(name) {
    mindserver.registerAgent(settingsFor(name));
    const socket = connect(`http://localhost:${PORT}`);
    sockets.push(socket);
    socket.boards = [];
    socket.told = [];
    socket.on('board', board => socket.boards.push(board));
    socket.on('bot-message', (from, message, interrupt, callback) => { socket.told.push({ from, message, interrupt }); callback?.({ status: 'idle' }); });
    await new Promise(resolve => socket.on('connect', resolve));
    socket.emit('login-agent', name);
    return socket;
}
after(async () => { for (const socket of sockets) socket.close(); await mindserver.closeMindServer(); });

test('a report and a job reach every agent, and the poster is told what became of its job', async () => {
    const ann = await agentSocket('Ann_ac');
    const bo = await agentSocket('Bo_ac');
    await sleep(50);
    ann.emit('board-update', { goal: 'build a wall', action: 'fillBlocks', position: [1, 64, 3], claims: [] });
    await sleep(300);
    assert.equal(bo.boards.at(-1).bots.Ann_ac.goal, 'build a wall');
    const job = (socket, request) => new Promise(resolve => socket.emit('board-job', request, resolve));
    assert.deepEqual(await job(ann, { op: 'post', texts: ['dig the north half'] }), { ids: [1] });
    assert.equal((await job(bo, { op: 'take', id: 1 })).task.taken_by, 'Bo_ac');
    assert.ok((await job(ann, { op: 'take', id: 1 })).error);
    await job(bo, { op: 'finish', id: 1, result: 'all dug' });
    await sleep(300);
    assert.deepEqual(ann.told.map(told => told.interrupt), [false, false]);
    assert.match(ann.told[0].message, /Bo_ac has taken your job 1 "dig the north half"/);
    assert.match(ann.told[1].message, /Bo_ac has finished your job 1 .*: all dug/);
    assert.equal(bo.told.length, 0, 'the bot that did it is not told about itself');
    assert.equal(ann.boards.at(-1).tasks[0].state, 'done');
    // a bot that leaves is off the board
    bo.close();
    await sleep(300);
    assert.equal(ann.boards.at(-1).bots.Bo_ac, undefined);
});

test('the job commands say what the board answered', async () => {
    const real = serverProxy.boardJob;
    const asked = [];
    const agent = { name: 'Ann_ac' };
    try {
        serverProxy.boardJob = (request) => { asked.push(request); return Promise.resolve(request.op === 'post' ? { ids: [3, 4] } : request.id === 9 ? { error: 'There is no job 9 on the board.' } : { task: { id: request.id, text: 'dig' } }); };
        assert.match(await getCommand('!postJobs').perform(agent, 'dig the north half; dig the south half；'), /Posted as job 3, 4/);
        assert.deepEqual(asked[0].texts, ['dig the north half', 'dig the south half']);
        assert.match(await getCommand('!takeJob').perform(agent, 3), /Job 3 is yours: "dig"/);
        assert.match(await getCommand('!takeJob').perform(agent, 9), /Not taken\. There is no job 9/);
        assert.match(await getCommand('!finishJob').perform(agent, 3, 'done'), /marked done/);
        assert.match(await getCommand('!dropJob').perform(agent, 3), /free again/);
    } finally {
        serverProxy.boardJob = real;
    }
});
