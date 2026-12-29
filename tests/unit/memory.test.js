import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import settings, { setSettings } from '../../src/agent/settings.js';
import { CACHE_BREAK } from '../../src/utils/text.js';
import { History } from '../../src/agent/history.js';
import { FactStore } from '../../src/agent/memory/facts.js';
import { Archive, tokenize } from '../../src/agent/memory/archive.js';
import { parseConsolidation } from '../../src/agent/memory/consolidate.js';
import { Prompter } from '../../src/models/prompter.js';
import { getCommand, getCommandDocs } from '../../src/agent/commands/index.js';

const name = 'unit_test_memory';
const dir = `./bots/${name}`;
mkdirSync(dir, { recursive: true });
after(() => rmSync(dir, { recursive: true, force: true }));

const console_log = console.log, console_warn = console.warn;
console.log = () => {};
console.warn = () => {};
after(() => { console.log = console_log; console.warn = console_warn; });

let files = 0;
const factStore = (max_chars) => new FactStore(`${dir}/facts-${files++}.json`, max_chars);

// ---- facts

test('facts are added, updated and deleted one at a time, and the rest stay as they were', () => {
    const facts = factStore();
    const base = facts.add({ category: 'place', subject: 'base', text: 'Oak house at 10, 64, -20' }).id;
    const steve = facts.add({ category: 'player', subject: 'steve', text: 'Likes to build' }).id;
    const table = facts.add({ category: 'place', subject: 'crafting table', text: 'At -57, 57, -43' }).id;

    const changed = facts.apply([
        { op: 'update', id: steve, text: 'Likes to build, asked for 20 oak logs' },
        { op: 'delete', id: table },
        { op: 'add', category: 'agreement', subject: 'steve', text: 'Never dig under the base' },
    ]);
    assert.deepEqual([changed.added, changed.updated, changed.deleted, changed.ignored.length], [1, 1, 1, 0]);
    assert.equal(facts.facts.find(fact => fact.id === base).text, 'Oak house at 10, 64, -20');
    assert.equal(facts.facts.find(fact => fact.id === steve).text, 'Likes to build, asked for 20 oak logs');
    assert.ok(!facts.facts.some(fact => fact.id === table));
    assert.equal(facts.facts.length, 3);
});

test('a change that makes no sense is left out and the others are made', () => {
    const facts = factStore();
    const changed = facts.apply([
        { op: 'update', id: 'f99', text: 'nobody' },
        { op: 'add', category: 'weather', subject: 'x', text: 'y' },
        { op: 'add', category: 'place', subject: 'x', text: '' },
        { op: 'rename', id: 'f1' },
        'delete everything',
        { op: 'add', category: 'place', subject: 'mine', text: 'Iron at -46, 42, -61' },
    ]);
    assert.equal(changed.added, 1);
    assert.equal(changed.ignored.length, 5);
    assert.equal(facts.facts.length, 1);
});

test('facts survive being saved and loaded, and new ids do not reuse old ones', () => {
    const facts = factStore();
    const first = facts.add({ category: 'place', subject: 'base', text: 'Here' }).id;
    facts.apply([{ op: 'delete', id: first }]);
    facts.add({ category: 'player', subject: 'alex', text: 'Friendly' });
    facts.save();
    const loaded = new FactStore(facts.file_path);
    loaded.load();
    assert.deepEqual(loaded.facts.map(fact => fact.text), ['Friendly']);
    assert.notEqual(loaded.add({ category: 'place', subject: 'a', text: 'b' }).id, first);
});

test('the same fact is not kept twice', () => {
    const facts = factStore();
    const a = facts.add({ category: 'place', subject: 'base', text: 'Here' });
    const b = facts.add({ category: 'place', subject: 'base', text: '  Here ' });
    assert.equal(a.id, b.id);
    assert.equal(facts.facts.length, 1);
});

