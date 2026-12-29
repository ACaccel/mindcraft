// How the agent takes its turns and runs the commands of a response, with the real Agent.handleMessage,
// ActionManager and commands on a stand-in bot, and a scripted model. No server. The tests share one agent and
// run one after another, since the modes are one set per process.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { Vec3 } from 'vec3';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-turns-')));
if (!globalThis.assert) globalThis.assert = (ok, message) => { if (!ok) throw new Error(message); };

const { Agent } = await import('../../src/agent/agent.js');
const { ActionManager } = await import('../../src/agent/action_manager.js');
const { initModes } = await import('../../src/agent/modes.js');
const { SelfPrompter } = await import('../../src/agent/self_prompter.js');
const { setSettings } = await import('../../src/agent/settings.js');
const { parseCommandBlocks, parseCommandBlock, getCommandDocs } = await import('../../src/agent/commands/index.js');
const { useVersion } = await import('../../src/utils/mcdata.js');

useVersion('1.21.1');
const base_settings = { max_commands: -1, language: 'en', show_command_syntax: 'none', only_chat_with: [], narrate_behavior: false, max_messages: 1000 };
setSettings(base_settings);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const block = (name, params) => '```command\n' + JSON.stringify(params ? { name, params } : { name }) + '\n```';
const eat = (item) => block('consume', { item_name: item });

/**
 * An agent whose model answers from a script: each entry is a response, or a function of the conversation that
 * returns one, and may take its time. The bot carries apples and nothing else, so eating an apple works and
 * eating anything else fails.
 */
function makeAgent() {
    const bot = new EventEmitter();
    bot.entity = { position: new Vec3(0, 64, 0), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false };
    bot.ownAirSet = true;
    bot.oxygenLevel = 20;
    bot.health = 20;
    bot.food = 20;
    bot.blockAt = (pos) => ({ name: 'air', boundingBox: 'empty', position: pos });
    bot.setControlState = () => {};
    bot.clearControlStates = () => {};
    bot.stopDigging = () => {};
    bot.chat = () => {};
    bot.targetDigBlock = null;
    bot.pathfinder = { goal: null, stop() {}, isBuilding: () => false };
    bot.collectBlock = { cancelTask() {} };
    bot.pvp = { stop() {} };
    bot.entities = {};
    bot.players = {};
    bot.nearestEntity = () => null;
    bot.eaten = [];
    bot.eating_ms = 0;
    bot.inventory = { items: () => [], slots: [], emptySlotCount: () => 36, findInventoryItem: (name) => name === 'apple' ? { name: 'apple', count: 64 } : null };
    bot.equip = async () => {};
    bot.consume = async () => {
        const began = Date.now();
        while (Date.now() - began < bot.eating_ms && !bot.interrupt_code) await sleep(10);
        bot.eaten.push('apple');
    };
    bot.time = { timeOfDay: 1 };
    bot.game = { dimension: 'overworld' };
    bot.output = '';
    bot.interrupt_code = false;

    const agent = new Agent();
    Object.assign(agent, {
        name: 'unit_test_turns', bot, shut_up: false, said: [], script: [], asked: [], asked_options: [],
        bot_messages: [], bot_interrupts: [], prompting: 0, prompts_started: 0, prompts_finished: 0,
        turns: Promise.resolve(), messages_added: 0, answered_message: 0,
        player_inputs: 0, player_messages: [], player_message_timer: null, timers: [], exchanges: 0, work_changes: 0, player_stops: 0,
    });
    agent.cleanKill = () => {};
    agent.openChat = (message) => { if (message) agent.said.push(message); };
    const turns = [];
    agent.history = {
        turns,
        add(name, content) { turns.push({ role: name === 'system' ? 'system' : name === agent.name ? 'assistant' : 'user', content: name === 'system' || name === agent.name ? content : `${name}: ${content}` }); },
        save() {},
        getHistory: () => turns.map(turn => ({ ...turn })),
    };
    agent.prompter = {
        getInitModes: () => null,
        async promptConvo(history, options = {}) {
            agent.asked.push(history);
            agent.asked_options.push(options);
            const next = agent.script.shift();
            return typeof next === 'function' ? await next(history) : next ?? '';
        },
    };
    agent.task = { data: null };
    agent.npc = { init() {} };
    agent.actions = new ActionManager(agent);
    agent.self_prompter = new SelfPrompter(agent);
    initModes(agent);
    for (const name of ['self_preservation', 'unstuck', 'cowardice', 'self_defense', 'aggression', 'hunting', 'item_collecting', 'torch_placing', 'elbow_room', 'idle_staring', 'door_closing'])
        bot.modes.setOn(name, false);
    agent.startEvents();
    return agent;
}

