import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { rmSync, readFileSync } from 'fs';
import { setSettings } from '../../src/agent/settings.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';
import { History } from '../../src/agent/history.js';
import { SelfPrompter } from '../../src/agent/self_prompter.js';
import { Proactive, ProactiveGate, resolveProactiveSettings } from '../../src/agent/proactive.js';

const name = 'unit_test_proactive';
after(() => rmSync(`./bots/${name}`, { recursive: true, force: true }));

const console_log = console.log;
console.log = () => {};
after(() => { console.log = console_log; });

beforeEach(() => {
    setSettings({ max_messages: 50, max_commands: -1 });
    serverProxy.agents = [{ name: 'OtherBot' }];
});

const NUMBERS = { min_interval_secs: 60, event_cooldown_secs: 120, max_per_hour: 20, idle_after_secs: 600, idle_jitter_secs: 120, activity_max_minutes: 10, activity_max_prompts: 15 };
const ALL = ['attacked', 'item_received', 'player_joined', 'player_left', 'player_near', 'nightfall', 'low_vitals', 'idle'];
const on = (names) => Object.fromEntries(ALL.map(event => [event, names.includes(event)]));
const BASIC = ['attacked', 'item_received', 'player_joined', 'player_left'];

test('each preset resolves to its table', () => {
    assert.deepEqual(resolveProactiveSettings(undefined), { preset: 'off', events: on([]), ...NUMBERS });
    assert.deepEqual(resolveProactiveSettings({ preset: 'off' }), { preset: 'off', events: on([]), ...NUMBERS });
    assert.deepEqual(resolveProactiveSettings({ preset: 'conservative' }), { preset: 'conservative', events: on(BASIC), ...NUMBERS });
    assert.deepEqual(resolveProactiveSettings({ preset: 'active' }),
        { preset: 'active', events: on(ALL), ...NUMBERS, min_interval_secs: 120, event_cooldown_secs: 300, max_per_hour: 30, idle_after_secs: 300 });
});

test('overrides apply over the preset, events one by one', () => {
    const resolved = resolveProactiveSettings({ preset: 'conservative', events: { idle: true, attacked: false }, max_per_hour: 0 });
    assert.deepEqual(resolved.events, on(['item_received', 'player_joined', 'player_left', 'idle']));
    assert.equal(resolved.max_per_hour, 0);
    assert.equal(resolved.min_interval_secs, 60);
    assert.equal(resolveProactiveSettings({ preset: 'conservative' }).events.attacked, true, 'the preset is not changed');
});

test('a wrong setting is refused by name', () => {
    for (const [raw, message] of [
        [null, /must be an object/],
        [{ preset: 'eager' }, /unknown proactive preset 'eager'/],
        [{ preset: 'active', max_hour: 3 }, /unknown proactive setting 'max_hour'/],
        [{ events: { sunrise: true } }, /unknown proactive event 'sunrise'/],
        [{ events: { idle: 'yes' } }, /events\.idle must be true or false/],
        [{ events: true }, /events must be an object/],
        [{ max_per_hour: -1 }, /max_per_hour must be a number/],
        [{ max_per_hour: '5' }, /max_per_hour must be a number/],
        [{ idle_after_secs: NaN }, /idle_after_secs must be a number/],
    ]) assert.throws(() => resolveProactiveSettings(raw), message);
});

const FREE = { human_online: true, quiet: false, busy: false };

function gateAt(overrides = {}) {
    const clock = { time: 1000000 };
    const gate = new ProactiveGate(resolveProactiveSettings({ preset: 'active', ...overrides }), () => clock.time);
    return { gate, clock };
}

test('the gate drops without a human, when quiet, and for a disabled event', () => {
    const { gate } = gateAt({ events: { nightfall: false } });
    assert.equal(gate.offer('player_joined', { ...FREE, human_online: false }), 'drop');
    assert.equal(gate.offer('player_joined', { ...FREE, quiet: true }), 'drop');
    assert.equal(gate.offer('nightfall', FREE), 'drop');
    assert.equal(gate.offer('player_joined', FREE), 'prompt');
});

test('an event within the minimum interval waits, then may go', () => {
    const { gate, clock } = gateAt();
    assert.equal(gate.offer('player_joined', FREE), 'prompt');
    gate.record();
    clock.time += 1000;
    assert.equal(gate.offer('nightfall', FREE), 'queue');
    assert.equal(gate.readyToFlush(FREE), false);
    clock.time += 120000;
    assert.equal(gate.readyToFlush(FREE), true);
    assert.equal(gate.readyToFlush({ ...FREE, busy: true }), false);
    assert.equal(gate.readyToFlush({ ...FREE, quiet: true }), false);
    assert.equal(gate.readyToFlush({ ...FREE, human_online: false }), false);
});