test('over the limit, events go before other facts and the longest unchanged go first', () => {
    const facts = factStore(120);
    const text = 'x'.repeat(36);
    const ids = [
        facts.add({ category: 'event', subject: 'old', text: text + '1' }).id,
        facts.add({ category: 'place', subject: 'base', text: text + '2' }).id,
        facts.add({ category: 'event', subject: 'new', text: text + '3' }).id,
        facts.add({ category: 'player', subject: 'bob', text: text + '4' }).id,
    ];
    facts.facts.forEach((fact, i) => fact.updated = 1000 + i);
    const deleted = facts.trim();
    assert.deepEqual(deleted.map(fact => fact.id), [ids[0], ids[2]]);
    assert.ok(facts.chars <= 120);
    assert.deepEqual(facts.facts.map(fact => fact.category), ['place', 'player']);
});

test('what the agent thinks of players and of itself is added, updated and shown like other facts', () => {
    const facts = factStore();
    const view = facts.add({ category: 'impression', subject: 'steve', text: 'Shares food' }).id;
    const wish = facts.add({ category: 'self', subject: 'hill', text: 'Wants a tower there' }).id;
    const changed = facts.apply([
        { op: 'add', category: 'place', subject: 'base', text: 'Here' },
        { op: 'update', id: view, text: 'Shares food, is owed a favour' },
    ]);
    assert.deepEqual([changed.added, changed.updated, changed.ignored.length], [1, 1, 0]);
    assert.equal(facts.render(true).replace(/\(f\d+\) /g, ''),
        '[impression]\n- steve: Shares food, is owed a favour\n[self]\n- hill: Wants a tower there\n[place]\n- base: Here');
    assert.ok(facts.render(true).includes(`(${wish}) hill`));
});

test('over the limit, events go first, then impressions, then self, then the rest', () => {
    const facts = factStore(100000);
    // the longer lasting a category is, the older its fact here, so age alone would give the opposite order
    for (const category of ['player', 'self', 'impression', 'event'])
        facts.add({ category, subject: category, text: 'x' });
    facts.facts.forEach((fact, i) => fact.updated = 1000 + i);
    facts.max_chars = 0;
    assert.deepEqual(facts.trim().map(fact => fact.category), ['event', 'impression', 'self', 'player']);
});

test('a fact file from before impressions and self loads and is shown as it was', () => {
    const file = `${dir}/earlier.json`;
    writeFileSync(file, JSON.stringify({ next_id: 4, facts: [
        { id: 'f1', category: 'player', subject: 'steve', text: 'Friendly', updated: 1 },
        { id: 'f2', category: 'place', subject: 'base', text: 'Here', updated: 2 },
        { id: 'f3', category: 'event', subject: 'storm', text: 'Lightning hit the barn', updated: 3 },
    ] }));
    const facts = new FactStore(file);
    facts.load();
    assert.equal(facts.render(), '[player]\n- steve: Friendly\n[place]\n- base: Here\n[event]\n- storm: Lightning hit the barn');
});

test('a fact of an unknown category in the file is kept, not shown, and evicted with the lasting ones', () => {
    const file = `${dir}/unknown.json`;
    writeFileSync(file, JSON.stringify({ next_id: 3, facts: [
        { id: 'f1', category: 'weather', subject: 'sky', text: 'Rain', updated: 1 },
        { id: 'f2', category: 'self', subject: 'river', text: 'Likes it', updated: 2 },
    ] }));
    const facts = new FactStore(file);
    facts.load();
    assert.equal(facts.render(), '[self]\n- river: Likes it');
    facts.save();
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).facts.length, 2);
    facts.max_chars = 0;
    assert.deepEqual(facts.trim().map(fact => fact.id), ['f2', 'f1']);
});

test('facts are shown by category, with ids only for the model that changes them', () => {
    const facts = factStore();
    const id = facts.add({ category: 'player', subject: 'steve', text: 'Likes to build' }).id;
    assert.equal(facts.render(), '[player]\n- steve: Likes to build');
    assert.equal(facts.render(true), `[player]\n- (${id}) steve: Likes to build`);
    assert.equal(factStore().render(), '');
});

// ---- what the model answers when storing

test('a memory answer is read from JSON, bare or in a code block', () => {
    const answer = '{"facts": [{"op": "delete", "id": "f1"}], "summary": "Went mining."}';
    assert.deepEqual(parseConsolidation(answer), { summary: 'Went mining.', facts: [{ op: 'delete', id: 'f1' }] });
    assert.deepEqual(parseConsolidation('```json\n' + answer + '\n```'), parseConsolidation(answer));
    assert.deepEqual(parseConsolidation('{"summary": "Nothing new."}'), { summary: 'Nothing new.', facts: [] });
});