const agent = makeAgent();
let failed = false;
after(() => { setTimeout(() => process.exit(failed ? 1 : 0), 50); });

function agentTest(name, run) {
    test(name, { timeout: 30000 }, async () => {
        setSettings(base_settings);
        agent.history.turns.length = 0;
        agent.said.length = 0;
        agent.asked.length = 0;
        agent.asked_options.length = 0;
        agent.said_lately = [];
        agent.script.length = 0;
        agent.bot.eaten.length = 0;
        agent.bot.eating_ms = 0;
        agent.shut_up = false;
        try {
            await run();
        } catch (err) {
            failed = true;
            throw err;
        } finally {
            await agent.actions.stop();
            await agent.turns;
        }
    });
}

const system = () => agent.history.turns.filter(turn => turn.role === 'system').map(turn => turn.content);

// ---- reading several commands

test('every command block of a response is found, in order', () => {
    const blocks = parseCommandBlocks('Getting wood, then a table.\n' + block('collectBlocks', { type: 'oak_log', num: 3 }) + '\n' + block('craftRecipe', { recipe_name: 'crafting_table', num: 1 }));
    assert.deepEqual(blocks.map(found => found.commandName), ['!collectBlocks', '!craftRecipe']);
    assert.ok(blocks[0].end <= blocks[1].start);
    assert.equal(parseCommandBlock('a ' + block('stats') + ' b ' + block('inventory')).commandName, '!inventory', 'the last one, as before');
    assert.deepEqual(parseCommandBlocks('no commands here'), []);
});

test('the docs say how many commands a response may hold, and one when chaining is off', () => {
    setSettings({ ...base_settings, max_chained_commands: 3 });
    assert.match(getCommandDocs({ blocked_actions: [] }), /up to 3 blocks one after another/);
    setSettings({ ...base_settings, max_chained_commands: 1 });
    assert.match(getCommandDocs({ blocked_actions: [] }), /Use one command per response/);
    setSettings(base_settings);
    assert.match(getCommandDocs({ blocked_actions: [] }), /up to 5 blocks/);
});

// ---- running them

agentTest('three commands of one response run in order and are reported together', async () => {
    agent.script.push('Snack time.\n' + eat('apple') + '\n' + eat('apple') + '\n' + eat('apple'), 'Done.');
    const used = await agent.handleMessage('steve', 'eat three apples');
    assert.equal(used, true);
    assert.equal(agent.bot.eaten.length, 3);
    assert.equal(agent.asked.length, 2, 'one turn for the commands, one for the report');
    const report = system().at(-1);
    assert.match(report, /^\[1\/3\] consume: /);
    assert.match(report, /\n\[2\/3\] consume: /);
    assert.match(report, /\n\[3\/3\] consume: /);
    assert.ok(!report.includes('Not run'));
    assert.deepEqual(agent.said, ['Snack time.', 'Done.']);
});

agentTest('a single command is reported as it always was', async () => {
    agent.script.push(eat('apple'), 'Yum.');
    await agent.handleMessage('steve', 'eat an apple');
    assert.ok(system().at(-1).startsWith('Action output:'));
});

agentTest('the commands after one that failed are not run, and the model is told which', async () => {
    agent.script.push(eat('apple') + eat('bread') + eat('apple'), 'No bread.');
    await agent.handleMessage('steve', 'eat');
    assert.equal(agent.bot.eaten.length, 1);
    const report = system().at(-1);
    assert.match(report, /\[2\/3\] consume: [\s\S]*You do not have any bread/);
    assert.match(report, /Not run: \[3\/3\] consume, because the command before did not succeed/);
    assert.equal(agent.asked.length, 2, 'the model decides again');
});