test('a second event of a type within its cooldown is dropped', () => {
    const { gate, clock } = gateAt();
    assert.equal(gate.offer('player_joined', { ...FREE, busy: true }), 'queue');
    clock.time += 299000;
    assert.equal(gate.offer('player_joined', FREE), 'drop');
    clock.time += 1000;
    assert.equal(gate.offer('player_joined', FREE), 'prompt');
});

test('the hourly cap drops, and lets through again after an hour', () => {
    const { gate, clock } = gateAt({ max_per_hour: 2, min_interval_secs: 0, event_cooldown_secs: 0 });
    for (let i = 0; i < 2; i++) {
        assert.equal(gate.offer('idle', FREE), 'prompt');
        gate.record();
    }
    assert.equal(gate.offer('attacked', FREE), 'drop');
    assert.equal(gate.readyToFlush(FREE), false);
    clock.time += 3600000;
    assert.equal(gate.offer('idle', FREE), 'prompt');
});

test('being attacked does not wait, other events wait for a busy agent', () => {
    const { gate } = gateAt();
    gate.record();
    assert.equal(gate.offer('attacked', { ...FREE, busy: true }), 'prompt');
    assert.equal(gate.offer('nightfall', { ...FREE, busy: true }), 'queue');
});

// an agent in a game with the given players around it, each at a distance from it
function world(overrides = {}) {
    const clock = { time: 1000000 };
    const sent = [];
    const bot = new EventEmitter();
    const at = (distance) => ({ position: { distanceTo: () => distance } });
    Object.assign(bot, { username: name, entity: at(0), entities: {}, health: 20, food: 20, time: { timeOfDay: 1000 }, players: {} });
    bot.players[name] = { entity: bot.entity };
    bot.players.Steve = { entity: at(30) };
    const agent = {
        name, bot, shut_up: false, prompting: 0, prompts_started: 0, player_inputs: 0, idle: true, goal: false,
        proactive_settings: resolveProactiveSettings({ preset: 'active', ...overrides }),
        actions: { currentActionLabel: '' },
        isIdle() { return this.idle; },
        self_prompter: { isActive: () => agent.goal },
        handleMessage: (source, text, max_responses) => {
            sent.push({ source, text, max_responses, budget: proactive.activityBudget() });
            return Promise.resolve(false);
        },
    };
    const proactive = new Proactive(agent, { now: () => clock.time, random: () => 0.5 });
    clock.time += 20000; // past the grace after the spawn
    return { agent, bot, proactive, clock, sent, at };
}

test('with other bots in the game, what all of them see is reacted to by the one that claims it', async () => {
    const { serverProxy } = await import('../../src/agent/mindserver_proxy.js');
    const real = { others: serverProxy.getNumOtherAgents, claim: serverProxy.claimEvent };
    const claimed = [];
    try {
        serverProxy.getNumOtherAgents = () => 2;
        let won = false;
        serverProxy.claimEvent = (key, window_ms) => { claimed.push([key, window_ms]); return Promise.resolve(won); };
        const { bot, sent } = world();
        bot.emit('playerJoined', { username: 'Steve' });
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(sent.length, 0, 'another bot has it');
        assert.deepEqual(claimed, [['player_joined|Steve joined the game.', 30000]]);
        won = true;
        bot.emit('playerJoined', { username: 'Steve' });
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(sent.length, 1);
        // what happens to this bot alone is its own
        bot.emit('entityHurt', bot.entity, { type: 'player', username: 'Steve' });
        assert.equal(claimed.length, 2);
        // a bot that would let the event pass, here for having reacted to the same a moment ago, does not claim
        // it: the claim would keep the other bots from it
        bot.emit('playerJoined', { username: 'Steve' });
        await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(claimed.length, 2);
    } finally {
        serverProxy.getNumOtherAgents = real.others;
        serverProxy.claimEvent = real.claim;
    }
});