test('a plain text answer, as older profiles ask for, is the summary', () => {
    assert.deepEqual(parseConsolidation('Met steve. Built a house.'), { summary: 'Met steve. Built a house.', facts: [] });
});

test('an empty answer is nothing, and a broken JSON answer is an error', () => {
    assert.equal(parseConsolidation(''), null);
    assert.equal(parseConsolidation('  \n'), null);
    assert.throws(() => parseConsolidation('{"facts": [{"op": "add", "summary": '), /not valid JSON/);
    assert.throws(() => parseConsolidation('{"facts": []}'), /no "summary"/);
    assert.throws(() => parseConsolidation('{"facts": "none", "summary": "x"}'), /not a list/);
});

// ---- the archive

test('text is found by words, numbers and pairs of Chinese characters', () => {
    assert.deepEqual(tokenize('Iron ore at (-46, 42, -61)!'), ['iron', 'ore', 'at', '46', '42', '61']);
    assert.deepEqual(tokenize('工作台在家裡'), ['工作', '作台', '台在', '在家', '家裡']);
    assert.deepEqual(tokenize('給 ACaccel 9個銅錠'), ['給', 'acaccel', '9', '個銅', '銅錠']);
});

function archiveWith(...chunks) {
    const archive = new Archive(`${dir}/none`);
    for (const chunk of chunks) archive.append(chunk.map((turn, i) => ({ time: 1798388000000 + i * 60000, ...turn })));
    return archive;
}

const mining = [
    { role: 'user', content: 'steve: where did you find the iron ore?' },
    { role: 'assistant', content: 'Iron ore is at -46, 42, -61, west of the base.' },
    { role: 'user', content: 'steve: nice, thanks' },
];
const cooking = [
    { role: 'user', content: 'alex: 我把銅錠放在箱子裡了' },
    { role: 'assistant', content: '好，九個銅錠我放回基地的箱子。' },
    { role: 'system', content: 'Action output: Put 9 copper_ingot in the chest at -40, 61, -63.' },
    { role: 'user', content: 'alex: can you cook the beef' },
    { role: 'assistant', content: 'Cooking the beef in the furnace now.' },
];

test('the archive finds a passage by an English word, a Chinese word and a coordinate', () => {
    const archive = archiveWith(mining, cooking);
    const text = (passages) => passages[0].turns.map(turn => turn.content).join('\n');
    assert.match(text(archive.search('do you remember the iron ore place')), /-46, 42, -61/);
    assert.match(text(archive.search('銅錠放哪裡')), /銅錠/);
    assert.match(text(archive.search('what is at -40, 61, -63')), /copper_ingot/);
    assert.deepEqual(archive.search('quantum chromodynamics'), []);
});

test('a passage comes with the turns around it, from the same stretch of conversation only', () => {
    const archive = archiveWith(mining, cooking);
    const [passage] = archive.search('iron ore west base');
    assert.deepEqual(passage.turns.map(turn => turn.content), mining.map(turn => turn.content));
    const [first] = archive.search('我把銅錠放在箱子裡了');
    assert.ok(!first.turns.some(turn => turn.content.includes('thanks')), 'not the end of the stretch before');
});

test('the passages stay within the count and the length asked for', () => {
    const chunks = Array.from({ length: 12 }, (_, i) => [{ role: 'user', content: `steve: the diamond pickaxe number ${i} is in chest ${i}` }]);
    const archive = archiveWith(...chunks);
    assert.equal(archive.search('diamond pickaxe chest', { k: 3 }).length, 3);
    const short = archive.search('diamond pickaxe chest', { k: 10, max_chars: 100 });
    assert.ok(short.length >= 1 && short.length <= 2);
});

test('a word that is in most of a large archive does not make a match on its own', () => {
    const chunks = Array.from({ length: 30 }, (_, i) => [{ role: 'user', content: `steve said thing number ${i} about topic${i}` }]);
    const archive = archiveWith(...chunks);
    assert.deepEqual(archive.search('steve said something new today'), []);
    assert.equal(archive.search('steve said topic7 today').length, 1);
});

