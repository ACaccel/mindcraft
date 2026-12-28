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

// ---- checked work: steps that can be checked, and what was tried

const checked = (agent = { name: `bot${names++}` }) => Object.assign(new IntentStore(agent), { verify: true });
const long = 'go to the forest, cut twenty logs, carry them home, saw them into planks and build the floor of the house';
const ran = (result, message = '', more = {}) => ({ success: true, result, message: `Action output:\n${message}\n`, interrupted: false, timedout: false, ...more });

test('one long step is refused once, keeps the goal, and is then taken', () => {
    const intent = checked();
    intent.begin({ goal: 'a floor', done_when: 'planks at y 64', steps: long, written: true });
    assert.equal(intent.current.goal, 'a floor');
    assert.deepEqual(intent.current.steps, []);
    assert.match(intent.advice.join(), /Split the work into several short steps/);
    intent.begin({ goal: 'a floor', steps: long, written: true });
    assert.equal(intent.stepInHand().step.text, long);
    assert.deepEqual(intent.advice, []);
});

test('replan refuses a long step once per goal, several short ones pass', () => {
    const intent = checked();
    intent.begin({ goal: 'a floor', steps: 'cut logs; lay planks', written: true });
    assert.match(intent.replan(long), /were not taken/);
    assert.equal(intent.stepInHand().step.text, 'cut logs');
    assert.match(intent.replan(long), /1 new steps/);
    intent.begin({ goal: 'a wall', steps: `${'a'.repeat(100)}; b`, written: true });
    assert.equal(intent.current.steps.length, 2, 'among several, more detail is fine');
    assert.match(intent.replan(`${'a'.repeat(200)}; b`), /were not taken/);
});

test('a goal for a player with no done_when is asked for one once, and keeps its progress', () => {
    const intent = checked();
    intent.begin({ goal: 'a floor', asked_by: 'Steve', steps: 'cut logs; lay planks', written: true });
    assert.match(intent.advice.join(), /done_when/);
    intent.stepDone();
    intent.begin({ goal: 'a floor', asked_by: 'Steve', written: true });
    assert.deepEqual(intent.advice, []);
    intent.begin({ goal: 'a floor', done_when: 'planks at y 64', written: true });
    assert.equal(intent.stepInHand().step.text, 'lay planks');
});

test('side jobs, budgeted goals, goals taken up again and the setting off are not checked', () => {
    for (const [verify, details] of [[true, { aside: true }], [true, { budgeted: true }], [true, { written: false }], [false, {}]]) {
        const intent = Object.assign(checked(), { verify });
        intent.begin({ goal: 'a floor', asked_by: 'Steve', steps: long, written: true, ...details });
        assert.deepEqual(intent.advice, []);
        assert.equal(intent.current.steps.length, 1);
        if (details.aside || details.budgeted) assert.match(intent.replan(long), /1 new steps/);
    }
});

test('what was tried is kept with the step, capped, saved and shown', () => {
    const agent = { name: `bot${names++}` };
    const intent = checked(agent);
    intent.begin({ goal: 'a floor', steps: 'cut logs; lay planks' });
    for (let i = 0; i < 10; i++) intent.noteAttempt('collectBlocks', { type: 'oak_log', num: i }, ran(true, 'Collected.'));
    intent.noteAttempt('goTo', { target: { block_loc: [1, 64, 2] } }, ran(false, `No path found.\n${'x'.repeat(300)}`));
    assert.equal(intent.stepInHand().step.attempts.length, 8);
    assert.ok(intent.stepInHand().step.attempts.at(-1).line.length <= 120);
    const after = checked(agent);
    after.load();
    assert.match(after.render(), /Tried in this step, latest last:\n- collectBlocks type=oak_log num=3: ok \(Collected\.\)/);
    assert.match(after.render(), /- goTo target=\{"block_loc":\[1,64,2\]\}: failed/);
    after.stepDone();
    assert.ok(!after.render().includes('Tried'), 'a new step starts clean');
});

test('the same action failing again is pointed out, interruptions are not failures', () => {
    const intent = checked();
    intent.begin({ goal: 'get home' });
    const go = (x, run) => intent.noteAttempt('goTo', { target: { block_loc: [x, 64, 2] } }, run);
    go(1, ran(false, 'No path found.'));
    assert.equal(intent.repeatWarning(), '');
    go(1, ran(false, '', { interrupted: true }));
    assert.equal(intent.repeatWarning(), '');
    go(2, ran(false, 'No path found.'));
    assert.match(intent.repeatWarning(), /goTo .* has failed 2 times in a row: No path found\.\. Do not repeat it unchanged/);
    go(1, ran(undefined, '', { interrupted: true, timedout: true }));
    assert.match(intent.repeatWarning(), /^STOP: .*3 times/);
    go(100, ran(false, 'No path found.'));
    assert.equal(intent.repeatWarning(), '', 'somewhere else is another try');
    go(100, ran(true, '', { timedout: true }));
    assert.equal(intent.current.attempts.at(-1).outcome, 'ok', 'a time out flag left over from before');
    intent.verify = false;
    go(1, ran(false));
    assert.equal(intent.current.attempts.length, 6);
});
