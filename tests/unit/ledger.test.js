// What the bot broke and placed, as noted from its own digging and placing, and what a step and the end of a goal
// make of it. No server: a stand-in bot whose dig and place do nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import process from 'process';
import path from 'path';
import { Vec3 } from 'vec3';
import { Ledger } from '../../src/agent/ledger.js';
import { IntentStore } from '../../src/agent/intent.js';

process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-ledger-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

function makeBot() {
    const items = [];
    return {
        heldItem: { name: 'cobblestone' },
        items,
        inventory: { items: () => items },
        dig: (block) => block.name === 'bedrock' ? Promise.reject(new Error('can not be broken')) : Promise.resolve(),
        placeBlock: () => Promise.resolve(),
        _placeBlockWithOptions: () => Promise.resolve(),
    };
}
const block = (name, x, y, z) => ({ name, position: new Vec3(x, y, z) });

test('breaking and placing are noted, whoever asked for them', async () => {
    const bot = makeBot();
    const ledger = new Ledger();
    ledger.attach(bot);
    ledger.attach(bot); // attaching twice does not count twice
    const mark = ledger.mark();
    assert.equal(ledger.since(mark), '');
    await bot.dig(block('stone', 1, 60, 2));
    await bot.placeBlock(block('dirt', 3, 60, 2), new Vec3(0, 1, 0));
    await bot._placeBlockWithOptions(block('dirt', 3, 61, 2), new Vec3(0, 1, 0), {});
    await assert.rejects(bot.dig(block('bedrock', 0, 0, 0)));
    assert.equal(ledger.since(mark), 'broke 1 stone at (1, 60, 2); placed 2 cobblestone at (3, 61, 2) and (3, 62, 2)');
    assert.equal(ledger.since(ledger.mark()), '');
});

test('many blocks are told as counts and the box they lie in', async () => {
    const bot = makeBot();
    const ledger = new Ledger();
    ledger.attach(bot);
    for (let i = 0; i < 12; i++) await bot.dig(block(i < 9 ? 'stone' : 'dirt', i, 60 - i, 5));
    assert.equal(ledger.since(0), 'broke 9 stone, 3 dirt between (0, 49, 5) and (11, 60, 5)');
});

test('a mark stays true when old entries are let go', () => {
    const ledger = new Ledger();
    for (let i = 0; i < 3990; i++) ledger.note('broke', 'stone', { x: i, y: 0, z: 0 });
    const mark = ledger.mark();
    for (let i = 0; i < 20; i++) ledger.note('placed', 'dirt', { x: 0, y: 1, z: 0 });
    assert.equal(ledger.dropped, 10);
    assert.equal(ledger.since(mark), 'placed 20 dirt at (0, 1, 0)');
});

function makeStore() {
    const bot = makeBot();
    const ledger = new Ledger();
    ledger.attach(bot);
    const intent = new IntentStore({ name: `ledger_bot${Math.random()}`, bot, ledger });
    intent.verify = true;
    return { bot, intent };
}

test('a step marked done is told what was done during it', async () => {
    const { bot, intent } = makeStore();
    intent.begin({ goal: 'stairs', steps: 'dig down; light it' });
    await bot.dig(block('stone', 1, 60, 2));
    bot.items.push({ name: 'cobblestone', count: 1 });
    const first = intent.stepDone();
    assert.match(first, /Step 1 is done\. As recorded, during it you broke 1 stone at \(1, 60, 2\); your items changed by \+1 cobblestone\..*Now step 2: light it/);
    assert.match(intent.stepDone(), /during it you broke and placed nothing and your items did not change/);
});

test('a goal with a condition is not ended without a look, and only sent back once', () => {
    const { intent } = makeStore();
    intent.begin({ goal: 'stairs', done_when: 'a way on foot to y 30', steps: 'dig' });
    intent.stepDone();
    assert.match(intent.refuseEnd(), /Not ended yet.*a way on foot to y 30.*checkPath/);
    assert.equal(intent.refuseEnd(), null);

    intent.begin({ goal: 'stairs', done_when: 'a way on foot to y 30', steps: 'dig' });
    intent.stepDone();
    intent.noteLook();
    assert.equal(intent.refuseEnd(), null);

    intent.begin({ goal: 'look around' });
    assert.equal(intent.refuseEnd(), null);
});