test('the archive reads the history files from disk, and a broken one is left out', () => {
    const histories = `${dir}/read/histories`;
    mkdirSync(histories, { recursive: true });
    writeFileSync(`${histories}/a.json`, JSON.stringify(mining));
    writeFileSync(`${histories}/b.json`, '[{"role": "user", "cont');
    const archive = new Archive(histories);
    archive.load();
    assert.equal(archive.turns.length, 3);
    assert.ok(archive.turns.every(turn => Number.isFinite(turn.time)), 'turns without a time take the file\'s');
});

test('passages are shown under the time they were said at, with who said what', () => {
    const archive = archiveWith(mining);
    const text = Archive.format(archive.search('iron ore'), 'andy');
    assert.match(text, /^\[\d{4}-\d\d-\d\d \d\d:\d\d\]\n/);
    assert.match(text, /steve: where did you find the iron ore\?\nandy: Iron ore is at -46, 42, -61/);
});

// ---- the history with all three parts

function historyAnswering(answers, settings = {}) {
    setSettings({ max_messages: 6, ...settings });
    const agent_name = `${name}/h${files++}`;
    const asked = [];
    const agent = {
        name: agent_name,
        self_prompter: { state: 0, isStopped: () => true },
        prompter: { promptMemSaving: (turns) => { asked.push(turns); return Promise.resolve(answers[Math.min(asked.length - 1, answers.length - 1)]); } },
    };
    return { history: new History(agent), asked, agent };
}

async function converse(history, lines) {
    for (const [who, text] of lines) history.add(who, text);
    await history.idle();
}

const talk = (agent) => [
    ['steve', 'my base is the oak house at 10, 64, -20'],
    [agent.name, 'Got it, the oak house.'],
    ['steve', 'never dig under it'],
    [agent.name, 'I will not.'],
    ['steve', 'now follow me'],
    [agent.name, 'Coming.'],
];

test('storing a part of the conversation changes the facts, rewrites the summary and archives the turns', async () => {
    const { history, agent } = historyAnswering([JSON.stringify({
        facts: [
            { op: 'add', category: 'place', subject: 'steve\'s base', text: 'Oak house at 10, 64, -20' },
            { op: 'add', category: 'agreement', subject: 'steve', text: 'Never dig under his base' },
        ],
        summary: 'Following steve.',
    })]);
    await converse(history, talk(agent));
    assert.equal(history.memory, 'Following steve.');
    assert.deepEqual(history.facts.facts.map(fact => fact.category), ['place', 'agreement']);
    assert.ok(JSON.parse(readFileSync(history.facts.file_path, 'utf8')).facts.length === 2, 'the facts are on disk');

    const window = history.getHistory().map(turn => turn.content).join('\n');
    assert.ok(!window.includes('10, 64, -20'), 'the turn left the conversation');
    const recalled = history.recall([{ role: 'user', content: 'steve: where is the oak house again?' }]);
    assert.match(recalled, /10, 64, -20/, 'and is found in the archive');
});

test('what is still in the conversation is not recalled from the archive', async () => {
    const { history, agent } = historyAnswering(['{"facts": [], "summary": "s"}']);
    await converse(history, talk(agent));
    assert.ok(history.getHistory().some(turn => turn.content.includes('follow me')));
    assert.equal(history.recall([{ role: 'user', content: 'steve: follow me now' }]), '');
});

test('an answer that can not be read changes neither facts nor summary, and the turns stay', async () => {
    const { history, agent } = historyAnswering(['{"facts": [{"op": "add", "category": "place"', '{"facts": [], "summary": "second try"}']);
    history.memory = 'what I knew';
    history.facts.add({ category: 'player', subject: 'steve', text: 'Friendly' });
    const console_error = console.error;
    console.error = () => {};
    try {
        await converse(history, talk(agent));
    } finally {
        console.error = console_error;
    }
    assert.equal(history.memory, 'what I knew');
    assert.equal(history.facts.facts.length, 1);
    assert.equal(history.getHistory().length, 6);
    assert.equal(history.archive.turns.length, 0);
});