agentTest('an attack that finds nothing to attack counts as failed', async () => {
    agent.script.push(block('attack', { target: { entity_type: 'zombie' } }) + eat('apple'), 'No zombies.');
    await agent.handleMessage('steve', 'kill a zombie then eat');
    assert.equal(agent.bot.eaten.length, 0);
    assert.match(system().at(-1), /Could not find any zombie to attack/);
    assert.ok(!system().at(-1).includes('exception'), 'it failed by saying so, not by throwing');
    assert.match(system().at(-1), /Not run: \[2\/2\] consume, because the command before did not succeed/);
});

agentTest('following something that is not there counts as failed', async () => {
    agent.script.push(block('follow', { target: { entity_type: 'cow' }, seconds: 5 }) + eat('apple'), 'No cows.');
    await agent.handleMessage('steve', 'follow a cow then eat');
    assert.equal(agent.bot.eaten.length, 0);
    assert.ok(!system().at(-1).includes('exception'), 'it failed by saying so, not by throwing');
    assert.match(system().at(-1), /Not run: \[2\/2\] consume, because the command before did not succeed/);
});

agentTest('a failure of the last command stops nothing', async () => {
    agent.script.push(eat('apple') + eat('bread'), 'ok');
    await agent.handleMessage('steve', 'eat');
    assert.ok(!system().at(-1).includes('Not run'));
});

agentTest('no more commands run than the limit, and the rest are named', async () => {
    setSettings({ ...base_settings, max_chained_commands: 2 });
    agent.script.push(eat('apple') + eat('apple') + eat('apple') + eat('apple'), 'ok');
    await agent.handleMessage('steve', 'eat');
    assert.equal(agent.bot.eaten.length, 2);
    assert.match(system().at(-1), /Not run: \[3\/4\] consume, \[4\/4\] consume, because at most 2 commands are run from one response/);
});

agentTest('a command that can not be read stops the ones after it', async () => {
    agent.script.push(eat('apple') + block('flyToTheMoon') + eat('apple'), 'ok');
    await agent.handleMessage('steve', 'eat');
    assert.equal(agent.bot.eaten.length, 1);
    const report = system().at(-1);
    assert.match(report, /\[2\/3\] unreadable command: flyToTheMoon is not a command/);
    assert.match(report, /Not run: \[3\/3\] consume/);
});

agentTest('when the first command can not be read none are run', async () => {
    agent.script.push(block('flyToTheMoon') + eat('apple'), 'ok');
    await agent.handleMessage('steve', 'eat');
    assert.equal(agent.bot.eaten.length, 0);
    assert.match(system().at(-1), /flyToTheMoon is not a command[\s\S]*None of the 2 commands in your response were run/);
});

agentTest('a player speaking while the commands run stops the rest', async () => {
    agent.bot.eating_ms = 300;
    agent.script.push(eat('apple') + eat('apple') + eat('apple'), 'Hi alex.', 'Back to it.');
    const eating = agent.handleMessage('steve', 'eat three');
    await sleep(100);
    await agent.handleMessage('alex', 'hello there');
    await eating;
    assert.equal(agent.bot.eaten.length, 1);
    assert.match(system().at(-1), /Not run: \[2\/3\] consume, \[3\/3\] consume, because a player spoke in the meantime/);
    assert.ok(agent.said.includes('Hi alex.'), 'the player was answered while the first command ran');
});

agentTest('with chat kept apart from work, a player who only wants a word does not stop the rest', async () => {
    setSettings({ ...base_settings, talk_while_working: true });
    agent.bot.eating_ms = 300;
    agent.script.push(eat('apple') + eat('apple') + eat('apple'), 'Hi alex.', 'Done.');
    const eating = agent.handleMessage('steve', 'eat three');
    await sleep(100);
    await agent.handleMessage('alex', 'hello there');
    await eating;
    assert.equal(agent.bot.eaten.length, 3);
    assert.ok(agent.said.includes('Hi alex.'));
    const to_alex = agent.history.turns.find(turn => /alex: hello there/.test(turn.content)).content;
    assert.match(to_alex, /You are in the middle of the action consume\. Answering does not stop it/);
    assert.deepEqual(agent.asked_options.map(options => !!options.talk), [false, true, false], 'the answer to alex was a talk turn');
});

