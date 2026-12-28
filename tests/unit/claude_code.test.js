import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeCode } from '../../src/models/claude_code.js';
import { CACHE_BREAK } from '../../src/utils/text.js';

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
