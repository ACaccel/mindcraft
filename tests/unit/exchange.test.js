// Bots that message each other without anything coming of it: the watch (exchange.js) and the MindServer's side
// of it over its socket, with sockets standing in for agent processes.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { io as connect } from 'socket.io-client';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-exchange-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const { ExchangeGuard, readVerdict } = await import('../../src/mindcraft/exchange.js');
const mindserver = await import('../../src/mindcraft/mindserver.js');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
/** Messages back and forth between two bots, each with words of its own. @returns what the last one was answered. */
function chat(guard, count, from = 0) {
    let last;
    for (let i = from; i < from + count; i++) last = guard.message(i % 2 ? 'bo' : 'ann', i % 2 ? 'ann' : 'bo', `message number ${i} about the ${['wall', 'roof', 'door', 'floor', 'well', 'farm', 'mine', 'road'][i % 8]}`);
    return last;
}

test('six messages with nothing done are handed to a model, and held only if it calls them a loop', () => {
    let now = 0;
    const guard = new ExchangeGuard({}, () => now);
    assert.equal(chat(guard, 5).judge, null);
    const sixth = chat(guard, 1, 5);
    assert.match(sixth.judge.transcript, /^ann: message number 0[\s\S]*bo: message number 5/);
    assert.equal(sixth.judge.settled, '');
    assert.equal(sixth.quiet, 0, 'the message that raised the suspicion still goes through');
    assert.equal(chat(guard, 1, 6).judge, null, 'while it is being read no second reading is asked for');

    assert.equal(guard.verdict('ann', 'bo', true), 300);
    assert.equal(guard.message('ann', 'bo', 'hello?').quiet, 300);
    now = 299000;
    assert.equal(guard.quiet('bo', 'ann'), 1);
    now = 300000;
    assert.deepEqual(guard.message('ann', 'bo', 'hello?'), { quiet: 0, judging: false, judge: null }, 'after the time the messages go through again');
});

test('talk that is going somewhere goes on, and is read again after as many messages, with what was settled', () => {
    const guard = new ExchangeGuard();
    chat(guard, 6);
    assert.equal(guard.verdict('ann', 'bo', false, 'ann digs north, bo digs south'), 0);
    assert.equal(chat(guard, 5, 6).judge, null);
    assert.equal(chat(guard, 1, 11).judge.settled, 'ann digs north, bo digs south');
});

test('work done or a player speaking starts the count anew and lifts a hold', () => {
    const guard = new ExchangeGuard();
    chat(guard, 5);
    assert.deepEqual(guard.progress('bo'), []);
    assert.equal(chat(guard, 5, 5).judge, null, 'five more after the work are not six');
    chat(guard, 1, 10);
    guard.verdict('ann', 'bo', true);
    guard.message('ann', 'cy', 'another pair is not touched');
    assert.equal(guard.quiet('ann', 'cy'), 0);
    assert.deepEqual(guard.progress('ann'), ['bo']);
    assert.equal(guard.quiet('ann', 'bo'), 0);
});

test('a reading that comes back after the bots moved on, or one of them left, holds nobody', () => {
    const guard = new ExchangeGuard();
    const asked = chat(guard, 6).judge;
    guard.progress('ann');
    assert.equal(guard.verdict('ann', 'bo', true, '', asked.epoch), 0, 'work was done while it was read');
    assert.equal(guard.quiet('ann', 'bo'), 0);
    // and the next suspicion is read, with nothing carried over from the talk that ended
    const next = chat(guard, 6).judge;
    assert.ok(next);
    assert.equal(next.settled, '');
    guard.remove('bo');
    assert.equal(guard.verdict('ann', 'bo', true, '', next.epoch), 0, 'bo left while it was read');
    assert.equal(guard.pairs.size, 0, 'and the pair is not made anew');
    // nor does it reach the pair bo makes when it is back
    chat(guard, 2);
    assert.equal(guard.verdict('ann', 'bo', true, '', next.epoch), 0);
    assert.equal(guard.quiet('ann', 'bo'), 0);
});