agentTest('an action that ends while the player is being answered is followed by the rest of the job', async () => {
    setSettings({ ...base_settings, talk_while_working: true });
    agent.bot.eating_ms = 150;
    // the answer to alex takes longer than the meal that was in hand when alex spoke
    agent.script.push(eat('apple'), () => sleep(400).then(() => 'Hi alex.'), eat('apple'), 'Done.');
    const eating = agent.handleMessage('steve', 'eat an apple, then another');
    await sleep(50);
    await agent.handleMessage('alex', 'hello there');
    await eating;
    const contents = agent.history.turns.map(turn => turn.content);
    const told = contents.findIndex(content => /has ended since.*do it now, with a command/.test(content));
    assert.ok(told > contents.findIndex(content => content === 'Hi alex.'), 'it is told after the answer, before its next turn');
    assert.equal(agent.bot.eaten.length, 2);
});

agentTest('but a player whose answer changes the work does', async () => {
    setSettings({ ...base_settings, talk_while_working: true });
    agent.bot.eating_ms = 300;
    agent.script.push(eat('apple') + eat('apple') + eat('apple'), 'Stopping. ' + block('stop'), '', 'Ok.');
    const eating = agent.handleMessage('steve', 'eat three');
    await sleep(100);
    await agent.handleMessage('alex', 'stop that');
    await eating;
    assert.ok(agent.bot.eaten.length < 3, `ate ${agent.bot.eaten.length}`);
});

agentTest('and so does a command a player types', async () => {
    setSettings({ ...base_settings, talk_while_working: true });
    agent.bot.eating_ms = 300;
    agent.script.push(eat('apple') + eat('apple') + eat('apple'), 'Ok.');
    const changes = agent.work_changes;
    const eating = agent.handleMessage('steve', 'eat three');
    await sleep(100);
    await agent.handleMessage('alex', '!stop');
    await eating;
    assert.ok(agent.bot.eaten.length < 3, `ate ${agent.bot.eaten.length}`);
    assert.ok(agent.work_changes > changes, 'the typed command did not count as a change of work');
});

agentTest('an answer that would start work is asked of the work model, and talk is not', async () => {
    setSettings({ ...base_settings, work_model_plans: true });
    agent.prompter.splitsWork = () => true;
    try {
        agent.script.push('Sure. ' + eat('apple'), 'Eating one. ' + eat('apple'), 'Done.');
        await agent.handleMessage('steve', 'eat an apple');
        assert.deepEqual(agent.asked_options.map(options => !!options.work), [false, true, false]);
        assert.equal(agent.bot.eaten.length, 1, 'only the work model\'s answer was carried out');
        assert.ok(agent.said.includes('Eating one.') && !agent.said.includes('Sure.'));

        agent.asked_options.length = 0;
        agent.script.push('Hello steve.');
        await agent.handleMessage('steve', 'hello');
        assert.deepEqual(agent.asked_options.map(options => !!options.work), [false]);
    } finally {
        delete agent.prompter.splitsWork;
    }
});

agentTest('an answer that was being written when a player typed !stop starts nothing', async () => {
    setSettings({ ...base_settings, work_model_plans: true });
    agent.prompter.splitsWork = () => true;
    try {
        let release;
        agent.script.push('Sure. ' + eat('apple'), () => new Promise(resolve => { release = () => resolve('Eating one. ' + eat('apple')); }));
        const asked = agent.handleMessage('steve', 'eat an apple');
        await sleep(30);
        await agent.handleMessage('steve', '!stop');
        release();
        await asked;
        assert.equal(agent.bot.eaten.length, 0, 'the answer written before the stop was carried out');
        assert.ok(!agent.said.includes('Eating one.'));

        // an answer in words only is still given
        agent.script.push(() => new Promise(resolve => { release = () => resolve('It is noon.'); }));
        const question = agent.handleMessage('steve', 'what time is it');
        await sleep(30);
        await agent.handleMessage('steve', '!stop');
        release();
        await question;
        assert.ok(agent.said.includes('It is noon.'));
    } finally {
        delete agent.prompter.splitsWork;
    }
});

