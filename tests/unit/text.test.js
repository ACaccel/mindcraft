import { test } from 'node:test';
import assert from 'node:assert/strict';
import { similarityScores, wordOverlapScore, warnNoEmbeddings } from '../../src/utils/text.js';
import { Examples } from '../../src/utils/examples.js';

const best = (query, documents) => {
    const scores = similarityScores(query, documents);
    return documents[scores.indexOf(Math.max(...scores))];
};

test('a Chinese query finds the Chinese text about the same thing', () => {
    const documents = ['幫我蓋一間小木屋', '幫我去挖一些鐵礦', '你今天心情好嗎'];
    assert.equal(best('可以挖鐵礦給我嗎', documents), documents[1]);
    assert.ok(wordOverlapScore('挖鐵礦', documents[1]) > wordOverlapScore('挖鐵礦', documents[0]));
});

test('an item id and coordinates in mixed text match as whole tokens', () => {
    const documents = ['幫我拿一些 cobblestone', '幫我拿一些 oak_log', '去 -46, 42, -61 那邊'];
    assert.equal(best('我需要 oak_log', documents), documents[1]);
    assert.equal(best('-46 42 -61 有什麼', documents), documents[2]);
    assert.equal(wordOverlapScore('oak_log', 'oak_planks'), 0);
});

test('English is still matched by words, whatever the case and punctuation', () => {
    const documents = ['Come here, please!', 'Collect some wood.', 'What do you see?'];
    assert.equal(best('can you collect wood', documents), documents[1]);
    assert.equal(wordOverlapScore('Follow me', 'follow me!'), 1);
});

test('empty text is like nothing', () => {
    assert.equal(wordOverlapScore('', ''), 0);
    assert.equal(wordOverlapScore('', 'hello'), 0);
    assert.deepEqual(similarityScores('', ['hello', '']), [0, 0]);
    assert.deepEqual(similarityScores('hello', []), []);
});

test('without an embedding model, the examples nearest a Chinese message are chosen', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const model = { embed: () => Promise.reject(new Error('Embeddings are not supported by this test.')) };
    const examples = new Examples(model, 1);
    const example = (said) => [{ role: 'user', content: `steve: ${said}` }, { role: 'assistant', content: 'ok' }];
    await examples.load([example('幫我蓋房子'), example('幫我砍樹'), example('跟我來')]);
    const [chosen] = await examples.getRelevant([{ role: 'user', content: 'alex: 去砍樹好嗎' }]);
    assert.equal(chosen[0].content, 'steve: 幫我砍樹');
});

test('a missing embedding model is reported once for each reason', (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    warnNoEmbeddings(new Error('no embeddings here'));
    warnNoEmbeddings(new Error('no embeddings here'));
    warnNoEmbeddings(new Error('connection refused'));
    assert.equal(warn.mock.callCount(), 2);
});

test('examples that leave nothing to choose from come in their own order every time', async () => {
    const examples = new Examples(null, 2);
    await examples.load([
        [{ role: 'user', content: 'steve: 幫我砍十個橡木' }, { role: 'assistant', content: '好。' }],
        [{ role: 'user', content: 'alex: 這個屋頂好看嗎' }, { role: 'assistant', content: '好看。' }],
    ]);
    const first = await examples.getRelevant([{ role: 'user', content: 'alex: 屋頂好看嗎' }]);
    const second = await examples.getRelevant([{ role: 'user', content: 'steve: 去砍橡木' }]);
    assert.deepEqual(first, second);
    assert.match(first[0][0].content, /橡木/);
});
