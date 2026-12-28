// The goal and its steps as kept outside the conversation: the store alone, on a temporary folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import os from 'os';
import process from 'process';
import path from 'path';
import { IntentStore, parseSteps } from '../../src/agent/intent.js';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-intent-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

let names = 0;
const store = () => new IntentStore({ name: `bot${names++}` });

test('steps are read from one text, with or without numbers', () => {
    assert.deepEqual(parseSteps('1. dig down; 2) lay the steps ;\n- light it;;').map(step => step.text),
        ['dig down', 'lay the steps', 'light it']);
    assert.deepEqual(parseSteps('烤魚；存進箱子；回報').map(step => step.text), ['烤魚', '存進箱子', '回報']);
    assert.deepEqual(parseSteps(''), []);
    assert.equal(parseSteps(Array(40).fill('a').join(';')).length, 20);
});

test('a goal is worked step by step, and says when the last is done', () => {
    const intent = store();
    intent.begin({ goal: 'stairs to y 30', asked_by: 'Steve', done_when: 'a step at y 30', steps: 'dig; place; light' });
    assert.equal(intent.stepInHand().index, 0);
    assert.match(intent.stepDone('dug to y 30'), /Step 1 is done\. Now step 2: place/);
    assert.match(intent.stepDone(), /Now step 3: light/);
    assert.match(intent.stepDone(), /it was the last.*a step at y 30.*endGoal/);
    assert.match(intent.stepDone(), /Every step is already done/);
    const text = intent.render();
    assert.match(text, /YOUR CURRENT GOAL \(asked by Steve\): "stairs to y 30"/);
    assert.match(text, /\[done\] 1\. dig \(dug to y 30\)/);
});

test('a new plan keeps what is done and replaces the rest', () => {
    const intent = store();
    intent.begin({ goal: 'a house', steps: 'gather wood; build walls; add a roof' });
    intent.stepDone();
    assert.match(intent.replan('gather cobblestone; build walls of stone', 'no more trees'), /2 new steps\. Now step 2: gather cobblestone/);
    assert.deepEqual(intent.current.steps.map(step => step.state), ['done', 'doing', 'todo']);
    assert.equal(intent.replan(''), 'No steps were given.');
});

test('the goal survives a restart with its progress, a goal of its own idea does not', () => {
    const agent = { name: `bot${names++}` };
    const before = new IntentStore(agent);
    before.begin({ goal: 'fill the chest with bread', steps: 'harvest; bake; store' });
    before.stepDone('24 wheat');
    const after = new IntentStore(agent);
    after.load();
    assert.equal(after.current.goal, 'fill the chest with bread');
    assert.equal(after.stepInHand().step.text, 'bake');
    assert.equal(after.current.steps[0].note, '24 wheat');

    before.begin({ goal: 'look around', budgeted: true });
    const idle = new IntentStore(agent);
    idle.load();
    assert.equal(idle.current, null);
});

test('a side job puts the goal aside and gives it back when it ends', () => {
    const intent = store();
    intent.begin({ goal: 'dig the tunnel', steps: 'dig; light' });
    intent.stepDone();
    intent.begin({ goal: 'bring Steve ten logs', aside: true });
    assert.equal(intent.current.goal, 'bring Steve ten logs');
    assert.match(intent.render(), /Put aside, to take up again after this: "dig the tunnel"/);
    const back = intent.finish();
    assert.equal(back.goal, 'dig the tunnel');
    assert.equal(intent.stepInHand().step.text, 'light', 'where it was left');
    assert.equal(intent.finish(), null);
    assert.equal(intent.render(), '');
});

test('a goal that replaces another drops it, and the same goal said again keeps its progress', () => {
    const intent = store();
    intent.begin({ goal: 'dig the tunnel', steps: 'dig; light' });
    intent.stepDone();
    intent.begin({ goal: 'dig the tunnel' });
    assert.equal(intent.stepInHand().step.text, 'light');
    intent.begin({ goal: 'chop trees instead' });
    assert.equal(intent.suspended.length, 0);
    assert.equal(intent.finish(), null);
});

test('a stopped goal is shown as stopped, with how to take it up', () => {
    const intent = store();
    intent.begin({ goal: 'dig the tunnel' });
    assert.match(intent.render(false), /stopped for now.*goal with no params/);
});

test('new steps fit a full list, and a plan made after the last step is taken up', () => {
    const intent = store();
    intent.begin({ goal: 'a long job', steps: Array.from({ length: 20 }, (_, i) => `step ${i + 1}`).join(';') });
    for (let i = 0; i < 20; i++) intent.stepDone();
    assert.match(intent.replan('one more; and another'), /2 new steps\. Now step 19: one more/);
    assert.equal(intent.current.steps.length, 20);
    assert.equal(intent.current.steps[0].text, 'step 3', 'the oldest done steps made room');
});

test('a saved file that is not what was written is read as far as it makes sense', () => {
    const agent = { name: `bot${names++}` };
    mkdirSync(`./bots/${agent.name}`, { recursive: true });
    const write = (content) => writeFileSync(`./bots/${agent.name}/intent.json`, JSON.stringify(content));
    write({ current: { goal: 'no steps here' }, suspended: [null, { goal: '' }, { goal: 'older', steps: [{ text: 'a', state: 'odd' }, 7] }] });
    const intent = new IntentStore(agent);
    intent.load();
    assert.equal(intent.had_file, true);
    assert.match(intent.render(), /YOUR CURRENT GOAL: "no steps here"/);
    assert.deepEqual(intent.suspended.map(goal => goal.steps), [[{ text: 'a', state: 'todo', note: '' }]]);
    write([1, 2]);
    intent.load();
    assert.equal(intent.current, null);
    writeFileSync(`./bots/${agent.name}/intent.json`, 'not json');
    intent.load();
    assert.equal(intent.current, null);
    assert.equal(store().had_file, false);
});