agentTest('an interrupt refused for the cooldown wakes the bot when the cooldown is over, unless it read the message before', async () => {
    setSettings({ ...base_settings, bot_interrupt_cooldown_secs: 0.3 });
    agent.bot_interrupted_by = {};
    const prompted = [];
    agent.handleMessage = async (source, message) => { prompted.push(message); agent.prompts_started++; agent.prompts_finished++; };
    try {
        assert.equal(agent.receiveBotMessage('Other_ac', 'here is my plan', true).refused, undefined);
        await sleep(2100); // interrupts are gathered for two seconds
        assert.equal(prompted.length, 1);
        // the cooldown runs from the first interrupt, so it is set anew for the second
        agent.bot_interrupted_by.Other_ac.at = Date.now();
        const state = agent.receiveBotMessage('Other_ac', 'agreed, go ahead', true);
        assert.equal(state.refused, 'cooldown');
        assert.equal(agent.bot_messages.length, 1, 'it waits like a message without interrupt');
        await sleep(1000 + 2100);
        assert.equal(prompted.length, 2, 'and wakes the bot once the cooldown is over');
        assert.match(prompted[1], /agreed, go ahead/);
        assert.equal(agent.bot_messages.length, 0);

        // one that was read in a prompt meanwhile wakes nobody
        agent.bot_interrupted_by.Other_ac.at = Date.now();
        assert.equal(agent.receiveBotMessage('Other_ac', 'one more thing', true).refused, 'cooldown');
        agent.waitingBotMessages();
        await sleep(1000 + 2100);
        assert.equal(prompted.length, 2);
    } finally {
        delete agent.handleMessage;
        agent.bot_interrupted_by = {};
    }
});

agentTest('open chat with other bots about is answered only when the MindServer says so, and kept as overheard otherwise', async () => {
    const { serverProxy } = await import('../../src/agent/mindserver_proxy.js');
    const real = serverProxy.routeChat;
    const answered = [];
    agent.respondFunc = (username, message) => answered.push(`${username}: ${message}`);
    agent.prompter.profile = { nicknames: ['Testy'] };
    agent.heard = [];
    agent.turn_waits = new Set();
    agent.spoken_to_at = {};
    try {
        let reported;
        serverProxy.routeChat = (speaker, text, report) => { reported = report; return Promise.resolve({ answer: false, after: [] }); };
        agent.bot.players.steve = { entity: { position: new Vec3(0, 64, 5), yaw: 0, pitch: 0 } }; // five blocks south, looking north at the agent
        await agent.routeOpenChat('steve', 'dig here');
        assert.deepEqual(answered, []);
        assert.deepEqual(reported.nicknames, ['Testy']);
        assert.equal(reported.looked_at, true);
        assert.ok(Math.abs(reported.distance - 5) < 0.5);
        agent.bot.players.steve.entity.yaw = Math.PI; // turned away
        assert.equal(agent.chatReport('steve').looked_at, false);

        // what was overheard is in front of the next turn, once
        agent.flushBotMessages();
        assert.match(agent.history.turns.at(-1).content, /to others and not to you.*steve: "dig here"/);
        const turns = agent.history.turns.length;
        agent.flushBotMessages();
        assert.equal(agent.history.turns.length, turns);

        serverProxy.routeChat = () => Promise.resolve({ answer: true, after: [] });
        await agent.routeOpenChat('steve', 'come');
        assert.deepEqual(answered, ['steve: come']);

        // answering after another bot: it waits for that bot to speak, and has what it said in front of its turn
        const is_other = serverProxy.isOtherAgent;
        serverProxy.isOtherAgent = (name) => name.endsWith('_ac');
        serverProxy.routeChat = () => Promise.resolve({ answer: true, after: ['Other_ac'] });
        try {
            const waiting = agent.routeOpenChat('steve', 'you two, split it');
            await new Promise(resolve => setTimeout(resolve, 300));
            // a third bot speaking, and a message to a bot shown in chat, are not the answer it waits for
            await agent.routeOpenChat('Third_ac', 'Done!');
            await agent.routeOpenChat('Other_ac', '@Testy_ac you take the east half');
            await new Promise(resolve => setTimeout(resolve, 300));
            assert.equal(answered.length, 1);
            await agent.routeOpenChat('Other_ac', 'I take the west half');
            await waiting;
            assert.equal(answered.at(-1), 'steve: you two, split it');
            assert.deepEqual(agent.heard, [{ from: 'Other_ac', message: 'I take the west half' }]);
            assert.equal(agent.turn_waits.size, 0);
            answered.pop();
            agent.heard = [];
        } finally {
            serverProxy.isOtherAgent = is_other;
        }
        // the MindServer does not answer: only a line that names the agent is taken
        serverProxy.routeChat = () => Promise.resolve(null);
        await agent.routeOpenChat('steve', 'anyone?');
        await agent.routeOpenChat('steve', 'testy, come');
        assert.deepEqual(answered, ['steve: come', 'steve: testy, come']);
    } finally {
        serverProxy.routeChat = real;
        delete agent.bot.players.steve;
        delete agent.respondFunc;
        agent.heard = [];
    }
});