test('three bots passing a message round are read after three rounds, and a loop holds one bot from the others', () => {
    const guard = new ExchangeGuard();
    const names = ['ann', 'bo', 'cy'];
    const topics = ['wall', 'roof', 'door', 'floor', 'well', 'farm', 'mine', 'road', 'gate'];
    let last;
    for (let i = 0; i < 8; i++) {
        last = guard.message(names[i % 3], names[(i + 1) % 3], `message number ${i} about the ${topics[i]}`);
        assert.equal(last.judge, null, `message ${i}: no pair has six, and no bot nine`);
    }
    // ann's ninth-message limit is reached first by bo: messages 0, 1, 3, 4, 6, 7 are his, and ann's are 0, 2, 3, 5, 6, 8
    for (let i = 8; i < 13 && !last.judge; i++) last = guard.message(names[i % 3], names[(i + 1) % 3], `message number ${i} about more ${topics[i % 9]}`);
    assert.ok(last.judge, 'a run with several bots is handed to a model');
    const reader = last.judge.transcript.split('\n').at(-1).split(' to ')[0];
    assert.equal(last.judge.ring.length, 2);
    assert.match(last.judge.transcript, /ann to bo: message number 0/);
    const held = guard.verdictRing(reader, true, last.judge.epoch);
    assert.equal(held.seconds, 300);
    assert.deepEqual(held.others.sort(), names.filter(name => name !== reader));
    for (const other of held.others) assert.equal(guard.quiet(reader, other), 300);
    const [one, two] = held.others;
    assert.equal(guard.quiet(one, two), 0, 'the two others may still talk: the ring is broken');
    // a reading that comes back after the bot got something done holds nobody
    const again = new ExchangeGuard();
    let judge;
    for (let i = 0; i < 13 && !judge; i++) judge = again.message(names[i % 3], names[(i + 1) % 3], `message number ${i} about the ${topics[i % 9]} again`).judge;
    const who = judge.transcript.split('\n').at(-1).split(' to ')[0];
    again.progress(who);
    assert.deepEqual(again.verdictRing(who, true, judge.epoch), { seconds: 0, others: [] });
});

test('one bot talking to two others in turn is read as one run, and talk lets it go on', () => {
    const guard = new ExchangeGuard();
    let judge;
    const parts = ['Fetch the oak from the hill.', 'Smelt what iron there is.', 'Dig the cellar two deep.', 'Glass goes in the south wall.', 'Leave the well where it stands.', 'Torches every six blocks, mind.', 'Bring wheat for the cows.', 'The roof is yours, sloped.', 'Meet me at the gate after.'];
    for (let i = 0; i < 9; i++) judge = guard.message('ann', i % 2 ? 'bo' : 'cy', parts[i]).judge;
    assert.deepEqual(judge.ring.sort(), ['bo', 'cy']);
    assert.deepEqual(guard.verdictRing('ann', false, judge.epoch), { seconds: 0, others: [] });
    assert.equal(guard.message('ann', 'bo', 'and one more thing').judge, null, 'the count starts anew');
});

test('each sender\'s own settings are used for its messages and leave the others\' alone', () => {
    const guard = new ExchangeGuard();
    assert.equal(guard.message('ann', 'bo', 'one', { idle_messages: 0 }).judge, null);
    assert.equal(guard.options.idle_messages, 6);
    assert.ok(chat(guard, 6).judge);
    assert.equal(chat(guard, 1, 6).judging, true, 'and says a reading is under way');
});

test('the same thing said a third time is suspicious before the sixth message', () => {
    const guard = new ExchangeGuard();
    assert.equal(guard.message('ann', 'bo', 'After you, please go ahead first.').judge, null);
    assert.equal(guard.message('bo', 'ann', 'No no, after you, please go ahead first!').judge, null);
    assert.ok(guard.message('ann', 'bo', 'after you, please go ahead first').judge);
});

test('with idle_messages 0 nothing is watched', () => {
    const guard = new ExchangeGuard({ idle_messages: 0 });
    assert.equal(chat(guard, 20).judge, null);
});

test('the model\'s answer is read by its first word, and an unreadable one stops nothing', () => {
    assert.deepEqual(readVerdict('LOOP'), { loop: true, settled: '' });
    assert.deepEqual(readVerdict(' loop. They keep deferring.'), { loop: true, settled: '' });
    assert.deepEqual(readVerdict('TALK: ann digs north, bo digs south'), { loop: false, settled: 'ann digs north, bo digs south' });
    assert.deepEqual(readVerdict('My brain disconnected, try again.').loop, false);
    assert.deepEqual(readVerdict(null), { loop: false, settled: '' });
});

// ---- over the MindServer's socket

const PORT = 8147;
const settingsFor = (name) => ({
    host: '127.0.0.1', port: 25565, minecraft_version: 'auto', auth: 'offline', base_profile: 'survival', profile: { name, model: 'test-model' },
    bot_exchange: { idle_messages: 4, repeats: 3, quiet_secs: 60, notice: '$A and $B: held $MINUTES min' },
});
mindserver.createMindServer(false, PORT, { agent_control: { createAgent: () => {}, stopAgent: () => {}, startAgent: () => {}, destroyAgent: () => {} } });
const sockets = [];
async function agentSocket(name, verdict) {
    mindserver.registerAgent(settingsFor(name));
    const socket = connect(`http://localhost:${PORT}`);
    sockets.push(socket);
    Object.assign(socket, { got: [], held: [], said: [], judged: [] });
    socket.on('bot-message', (from, message, interrupt, callback) => { socket.got.push({ from, message, interrupt }); callback?.({ status: 'idle' }); });
    socket.on('exchange-held', held => socket.held.push(held));
    socket.on('say', text => socket.said.push(text));
    socket.on('judge-exchange', (exchange, callback) => { socket.judged.push(exchange); callback(verdict()); });
    await new Promise(resolve => socket.on('connect', resolve));
    socket.emit('login-agent', name);
    return socket;
}
after(async () => { for (const socket of sockets) socket.close(); await mindserver.closeMindServer(); });

