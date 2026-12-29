import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeCode } from '../../src/models/claude_code.js';
import { CACHE_BREAK } from '../../src/utils/text.js';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';

// a model that records what it would hand to the CLI instead of starting it
function recordingModel() {
    const model = new ClaudeCode('haiku');
    model.sent = [];
    model._run = (content, system) => {
        model.sent.push({ content, system });
        return Promise.resolve('ok');
    };
    return model;
}

const log = console.log;
const quietly = async (fn) => {
    console.log = () => {};
    try { return await fn(); } finally { console.log = log; }
};

test('a prompt with a cache break is split: the first part is the system prompt, the rest follows the conversation', async () => {
    const model = recordingModel();
    await quietly(() => model.sendRequest([{ role: 'user', content: 'steve: hi' }], 'You are a bot.' + CACHE_BREAK + 'Health: 20'));
    const { content, system } = model.sent[0];
    assert.equal(system, 'You are a bot.');
    const text = content.map(block => block.text).join('');
    assert.ok(text.indexOf('steve: hi') < text.indexOf('Health: 20'), 'the state comes after the conversation');
    assert.ok(!text.includes('cache-break'));
});

test('the conversation is laid out so that the next request can read it from the cache', async () => {
    const model = recordingModel();
    const turns = [
        { role: 'user', content: 'steve: dig here' },
        { role: 'assistant', content: 'On it.' },
        { role: 'user', content: 'steve: thanks' },
    ];
    await quietly(async () => {
        await model.sendRequest(turns, 'Rules.' + CACHE_BREAK + 'Health: 20');
        await model.sendRequest([...turns, { role: 'assistant', content: 'Sure.' }, { role: 'user', content: 'steve: more' }], 'Rules.' + CACHE_BREAK + 'Health: 3');
    });
    const [first, second] = model.sent.map(sent => sent.content);
    // one mark, on the last block of the conversation, with the CLI's own lifetime
    const marked = first.filter(block => block.cache_control);
    assert.equal(marked.length, 1);
    assert.deepEqual(marked[0].cache_control, { type: 'ephemeral', ttl: '1h' });
    const mark_at = first.indexOf(marked[0]);
    assert.match(first[mark_at].text, /steve: thanks/);
    assert.equal(mark_at, first.length - 2, 'only the state follows the mark');
    assert.match(first.at(-1).text, /Health: 20/);
    // every block up to the mark is the same in the next request, apart from the mark itself
    const strip = ({ cache_control, ...block }) => block;
    assert.deepEqual(second.slice(0, mark_at + 1).map(strip), first.slice(0, mark_at + 1).map(strip));
    assert.ok(second.length > first.length);
});

test('images keep their place in a turn, and the old layout can be asked for', async () => {
    const model = recordingModel();
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } };
    await quietly(() => model.sendRequest([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yes' },
        { role: 'user', content: [{ type: 'text', text: 'look' }, image] }], 'Rules.' + CACHE_BREAK + 'Health: 20'));
    const content = model.sent[0].content;
    const at = content.findIndex(block => block.type === 'image');
    assert.match(content[at - 1].text, /look$/);
    assert.match(content[at + 1].text, /<\/turn>/);

    const plain = new ClaudeCode('haiku', null, { cache_conversation: false });
    plain.sent = [];
    plain._run = (content, system) => { plain.sent.push({ content, system }); return Promise.resolve('ok'); };
    await quietly(() => plain.sendRequest([{ role: 'user', content: 'steve: hi' }, { role: 'assistant', content: 'yo' }], 'Rules.' + CACHE_BREAK + 'Health: 20'));
    assert.equal(plain.sent[0].content.length, 1);
    assert.ok(plain.sent[0].content[0].text.startsWith('Health: 20\n\n'));
    assert.equal(plain.sent[0].content[0].cache_control, undefined);
});