test('facts over the limit after storing are cut back', async () => {
    const { history, agent } = historyAnswering([JSON.stringify({
        facts: Array.from({ length: 10 }, (_, i) => ({ op: 'add', category: 'event', subject: 'e' + i, text: 'x'.repeat(40) })),
        summary: 's',
    })], { max_fact_chars: 200 });
    await converse(history, talk(agent));
    assert.ok(history.facts.chars <= 200);
    assert.ok(history.facts.facts.length > 0);
});

test('turns are archived in a new file when the history file can no longer be read', async () => {
    const { history, agent } = historyAnswering(['{"facts": [], "summary": "s"}']);
    await converse(history, talk(agent));
    const broken = history.full_history_fp;
    writeFileSync(broken, '[{"role": "user", "cont');
    await converse(history, talk(agent));
    assert.notEqual(history.full_history_fp, broken);
    assert.equal(readFileSync(broken, 'utf8'), '[{"role": "user", "cont', 'the broken file is left as it was');
    const written = JSON.parse(readFileSync(history.full_history_fp, 'utf8'));
    assert.ok(written.some(turn => turn.content.includes('10, 64, -20')));
    assert.equal(history.unarchived.length, 0);
});

test('turns that can not be written to the archive are kept, saved and written later', async () => {
    const { history, agent } = historyAnswering(['{"facts": [], "summary": "s"}']);
    const histories = history.histories_dir;
    writeFileSync(`${dir}/not-a-folder`, '');
    history.histories_dir = `${dir}/not-a-folder`; // nothing can be written under a file
    const console_error = console.error;
    console.error = () => {};
    try {
        await converse(history, talk(agent));
    } finally {
        console.error = console_error;
    }
    assert.ok(history.unarchived.length >= 4, 'they are kept');
    assert.equal(history.memory, 's', 'the memory has them all the same');
    const kept = history.unarchived.length;
    assert.equal(JSON.parse(readFileSync(history.memory_fp, 'utf8')).unarchived.length, kept, 'and saved with the conversation');

    const again = new History(agent);
    again.load();
    assert.equal(again.unarchived.length, kept, 'a restart takes them up');

    history.histories_dir = histories;
    history.full_history_fp = undefined;
    await converse(history, talk(agent));
    assert.equal(history.unarchived.length, 0);
    const written = JSON.parse(readFileSync(history.full_history_fp, 'utf8'));
    assert.ok(written.length > kept, 'the kept turns were written with the new ones');
    assert.match(history.recall([{ role: 'user', content: 'the oak house' }]), /oak house/);
});

test('clearing the conversation keeps the facts and the archive', async () => {
    const { history, agent } = historyAnswering(['{"facts": [{"op": "add", "category": "player", "subject": "steve", "text": "Friendly"}], "summary": "s"}']);
    await converse(history, talk(agent));
    history.clear();
    assert.equal(history.memory, '');
    assert.equal(history.getHistory().length, 0);
    assert.equal(history.facts.facts.length, 1);
    assert.ok(history.archive.turns.length > 0);
});

test('a new history takes up the facts and the archive left on disk', async () => {
    const { history, agent } = historyAnswering(['{"facts": [{"op": "add", "category": "player", "subject": "steve", "text": "Friendly"}], "summary": "s"}']);
    await converse(history, talk(agent));
    const again = new History(agent);
    assert.equal(again.facts.facts.length, 1);
    assert.match(again.recall([{ role: 'user', content: 'the oak house' }]), /oak house/);
});

// ---- commands

test('remember and recall are commands the model is told about', () => {
    const docs = getCommandDocs({ blocked_actions: [] });
    assert.match(docs, /\nrecall: /);
    assert.match(docs, /\nremember: /);
});

test('remember keeps a fact at once, and says why when it can not', async () => {
    const { history, agent } = historyAnswering(['']);
    agent.history = history;
    const remember = getCommand('!remember');
    assert.match(await remember.perform(agent, 'place', 'home', 'Cobblestone house at -40, 61, -63'), /Remembered under place: home/);
    assert.equal(history.facts.facts[0].text, 'Cobblestone house at -40, 61, -63');
    assert.equal(JSON.parse(readFileSync(history.facts.file_path, 'utf8')).facts.length, 1);
    assert.match(await remember.perform(agent, 'house', 'home', 'x'), /Not remembered.*not a category/);
    assert.equal(history.facts.facts.length, 1);
});

