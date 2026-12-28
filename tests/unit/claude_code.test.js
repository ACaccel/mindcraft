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

test('a prompt with a cache break is split: the first part is the system prompt, the rest leads the message', async () => {
    const model = recordingModel();
    await quietly(() => model.sendRequest([{ role: 'user', content: 'steve: hi' }], 'You are a bot.' + CACHE_BREAK + 'Health: 20'));
    const { content, system } = model.sent[0];
    assert.equal(system, 'You are a bot.');
    assert.equal(content.length, 1);
    assert.ok(content[0].text.startsWith('Health: 20\n\n'), 'the state comes first');
    assert.ok(content[0].text.indexOf('Health: 20') < content[0].text.indexOf('steve: hi'));
    assert.ok(!content[0].text.includes('cache-break'));
});

test('the system prompt stays the same when only the part after the break changes', async () => {
    const model = recordingModel();
    await quietly(async () => {
        await model.sendRequest([{ role: 'user', content: 'hi' }], 'Rules.' + CACHE_BREAK + 'Health: 20');
        await model.sendRequest([{ role: 'user', content: 'hi' }], 'Rules.' + CACHE_BREAK + 'Health: 3');
    });
    assert.equal(model.sent[0].system, model.sent[1].system);
    assert.notEqual(model.sent[0].content[0].text, model.sent[1].content[0].text);
});

test('a prompt without a cache break is sent whole as the system prompt', async () => {
    const model = recordingModel();
    await quietly(() => model.sendRequest([{ role: 'user', content: 'hi' }], 'You are a bot. Health: 20'));
    assert.equal(model.sent[0].system, 'You are a bot. Health: 20');
    assert.deepEqual(model.sent[0].content, [{ type: 'text', text: 'hi' }]);
});