test('a loop between two agents is read by the sender\'s model, held, said in chat, and lifted by work', async () => {
    let answer = 'TALK: nothing much';
    const ann = await agentSocket('Ann_ac', () => answer);
    const bo = await agentSocket('Bo_ac', () => answer);
    await sleep(50);
    const send = (socket, to, text) => new Promise(resolve => socket.emit('bot-message', to, text, true, resolve));
    // lines that differ enough not to count as the same thing said again
    const words = ['Shall the wall be stone?', 'I would rather use oak for it.', 'Where does the door go then?', 'North side, two blocks in.', 'And the roof, flat or sloped?', 'Sloped keeps the spiders off.', 'Who fetches the glass panes?', 'There is sand by the river.'];
    for (let i = 0; i < 4; i++) await send(i % 2 ? bo : ann, i % 2 ? 'Ann_ac' : 'Bo_ac', words[i]);
    await sleep(100);
    assert.equal(bo.judged.length, 1, 'the bot that sent the fourth message reads the exchange');
    assert.match(bo.judged[0].transcript, /Ann_ac: Shall the wall be stone\?/);
    assert.deepEqual(ann.held, [], 'talk is let go on');

    answer = 'LOOP';
    for (let i = 4; i < 8; i++) await send(i % 2 ? bo : ann, i % 2 ? 'Ann_ac' : 'Bo_ac', words[i]);
    await sleep(100);
    assert.equal(bo.judged[1].settled, 'nothing much');
    assert.deepEqual(ann.held, [{ with: 'Bo_ac', seconds: 60 }]);
    assert.deepEqual(bo.held, [{ with: 'Ann_ac', seconds: 60 }]);
    assert.deepEqual(bo.said, ['Bo_ac and Ann_ac: held 1 min']);

    // held: the message is delivered without waking, and the sender is told for how long
    const res = await send(ann, 'Bo_ac', 'are you there?');
    assert.equal(bo.got.at(-1).interrupt, false);
    assert.ok(res.recipients[0].held > 0);

    // one of them does something: both are told, and the next message wakes again
    bo.emit('progress');
    await sleep(100);
    assert.deepEqual(ann.held.at(-1), { with: 'Bo_ac', seconds: 0 });
    await send(ann, 'Bo_ac', 'good, now the next part');
    assert.equal(bo.got.at(-1).interrupt, true);
});

// ---- the command

test('messageBot is refused with no player online, shown in chat unless private, and says when it is held', async () => {
    const { serverProxy } = await import('../../src/agent/mindserver_proxy.js');
    const { getCommand } = await import('../../src/agent/commands/index.js');
    const settings = (await import('../../src/agent/settings.js')).default;
    const real = { send: serverProxy.sendBotMessage, other: serverProxy.isOtherAgent, talk: settings.bot_talk };
    const said = [];
    const agent = { name: 'Ann_ac', bot: { username: 'Ann_ac', players: { Ann_ac: {}, Bo_ac: {} } }, openChat: (text) => said.push(text) };
    const send = (...args) => getCommand('!messageBot').perform(agent, ...args);
    try {
        serverProxy.isOtherAgent = (name) => name === 'Bo_ac';
        let recipients = [{ name: 'Bo_ac', status: 'idle' }];
        serverProxy.sendBotMessage = () => Promise.resolve({ recipients });
        assert.match(await send('Bo_ac', 'hello', false), /no player is online/);
        assert.deepEqual(said, []);

        agent.bot.players.steve = {};
        assert.match(await send('Bo_ac', 'you dig north', false), /Message sent/);
        assert.deepEqual(said, ['@Bo_ac you dig north']);
        await send('*', 'lunch', false);
        assert.equal(said.at(-1), '@all lunch');

        settings.bot_talk = 'private';
        await send('Bo_ac', 'a secret', false);
        assert.equal(said.length, 2, 'a private message is not said in chat');

        recipients = [{ name: 'Bo_ac', status: 'idle', held: 240 }];
        assert.match(await send('Bo_ac', 'are you there?', true), /wakes nobody: you and Bo_ac have been messaging back and forth.*for 4 more minute/);
    } finally {
        serverProxy.sendBotMessage = real.send;
        serverProxy.isOtherAgent = real.other;
        settings.bot_talk = real.talk;
    }
});