test('recall searches the archive, and says so when nothing matches', async () => {
    const { history, agent } = historyAnswering(['{"facts": [], "summary": "s"}']);
    agent.history = history;
    await converse(history, talk(agent));
    const recall = getCommand('!recall');
    assert.match(await recall.perform(agent, 'oak house'), /10, 64, -20/);
    assert.match(await recall.perform(agent, 'zeppelin'), /Nothing in your older conversations matches "zeppelin"/);
});

// ---- the model that stores memories

function prompterWith(profile) {
    setSettings({ base_profile: 'assistant', max_messages: 6 });
    const agent = { name: `${name}/p${files++}`, self_prompter: { isStopped: () => true } };
    mkdirSync(`./bots/${agent.name}`, { recursive: true });
    const prompter = new Prompter(agent, { name: agent.name, ...profile });
    agent.prompter = prompter;
    agent.history = new History(agent);
    return { prompter, agent };
}

const answering = (text) => ({ api: 'mock', params: { rules: [] }, text });

test('memories are stored by the memory model when the profile names one', async () => {
    const { prompter } = prompterWith({ model: { api: 'mock' }, memory_model: { api: 'mock' } });
    assert.notEqual(prompter.memory_model, prompter.chat_model);
    const asked = [];
    prompter.chat_model.sendRequest = () => { asked.push('chat'); return Promise.resolve('from chat'); };
    prompter.memory_model.sendRequest = () => { asked.push('memory'); return Promise.resolve('from memory'); };
    assert.equal(await prompter.promptMemSaving([{ role: 'user', content: 'steve: hi' }]), 'from memory');
    assert.deepEqual(asked, ['memory']);
});

test('the turns of a goal a player set go to the goal model, small talk and self-set goals do not', async () => {
    const { prompter, agent } = prompterWith({ model: { api: 'mock' }, goal_model: { api: 'mock' }, conversing: 'Rules' });
    const asked = [];
    prompter.chat_model.sendRequest = () => { asked.push('chat'); return Promise.resolve('hi'); };
    prompter.goal_model.sendRequest = () => { asked.push('goal'); return Promise.resolve('on it'); };
    const turn = [{ role: 'user', content: 'steve: hi' }];
    await prompter.promptConvo(turn);
    agent.self_prompter = { isStopped: () => false, isActive: () => true, budget: null };
    await prompter.promptConvo(turn);
    agent.self_prompter.budget = { max_minutes: 5, max_prompts: 10 };
    await prompter.promptConvo(turn);
    assert.deepEqual(asked, ['chat', 'goal', 'chat']);
    assert.equal(prompterWith({ model: { api: 'mock' } }).prompter.goal_model.constructor.name, prompter.chat_model.constructor.name);
});