agentTest('the board is told the goal, the action and its places, and an action at another bot\'s place says so', async () => {
    const { serverProxy } = await import('../../src/agent/mindserver_proxy.js');
    const { getCommand } = await import('../../src/agent/commands/index.js');
    const real = { report: serverProxy.reportBoard, board: serverProxy.board };
    const sent = [];
    serverProxy.reportBoard = (state) => sent.push(state);
    try {
        agent.board_sent = null;
        agent.reportBoard();
        assert.deepEqual(sent.at(-1), { goal: '', step: '', action: '', position: [0, 64, 0], claims: [] });
        agent.reportBoard();
        assert.equal(sent.length, 1, 'the same state is not sent again');

        serverProxy.board = { bots: { other_bot: { action: 'fillBlocks', claims: [{ box: [0, 60, 0, 4, 60, 4] }] } }, tasks: [] };
        const run = agent.actions.runAction;
        agent.actions.runAction = async () => ({ success: true, message: 'Dug.' });
        const before = sent.length;
        const message = await getCommand('!fillBlocks').perform(agent, 'air', 2, 60, 2, 6, 60, 6).finally(() => { agent.actions.runAction = run; });
        // the board hears of the action before it starts, with its place, and that it is over after
        assert.equal(sent[before].action, 'fillBlocks');
        assert.deepEqual(sent[before].claims, [{ box: [2, 60, 2, 6, 60, 6] }]);
        assert.equal(sent.at(-1).action, '');
        assert.match(message, /Dug\.\nNote: other_bot is working at \(0, 60, 0\) to \(4, 60, 4\) \(fillBlocks\)/);
        assert.equal(agent.current_command, null);
    } finally {
        serverProxy.reportBoard = real.report;
        serverProxy.board = real.board;
    }
});

agentTest('the same thing is not said twice in a row', async () => {
    setSettings({ ...base_settings, talk_while_working: true });
    agent.script.push('Sorry, I will stop now and wait for you.', 'Sorry, I will stop now, and wait for you!', 'Something else entirely.');
    await agent.handleMessage('steve', 'one');
    await agent.handleMessage('steve', 'two');
    await agent.handleMessage('steve', 'three');
    assert.deepEqual(agent.said, ['Sorry, I will stop now and wait for you.', 'Something else entirely.']);
});

// ---- turns in order

agentTest('a response that was being written when a message came in is used, and the message is answered after it', async () => {
    let release;
    agent.script.push(() => new Promise(resolve => { release = () => resolve('Hello steve.'); }), 'Hello alex.');
    const first = agent.handleMessage('steve', 'hi');
    await sleep(30);
    const second = agent.handleMessage('alex', 'hi too');
    await sleep(30);
    assert.equal(agent.asked.length, 1, 'the second turn waits for the first');
    release();
    await Promise.all([first, second]);
    assert.deepEqual(agent.said, ['Hello steve.', 'Hello alex.']);
    const seen = agent.asked[1].map(turn => turn.content);
    assert.deepEqual(seen, ['steve: hi', 'alex: hi too', 'Hello steve.'], 'and is written knowing the first');
});

agentTest('messages that a turn already had before it are not answered a second time', async () => {
    let release;
    agent.script.push(() => new Promise(resolve => { release = () => resolve('One moment.'); }), 'Hello alex and bob.', 'never said');
    const first = agent.handleMessage('steve', 'hi');
    await sleep(30);
    const second = agent.handleMessage('alex', 'hi');
    const third = agent.handleMessage('bob', 'hi');
    await sleep(30);
    release();
    await Promise.all([first, second, third]);
    assert.equal(agent.asked.length, 2);
    assert.deepEqual(agent.said, ['One moment.', 'Hello alex and bob.']);
});