test('nothing is made of another agent, or of players reported right after the spawn', () => {
    const { bot, proactive, clock, sent } = world();
    bot.emit('playerJoined', { username: 'OtherBot' });
    bot.emit('playerJoined', { username: name });
    proactive.spawned_at = clock.time;
    bot.emit('playerJoined', { username: 'Steve' });
    assert.equal(sent.length, 0);
    proactive.spawned_at = clock.time - 10000;
    bot.emit('playerJoined', { username: 'Steve' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].source, 'system');
    assert.match(sent[0].text, /^\(EVENT\) Steve joined the game\. This is not a request/);
});

test('events that waited go out as one prompt, without the stale ones', () => {
    const { agent, bot, proactive, clock, sent } = world();
    agent.idle = false;
    bot.emit('playerJoined', { username: 'Alex' });
    clock.time += 100000;
    bot.time.timeOfDay = 12000;
    proactive.update();
    bot.food = 5;
    bot.emit('health');
    clock.time += 30000; // the join is 130 s old now
    agent.idle = true;
    proactive.update();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Night is falling\. Your food is down to 5 of 20\./);
    assert.doesNotMatch(sent[0].text, /Alex/);
    proactive.update();
    assert.equal(sent.length, 1);
});

test('being told to be quiet forgets what waited', () => {
    const { agent, bot, proactive, sent } = world();
    agent.idle = false;
    bot.emit('playerJoined', { username: 'Alex' });
    agent.shut_up = true;
    proactive.update();
    agent.shut_up = false;
    agent.idle = true;
    proactive.update();
    assert.equal(sent.length, 0);
});

test('a player coming up to the bot is told once, after they have been far off', () => {
    const { bot, proactive, sent, at } = world({ event_cooldown_secs: 0, min_interval_secs: 0 });
    proactive.update();
    for (const distance of [5, 9, 5, 13, 9]) {
        bot.players.Steve.entity = at(distance);
        proactive.update();
    }
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Steve came up to you/);
    bot.players.Steve.entity = at(4);
    proactive.update();
    assert.equal(sent.length, 2);
});

test('a blow counts as an attack when the server says a player dealt it', () => {
    const { bot, sent } = world({ event_cooldown_secs: 0 });
    bot.health -= 1;
    bot.emit('health'); // a fall, with Steve standing by
    bot.emit('entityHurt', bot.entity, { type: 'hostile', name: 'zombie' });
    bot.emit('entityHurt', bot.entity, null);
    bot.emit('entityHurt', bot.players.Steve.entity, { type: 'player', username: 'Alex' });
    bot.emit('entityHurt', bot.entity, { type: 'player', username: 'OtherBot' });
    assert.equal(sent.length, 0);
    bot.emit('entityHurt', bot.entity, { type: 'player', username: 'Steve' });
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Steve hit you/);
});

test('an item picked up next to a player is told, one picked up at work is not', () => {
    const { agent, bot, sent, at } = world();
    bot.players.Steve.entity = at(3);
    const item = { name: 'item', getDroppedItem: () => ({ name: 'bread', count: 3 }) };
    agent.actions.currentActionLabel = 'action:collectBlocks';
    bot.emit('playerCollect', bot.entity, item);
    agent.actions.currentActionLabel = 'mode:item_collecting';
    bot.emit('playerCollect', bot.players.Steve.entity, item);
    assert.equal(sent.length, 0);
    bot.emit('playerCollect', bot.entity, item);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /3 bread near Steve/);
});

test('an item whose name can not be read is still told', () => {
    const { bot, sent, at } = world();
    bot.players.Steve.entity = at(3);
    bot.emit('playerCollect', bot.entity, { name: 'item', getDroppedItem: () => { throw new Error('no metadata'); } });
    assert.match(sent[0].text, /picked up an item near Steve/);
});

test('the idle event comes after the quiet time, with a budget for what it starts', async () => {
    const { proactive, clock, sent } = world();
    clock.time += 300000 + 60000 - 20000 - 1;
    proactive.update();
    assert.equal(sent.length, 0);
    clock.time += 1;
    proactive.update();
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Nothing has happened for 6 minute\(s\)\. Online: Steve\./);
    assert.equal(sent[0].max_responses, 15);
    assert.deepEqual(sent[0].budget, { max_minutes: 10, max_prompts: 15 });
    await new Promise(resolve => setTimeout(resolve));
    assert.equal(proactive.activityBudget(), null);
});

