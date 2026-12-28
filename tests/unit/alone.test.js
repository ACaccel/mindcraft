// A goal is paused when every human player has been offline for a while, and taken up again when one is back.
// The watch alone, with the real intent store, a stand-in goal loop and a clock set by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import process from 'process';
import path from 'path';
import settings from '../../src/agent/settings.js';
import { AloneWatch } from '../../src/agent/alone.js';
import { IntentStore } from '../../src/agent/intent.js';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-alone-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

let names = 0;
function make({ secs = 300, intent = true } = {}) {
    settings.pause_when_alone_secs = secs;
    const clock = { now: 0 };
    const agent = { name: `alone_bot${names++}`, bot: { username: 'bot', players: { bot: {}, steve: {} } }, notes: [] };
    agent.history = { add: (role, text) => { agent.notes.push(text); }, save() {} };
    agent.intent = intent ? new IntentStore(agent) : null;
    agent.self_prompter = {
        active: false, prompt: '', budget: null, starts: 0,
        isActive() { return this.active; },
        isStopped() { return !this.active; },
        start(prompt) {
            this.active = true;
            this.starts++;
            if (prompt) this.prompt = prompt;
            agent.intent?.begin({ goal: this.prompt, budgeted: !!this.budget });
        },
        stop() { this.active = false; return Promise.resolve(); },
    };
    const watch = new AloneWatch(agent, () => clock.now);
    const after = async (secs) => { clock.now += secs * 1000; await watch.update(); };
    return { agent, watch, after };
}

test('a goal is paused five minutes after the last player left, and goes on when one is back', async () => {
    const { agent, watch, after } = make();
    agent.self_prompter.start('smelt the fish');
    await after(60);
    assert.equal(agent.self_prompter.active, true);
    delete agent.bot.players.steve;
    await after(1);
    await after(298);
    assert.equal(agent.self_prompter.active, true, 'paused before the time was up');
    await after(2);
    assert.equal(agent.self_prompter.active, false);
    assert.equal(watch.waiting, true);
    assert.equal(agent.intent.current.goal, 'smelt the fish');
    assert.match(agent.notes.at(-1), /offline for 5 minute.*'smelt the fish' is paused/);

    // the flag is kept with the intent, so a restart does not lose it
    const again = new IntentStore(agent);
    again.load();
    assert.equal(again.waiting_for_players, true);

    await after(3600);
    assert.equal(agent.self_prompter.active, false);
    agent.bot.players.alex = {};
    await after(1);
    assert.equal(agent.self_prompter.active, true);
    assert.equal(watch.waiting, false);
    assert.match(agent.notes.at(-1), /alex is online again/);
});

test('a player who comes back in time resets the clock, and work without a goal is left alone', async () => {
    const { agent, after } = make();
    agent.self_prompter.start('dig');
    delete agent.bot.players.steve;
    await after(11);
    await after(200);
    agent.bot.players.steve = {};
    await after(1);
    delete agent.bot.players.steve;
    await after(1);
    await after(298);
    assert.equal(agent.self_prompter.active, true);
    await after(2);
    assert.equal(agent.self_prompter.active, false);

    const idle = make();
    delete idle.agent.bot.players.steve;
    await idle.after(11);
    await idle.after(600);
    assert.equal(idle.watch.waiting, false);
    idle.agent.bot.players.steve = {};
    await idle.after(1);
    assert.equal(idle.agent.self_prompter.starts, 0);
});

test('a goal ended or replaced while waiting is not brought back', async () => {
    const { agent, watch, after } = make();
    agent.self_prompter.start('dig');
    delete agent.bot.players.steve;
    await after(11);
    await after(300);
    assert.equal(watch.waiting, true);
    agent.intent.finish();
    agent.bot.players.steve = {};
    await after(1);
    assert.equal(agent.self_prompter.starts, 1);
});

test('a goal the bot gave itself is ended, not kept; 0 never pauses; it works without a kept intent', async () => {
    const own = make();
    own.agent.self_prompter.budget = { max_minutes: 30, max_prompts: 20 };
    own.agent.self_prompter.start('tidy the chests');
    delete own.agent.bot.players.steve;
    await own.after(11);
    await own.after(300);
    assert.equal(own.agent.self_prompter.active, false);
    assert.equal(own.watch.waiting, false);
    assert.equal(own.agent.intent.current, null);

    const off = make({ secs: 0 });
    off.agent.self_prompter.start('dig');
    delete off.agent.bot.players.steve;
    await off.after(11);
    await off.after(36000);
    assert.equal(off.agent.self_prompter.active, true);

    const plain = make({ intent: false });
    plain.agent.self_prompter.start('dig');
    delete plain.agent.bot.players.steve;
    await plain.after(11);
    await plain.after(300);
    assert.equal(plain.agent.self_prompter.active, false);
    plain.agent.bot.players.steve = {};
    await plain.after(1);
    assert.equal(plain.agent.self_prompter.active, true);
});
