import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'fs';
import { setSettings } from '../../src/agent/settings.js';
import { History } from '../../src/agent/history.js';

const name = 'unit_test_history';
after(() => rmSync(`./bots/${name}`, { recursive: true, force: true }));

// summarizing prints the whole memory, which here is thousands of filler characters
const console_log = console.log;
console.log = () => {};
after(() => { console.log = console_log; });

// a history whose model answers every request for a summary with one of the given length
function historyWithSummary(length, settings = {}) {
    setSettings({ max_messages: 15, ...settings });
    const agent = { name, prompter: { promptMemSaving: async () => 'x'.repeat(length) } };
    return new History(agent);
}

test('a memory summary of the length that was asked for is kept whole', async () => {
    const history = historyWithSummary(4000);
    await history.summarizeMemories([]);
    assert.equal(history.memory.length, 4000);
});

test('a summary that overshoots a little is kept whole too', async () => {
    const history = historyWithSummary(5500);
    await history.summarizeMemories([]);
    assert.equal(history.memory.length, 5500);
});

test('a summary far over the limit is cut off and says so', async () => {
    const history = historyWithSummary(9000);
    await history.summarizeMemories([]);
    assert.ok(history.memory.startsWith('x'.repeat(6000) + '...'));
    assert.match(history.memory, /Memory truncated to 6000 chars/);
});

test('the limit comes from the max_memory_chars setting', async () => {
    const history = historyWithSummary(2000, { max_memory_chars: 1000 });
    assert.equal(history.max_memory_chars, 1000);
    await history.summarizeMemories([]);
    assert.match(history.memory, /Memory truncated to 1500 chars/);
});

test('an empty summary leaves the old memory alone', async () => {
    const history = historyWithSummary(0);
    history.memory = 'what I knew before';
    await history.summarizeMemories([]);
    assert.equal(history.memory, 'what I knew before');
});

test('a turn is stored with the time it was added, and the model gets it without', async () => {
    const history = historyWithSummary(100, { max_messages: 6 });
    let summarized = null;
    history.agent.prompter.promptMemSaving = async (turns) => { summarized = turns; return 'summary'; };
    history.agent.self_prompter = { state: 0, isStopped: () => true };
    const before = Date.now();
    await history.add('someone', 'hello');
    assert.ok(history.turns[0].time >= before);
    assert.deepEqual(history.getHistory(), [{ role: 'user', content: 'someone: hello' }]);
    for (let i = 0; i < 5; i++) await history.add(i % 2 ? 'someone' : name, 'turn ' + i);
    await history.idle();
    assert.ok(summarized.length > 0 && summarized.every(turn => !('time' in turn)), 'the summary is asked for without times');
    const stored = JSON.parse(readFileSync(history.full_history_fp, 'utf8'));
    assert.ok(stored.length > 0 && stored.every(turn => Number.isFinite(turn.time)), 'and the file keeps them');
});

// a history whose model is asked for a summary through the returned control: it answers when told to
function historyWithSlowSummary(max_messages = 6) {
    setSettings({ max_messages });
    const control = { asked: [], answer: null };
    const agent = {
        name,
        self_prompter: { state: 0, isStopped: () => true },
        prompter: { promptMemSaving: (turns) => new Promise((resolve, reject) => { control.asked.push(turns); control.answer = resolve; control.fail = reject; }) },
    };
    return { history: new History(agent), control };
}

// lets a compaction that was started get as far as asking the model
const tick = () => new Promise(resolve => setTimeout(resolve));

async function fill(history, count, from = 0) {
    for (let i = from; i < from + count; i++) await history.add(i % 2 ? name : 'someone', 'turn ' + i);
}

test('adding a turn does not wait for the summary, and the turns being summarized stay in the conversation', async () => {
    const { history, control } = historyWithSlowSummary();
    await fill(history, 6); // returns although the model has not answered
    await tick();
    assert.equal(control.asked.length, 1, 'the summary was asked for');
    assert.equal(history.memory, '');
    assert.equal(history.getHistory().length, 6, 'nothing left the conversation yet');

    control.answer('what happened');
    await history.idle();
    assert.equal(history.memory, 'what happened');
    assert.ok(history.getHistory().length < 6, 'the summarized turns are gone');
    assert.equal(history.getHistory()[0].role, 'user');
});

test('turns whose summary failed stay, and are summarized with the next ones', async () => {
    const { history, control } = historyWithSlowSummary();
    await fill(history, 6);
    await tick();
    const first = control.asked[0].length;
    control.fail(new Error('model is down'));
    await history.idle();
    assert.equal(history.memory, '');
    assert.equal(history.getHistory().length, 6);
    assert.equal(history.full_history_fp, undefined, 'and nothing was archived');

    await fill(history, 6, 6);
    await tick();
    assert.ok(control.asked[1].length > first, 'the second summary covers the first turns too');
    assert.deepEqual(control.asked[1].slice(0, first), control.asked[0]);
    control.answer('both parts');
    await history.idle();
    assert.equal(history.memory, 'both parts');
    assert.equal(history.pending.length, 0);
});

test('turns waiting for a summary are saved with the conversation', async () => {
    const { history, control } = historyWithSlowSummary();
    await fill(history, 6);
    await tick();
    history.save();
    const saved = JSON.parse(readFileSync(history.memory_fp, 'utf8'));
    assert.equal(saved.turns.length, 6);
    control.answer('done');
    await history.idle();
});

test('after three failed summaries the turns leave the conversation anyway', async () => {
    setSettings({ max_messages: 6 });
    const agent = { name, self_prompter: { state: 0, isStopped: () => true }, prompter: { promptMemSaving: () => Promise.resolve('') } };
    const history = new History(agent);
    const console_warn = console.warn;
    console.warn = () => {};
    let added = 0;
    try {
        // every compaction fails. The third one gives up on the turns that waited and archives them
        while (history.full_history_fp === undefined && added < 40) {
            await history.add(added % 2 ? name : 'someone', 'turn ' + added++);
            await history.idle();
        }
    } finally {
        console.warn = console_warn;
    }
    assert.equal(history.pending.length, 0);
    assert.ok(history.getHistory().length < 6);
    assert.ok(JSON.parse(readFileSync(history.full_history_fp, 'utf8')).length >= 12, 'they are in the archive');
});