test('the system prompt stays the same when only the part after the break changes', async () => {
    const model = recordingModel();
    await quietly(async () => {
        await model.sendRequest([{ role: 'user', content: 'hi' }], 'Rules.' + CACHE_BREAK + 'Health: 20');
        await model.sendRequest([{ role: 'user', content: 'hi' }], 'Rules.' + CACHE_BREAK + 'Health: 3');
    });
    assert.equal(model.sent[0].system, model.sent[1].system);
    assert.notEqual(model.sent[0].content.at(-1).text, model.sent[1].content.at(-1).text);
});

test('a prompt without a cache break is sent whole as the system prompt', async () => {
    const model = recordingModel();
    await quietly(() => model.sendRequest([{ role: 'user', content: 'hi' }], 'You are a bot. Health: 20'));
    assert.equal(model.sent[0].system, 'You are a bot. Health: 20');
    assert.deepEqual(model.sent[0].content, [{ type: 'text', text: 'hi' }]);
});

test('with two cache breaks, what the bot knows leads the message and the conversation behind it stays the same', async () => {
    const model = recordingModel();
    const turns = [{ role: 'user', content: 'steve: hi' }, { role: 'assistant', content: 'yo' }];
    const prompt = (state) => 'Rules.' + CACHE_BREAK + 'Facts: the base is north' + CACHE_BREAK + state;
    await quietly(async () => {
        await model.sendRequest(turns, prompt('Health: 20'));
        await model.sendRequest([...turns, { role: 'user', content: 'steve: more' }], prompt('Health: 3'));
    });
    const [first, second] = model.sent.map(sent => sent.content);
    assert.equal(model.sent[0].system, 'Rules.');
    assert.match(first[0].text, /^Facts: the base is north/);
    assert.ok(!first.at(-1).text.includes('Facts:'), 'what is known is not repeated behind the conversation');
    assert.match(first.at(-1).text, /Health: 20/);
    const mark_at = first.findIndex(block => block.cache_control);
    const strip = ({ cache_control, ...block }) => block;
    assert.deepEqual(second.slice(0, mark_at + 1).map(strip), first.slice(0, mark_at + 1).map(strip));
});

test('a five-minute cache marks the conversation with that lifetime', async () => {
    const model = new ClaudeCode('sonnet', null, { cache_ttl: '5m' });
    model.sent = [];
    model._run = (content) => { model.sent.push(content); return Promise.resolve('ok'); };
    await quietly(() => model.sendRequest([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }], 'Rules.' + CACHE_BREAK + 'Health: 20'));
    assert.deepEqual(model.sent[0].filter(block => block.cache_control).map(block => block.cache_control), [{ type: 'ephemeral' }]);
});

// a stand-in for the CLI that answers with the cache settings of the environment it was started in
function fakeCli() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
    const file = path.join(dir, 'claude');
    writeFileSync(file, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'result', is_error: false,
    result: [process.env.DISABLE_PROMPT_CACHING ?? '-', process.env.FORCE_PROMPT_CACHING_5M ?? '-'].join(',') })));
`);
    chmodSync(file, 0o755);
    return { file, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the CLI is told how long to cache, or not to cache at all', async () => {
    const cli = fakeCli();
    try {
        const ask = (params) => quietly(() => new ClaudeCode('sonnet', null, { cli_path: cli.file, ...params })
            .sendRequest([{ role: 'user', content: 'hi' }], 'Rules.'));
        assert.equal(await ask({}), '-,-');
        assert.equal(await ask({ cache_ttl: '5m' }), '-,1');
        assert.equal(await ask({ cache: false }), '1,-');
        const off = new ClaudeCode('sonnet', null, { cli_path: cli.file, cache: false });
        let content;
        const run = off._run.bind(off);
        off._run = (sent, system) => { content = sent; return run(sent, system); };
        await quietly(() => off.sendRequest([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }], 'Rules.' + CACHE_BREAK + 'Health: 20'));
        assert.ok(content.every(block => !block.cache_control), 'no mark of its own when nothing is cached');
    } finally {
        cli.remove();
    }
});