test('and by the chat model when it does not', async () => {
    const { prompter } = prompterWith({ model: { api: 'mock' } });
    assert.equal(prompter.memory_model, prompter.chat_model);
    let system = null;
    prompter.chat_model.sendRequest = (turns, prompt) => { system = prompt; return Promise.resolve('from chat'); };
    assert.equal(await prompter.promptMemSaving([{ role: 'user', content: 'steve: hi' }]), 'from chat');
    assert.match(system, /Your facts now:\n\(none yet/);
    assert.match(system, /The facts take 0 of 8000 characters/);
    assert.match(system, /User input: steve: hi/);
    assert.ok(!/\$[A-Z_]+/.test(system), 'every placeholder was filled in');
});

test('code docs stay in the cached part of the prompt only when they are the same for every request', async () => {
    const { prompter } = prompterWith({ model: { api: 'mock' } });
    await prompter.skill_libary.initSkillLibrary();
    const count = settings.relevant_docs_count;
    try {
        settings.relevant_docs_count = -1;
        const all = await prompter.replaceStrings('Rules\n$CODE_DOCS\n$CACHE_BREAK\nState', []);
        assert.ok(all.includes(CACHE_BREAK));
        assert.match(all.split(CACHE_BREAK)[0], /skills\.placeBlock/);
        settings.relevant_docs_count = 5;
        const picked = await prompter.replaceStrings('Rules\n$CODE_DOCS\n$CACHE_BREAK\nState', []);
        assert.ok(!picked.includes(CACHE_BREAK));
    } finally {
        settings.relevant_docs_count = count;
    }
});

test('the conversation prompt carries the facts and what the archive has on the subject', async () => {
    const { prompter, agent } = prompterWith({ model: { api: 'mock' } });
    agent.history.facts.add({ category: 'player', subject: 'steve', text: 'Likes to build' });
    agent.history.archive.append([{ role: 'user', content: 'steve: the nether portal is at 100, 70, 200', time: 1798388000000 }]);
    const filled = await prompter.replaceStrings('F:$FACTS\nR:$RECALLED|', [{ role: 'user', content: 'steve: where was the nether portal?' }]);
    assert.match(filled, /F:\[player\]\n- steve: Likes to build/);
    assert.match(filled, /R:Passages from your older conversations[^\n]*\n\[\d{4}-[^\n]*\]\nsteve: the nether portal is at 100, 70, 200\n\|/);
    const nothing = await prompter.replaceStrings('R:$RECALLED|', [{ role: 'user', content: 'steve: hello' }]);
    assert.equal(nothing, 'R:|');
});

test('the situation is put in the prompt only when it is turned on', async () => {
    const { prompter, agent } = prompterWith({ model: { api: 'mock' } });
    agent.situation = { render: () => 'You: at block (0, 64, 0), holding $& nothing.' };
    try {
        settings.situation = { enabled: true };
        assert.equal(await prompter.replaceStrings('Now:\n$SITUATION\nEnd', []), 'Now:\nYou: at block (0, 64, 0), holding $& nothing.\nEnd');
        settings.situation = { enabled: false };
        assert.equal(await prompter.replaceStrings('Now:\n$SITUATION\nEnd', []), 'Now:\n\nEnd');
    } finally {
        delete settings.situation;
    }
});

test('the places a bot wrote down are shown to the others, and follow its changes', async () => {
    const { SharedPlaces } = await import('../../src/agent/memory/shared.js');
    const os = await import('os');
    const fs = await import('fs');
    const dir = `${fs.mkdtempSync(os.tmpdir() + '/mindcraft-shared-')}/shared/places`;
    const shared = new SharedPlaces(dir);
    assert.equal(shared.render('bo'), '');
    const facts = [
        { category: 'place', subject: 'base', text: 'chests at (1, 64, 2)', updated: 2 },
        { category: 'place', subject: 'wheat field', text: 'x 0 to 9', updated: 1 },
        { category: 'player', subject: 'steve', text: 'likes cake', updated: 3 },
    ];
    shared.publish('ann', facts);
    assert.equal(shared.render('ann'), '', 'a bot is not shown its own');
    assert.equal(shared.render('bo'), '[places the other bots wrote down]\n- base: chests at (1, 64, 2) (from ann)\n- wheat field: x 0 to 9 (from ann)');
    assert.ok(!shared.render('bo').includes('cake'), 'only places are shared');
    assert.ok(!shared.render('bo', ['base']).includes('chests'), 'what the bot has a fact about itself is not repeated');
    // a second bot adds its own, and a fact the first one dropped is gone
    shared.publish('bo', [{ category: 'place', subject: 'mine', text: 'iron at (5, 20, 5)', updated: 9 }]);
    shared.publish('ann', facts.slice(0, 1));
    assert.equal(shared.render('cy'), '[places the other bots wrote down]\n- mine: iron at (5, 20, 5) (from bo)\n- base: chests at (1, 64, 2) (from ann)');
    // each bot writes a file of its own: one bot's write can not take another's away
    assert.deepEqual(fs.readdirSync(dir).sort(), ['ann.json', 'bo.json']);
    // a file that can not be read costs only that bot's places
    fs.writeFileSync(`${dir}/bo.json`, '{ broken');
    const warn = console.warn;
    console.warn = () => {};
    try {
        assert.equal(shared.render('cy'), '[places the other bots wrote down]\n- base: chests at (1, 64, 2) (from ann)');
    } finally {
        console.warn = warn;
    }
});
