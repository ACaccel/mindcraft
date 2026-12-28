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
        name: 'unit_test_turns', bot, shut_up: false, said: [], script: [], asked: [],
        bot_messages: [], bot_interrupts: [], prompting: 0, prompts_started: 0, prompts_finished: 0,
        turns: Promise.resolve(), messages_added: 0, answered_message: 0,
        player_inputs: 0, player_messages: [], player_message_timer: null, timers: [],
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
        async promptConvo(history) {
            agent.asked.push(history);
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