agentTest('a command a player types does not wait for a turn', async () => {
    let release;
    agent.script.push(() => new Promise(resolve => { release = () => resolve('Still here.'); }));
    const first = agent.handleMessage('steve', 'hi');
    await sleep(30);
    try {
        const began = Date.now();
        assert.equal(await agent.handleMessage('steve', '!endGoal'), true);
        assert.ok(Date.now() - began < 1000);
        assert.equal(agent.asked.length, 1);
    } finally {
        release();
        await first;
    }
});

// ---- a goal with kept steps

agentTest('a goal keeps its steps, and goes back to the step in hand after a player speaks', async () => {
    const { IntentStore } = await import('../../src/agent/intent.js');
    agent.intent = new IntentStore(agent);
    agent.self_prompter.cooldown = 10;
    const rounds = [];
    let asked_how = false;
    const respond = (history) => {
        const last = history[history.length - 1].content;
        if (/steve: dig a tunnel/.test(last))
            return 'On it. ' + block('goal', { prompt: 'a tunnel', done_when: 'it reaches y 30', steps: 'dig; light; tidy' });
        if (/working on your goal/.test(last)) {
            rounds.push(last);
            if (/Every step is done/.test(last)) return block('endGoal');
            if (/step in hand is 2/.test(last) && !asked_how) {
                asked_how = true;
                agent.handleMessage('steve', 'how is it going?');
            }
            if (/spoke to you while you were working/.test(last)) return 'Fine, two steps in. Back to it. ' + block('nextStep');
            return block('nextStep', { note: 'ok' });
        }
        return ''; // a command's result needs no answer
    };
    for (let i = 0; i < 30; i++) agent.script.push(respond);
    try {
        await agent.handleMessage('steve', 'dig a tunnel');
        for (let i = 0; i < 300 && (agent.self_prompter.isActive() || agent.self_prompter.loop_active); i++) await sleep(20);
        assert.equal(agent.self_prompter.isActive(), false, 'the goal was ended');
        assert.equal(agent.intent.current, null);
        assert.match(rounds[0], /The step in hand is 1: dig\./);
        const back = rounds.find(round => /steve spoke to you while you were working/.test(round));
        assert.ok(back, 'the round after the player spoke says to answer and go back to work');
        assert.match(back, /The step in hand is 3: tidy\./);
        assert.equal(rounds.filter(round => /spoke to you/.test(round)).length, 1, 'said once');
        assert.match(rounds[rounds.length - 1], /Every step is done.*it reaches y 30/);
        assert.ok(agent.said.includes('Fine, two steps in. Back to it.'), agent.said.join(' | '));
    } finally {
        await agent.self_prompter.stop(false);
        agent.intent = null;
        agent.self_prompter.cooldown = 2000;
    }
});

agentTest('actions of a goal are kept with its step, and failing twice is said in the next round', async () => {
    const { IntentStore } = await import('../../src/agent/intent.js');
    setSettings({ ...base_settings, verify_work: true });
    agent.intent = new IntentStore(agent);
    agent.self_prompter.cooldown = 10;
    const rounds = [];
    const respond = (history) => {
        const last = history[history.length - 1].content;
        if (/steve: make a sandwich/.test(last))
            return block('goal', { prompt: 'a sandwich', steps: 'eat the bread' });
        if (/working on your goal/.test(last)) {
            rounds.push(last);
            return /has failed 2 times/.test(last) ? block('endGoal') : eat('bread');
        }
        return '';
    };
    for (let i = 0; i < 20; i++) agent.script.push(respond);
    try {
        await agent.handleMessage('steve', 'make a sandwich');
        for (let i = 0; i < 300 && (agent.self_prompter.isActive() || agent.self_prompter.loop_active); i++) await sleep(20);
        assert.match(system().find(message => message.startsWith('Goal set.')), /a done_when/);
        assert.match(rounds.at(-1), /consume item_name=bread has failed 2 times in a row: .*bread.*Do not repeat it unchanged/);
        assert.equal(rounds.length, 3);
    } finally {
        await agent.self_prompter.stop(false);
        agent.intent = null;
        agent.self_prompter.cooldown = 2000;
    }
});
