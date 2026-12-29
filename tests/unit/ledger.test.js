// What the bot broke and placed, as noted from its own digging and placing, and what a step and the end of a goal
// make of it. No server: a stand-in bot whose dig and place do nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import process from 'process';
import path from 'path';
import { Vec3 } from 'vec3';
import { Ledger, missingTool, toolNote } from '../../src/agent/ledger.js';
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

test('a block dug without its tool is noted as such, and a tool of another kind does not count', () => {
    const log = { material: 'mineable/axe' }, dirt = { material: 'mineable/shovel' }, leaves = { material: 'leaves;mineable/hoe' };
    assert.equal(missingTool(log, undefined), 'axe');
    assert.equal(missingTool(log, 'dirt'), 'axe');
    assert.equal(missingTool(log, 'stone_pickaxe'), 'axe');
    assert.equal(missingTool(log, 'wooden_axe'), null);
    assert.equal(missingTool({ material: 'mineable/pickaxe' }, 'iron_pickaxe'), null);
    assert.equal(missingTool(dirt, 'stone_axe'), 'shovel');
    assert.equal(missingTool(leaves, undefined), null);
    assert.equal(missingTool({ material: 'default' }, undefined), null);
});

test('digging by hand is reported with what the bot could craft, and a few blocks are not worth a word', async () => {
    const bot = makeBot();
    bot.heldItem = { name: 'dirt' };
    const ledger = new Ledger();
    ledger.attach(bot);
    const mark = ledger.mark();
    for (let x = 0; x < 6; x++) await bot.dig({ ...block('oak_log', x, 64, 0), material: 'mineable/axe' });
    for (let x = 0; x < 3; x++) await bot.dig({ ...block('dirt', x, 63, 0), material: 'mineable/shovel' });
    const bare = ledger.bareSince(mark);
    assert.equal(bare.get('axe').get('oak_log'), 6);

    const none = toolNote(bare, {});
    assert.match(none, /6 oak_log without an axe/);
    assert.doesNotMatch(none, /dirt/, 'three blocks are not worth saying');
    assert.doesNotMatch(none, /enough to craft/);

    assert.match(toolNote(bare, { cobblestone: 3, stick: 2 }), /enough to craft a stone_axe \(digs these 4 times as fast\)/);
    assert.match(toolNote(bare, { cobblestone: 3, oak_log: 1 }), /stone_axe/, 'a log gives the sticks');
    assert.doesNotMatch(toolNote(bare, { cobblestone: 3 }), /enough to craft/, 'no sticks, nothing to make them of');
    assert.match(toolNote(bare, { oak_planks: 5 }), /a wooden_axe \(digs these 2 times as fast\)/);
    assert.match(toolNote(bare, { iron_ingot: 3, cobblestone: 9, stick: 4 }), /iron_axe/);

    // with the tool in hand nothing is said
    bot.heldItem = { name: 'stone_axe' };
    const later = ledger.mark();
    for (let x = 0; x < 6; x++) await bot.dig({ ...block('oak_log', x, 65, 0), material: 'mineable/axe' });
    assert.equal(toolNote(ledger.bareSince(later), {}), '');
});