test('no idle event while a goal is active, and an action or a player starts the quiet time again', () => {
    const { agent, proactive, clock, sent } = world();
    const pass = (seconds) => { clock.time += seconds * 1000; proactive.update(); };
    agent.goal = true;
    pass(1000);
    agent.goal = false;
    pass(300);
    agent.idle = false;
    pass(10);
    agent.idle = true;
    pass(300);
    agent.player_inputs++;
    pass(300);
    assert.equal(sent.length, 0);
    pass(360);
    assert.equal(sent.length, 1);
});

// a goal loop whose agent answers every message with the given number of prompts
function goal(prompts_per_message = 1) {
    const system = [];
    const asked = [];
    const agent = {
        prompts_started: 0, player_inputs: 0,
        history: { add: (source, text) => Promise.resolve(system.push(text)), save: () => Promise.resolve() },
        actions: { stop: () => Promise.resolve() },
        openChat: () => {},
        handleMessage: async (source, message, max_responses) => {
            asked.push(max_responses);
            await agent.during?.();
            agent.prompts_started += max_responses === -1 ? prompts_per_message : Math.min(prompts_per_message, max_responses);
            return true;
        },
    };
    const self_prompter = new SelfPrompter(agent);
    self_prompter.cooldown = 0;
    return { agent, self_prompter, system, asked };
}

const settled = async (self_prompter) => {
    while (self_prompter.loop_active) await new Promise(resolve => setTimeout(resolve));
};

test('a budgeted goal ends at its prompt limit and says so', async () => {
    const { self_prompter, system, asked } = goal(2);
    self_prompter.start('build a hut', { max_minutes: 10, max_prompts: 5 });
    await settled(self_prompter);
    assert.deepEqual(asked, [5, 3, 1]);
    assert.ok(self_prompter.isStopped());
    assert.equal(system.length, 1);
    assert.match(system[0], /time you gave yourself .*build a hut.* is up/);
});

test('a budgeted goal ends at its time limit', async (t) => {
    let time = 1000000;
    t.mock.method(Date, 'now', () => time);
    const { agent, self_prompter, system, asked } = goal();
    agent.during = () => {
        time += 4 * 60000;
        assert.equal(self_prompter.shouldInterrupt(true), asked.length === 3, 'a chain of commands is cut short too');
    };
    self_prompter.start('dig', { max_minutes: 10, max_prompts: 15 });
    await settled(self_prompter);
    assert.equal(asked.length, 3);
    assert.ok(self_prompter.isStopped());
    assert.equal(system.length, 1);
});

test('a goal without a budget goes on', async () => {
    const { agent, self_prompter, system, asked } = goal();
    agent.during = () => { if (asked.length === 30) self_prompter.interrupt = true; };
    self_prompter.start('mine');
    await settled(self_prompter);
    assert.equal(asked.length, 30);
    assert.equal(asked[0], -1);
    assert.ok(self_prompter.isActive());
    assert.equal(system.length, 0);
});

test('rewording a budgeted goal keeps the budget, unless a player has spoken', async () => {
    const budget = { max_minutes: 10, max_prompts: 4 };
    const first = goal();
    first.agent.during = () => { if (first.asked.length === 2) first.self_prompter.start('something else'); };
    first.self_prompter.start('wander', budget);
    await settled(first.self_prompter);
    assert.equal(first.asked.length, 4);
    assert.ok(first.self_prompter.isStopped());

    const second = goal();
    second.agent.during = () => {
        if (second.asked.length === 2) {
            second.agent.player_inputs++;
            second.self_prompter.start('what the player asked for');
        }
        if (second.asked.length === 8) second.self_prompter.interrupt = true;
    };
    second.self_prompter.start('wander', budget);
    await settled(second.self_prompter);
    assert.equal(second.self_prompter.budget, null);
    assert.equal(second.asked.length, 8);
});

test('a budgeted goal is saved as one and not resumed', async () => {
    const { agent, self_prompter, asked } = goal();
    agent.name = name;
    agent.self_prompter = self_prompter;
    const history = new History(agent);
    Object.assign(self_prompter, { state: 1, prompt: 'wander', budget: { max_minutes: 10, max_prompts: 15 } });
    await history.save();
    const saved = JSON.parse(readFileSync(history.memory_fp, 'utf8'));
    assert.equal(saved.self_prompt_budgeted, true);

    const restarted = new SelfPrompter(agent);
    await restarted.handleLoad(saved.self_prompt, saved.self_prompting_state, saved.self_prompt_budgeted);
    assert.ok(restarted.isStopped());
    assert.equal(restarted.loop_active, false);
    assert.equal(asked.length, 0);
});
