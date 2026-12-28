import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import prismarineWorld from 'prismarine-world';
import prismarineChunk from 'prismarine-chunk';
import prismarineRegistry from 'prismarine-registry';
import { Situation } from '../../src/agent/situation.js';
import { setSettings } from '../../src/agent/settings.js';

beforeEach(() => setSettings({ situation: { enabled: true, sight_only: true, max_chars: 1600 } }));

const WALKED_THROUGH = new Set(['air', 'water', 'lava']);
const key = (x, y, z) => `${x},${y},${z}`;

// a flat stone floor under y=64 with whatever `blocks` puts over it, and the bot in the middle of block (0, 64, 0)
function fakeBot(blocks = {}) {
    const nameAt = (x, y, z) => blocks[key(x, y, z)] ?? (y < 64 ? 'stone' : 'air');
    const bot = new EventEmitter();
    Object.assign(bot, {
        username: 'bot',
        entity: { id: 1, position: new Vec3(0.5, 64, 0.5), height: 1.8 },
        health: 20,
        food: 18,
        entities: {},
        players: {},
        blockAt: (pos) => {
            const at = pos.floored();
            const name = nameAt(at.x, at.y, at.z);
            return { name, boundingBox: WALKED_THROUGH.has(name) ? 'empty' : 'block', transparent: name === 'glass', position: at };
        },
        findBlocks: ({ matching, maxDistance, count }) => {
            if (typeof matching !== 'function') return [];
            const from = bot.entity.position.floored();
            const found = [];
            const r = Math.ceil(maxDistance);
            for (let x = -r; x <= r; x++) for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) {
                const at = from.offset(x, y, z);
                if (at.distanceTo(from) <= maxDistance && matching(bot.blockAt(at))) found.push(at);
            }
            return found.sort((a, b) => a.distanceTo(from) - b.distanceTo(from)).slice(0, count);
        },
        blockAtEntityCursor: () => ({ name: 'stone', position: new Vec3(3, 63, -2) }),
    });
    return bot;
}

// a wall across x = `x`, wide and high enough that nothing behind it can be seen
function wall(x, name = 'cobblestone') {
    const blocks = {};
    for (let y = 64; y < 72; y++)
        for (let z = -12; z <= 12; z++) blocks[key(x, y, z)] = name;
    return blocks;
}

function situationOf(bot, clock = { time: 1_000_000 }) {
    const situation = new Situation({}, () => clock.time);
    situation.attach(bot);
    return situation;
}

const addPlayer = (bot, name, x, z, extra = {}) => {
    const entity = { type: 'player', username: name, position: new Vec3(x, 64, z), height: 1.8, yaw: 0, pitch: 0, ...extra };
    bot.players[name] = { username: name, entity };
    bot.entities[name] = entity;
};
const addMob = (bot, id, name, type, x, z) => {
    bot.entities[id] = { id, name, type, position: new Vec3(x, 64, z), height: 1.8 };
};

test('tells what the bot stands on, and what is over its head', () => {
    const open = situationOf(fakeBot({ [key(0, 63, 0)]: 'grass_block' })).render();
    assert.match(open, /You: at block \(0, 64, 0\), health 20\/20, food 18\/20, holding nothing\./);
    assert.match(open, /Standing on grass_block, open sky above, not inside a build\./);
    const covered = situationOf(fakeBot({ [key(0, 68, 0)]: 'oak_leaves' })).render();
    assert.match(covered, /covered by oak_leaves 3 blocks over your head/);
});

test('tells the open ways from the walls, with their distance', () => {
    const bot = fakeBot({ [key(0, 64, -3)]: 'dirt', [key(0, 65, -3)]: 'dirt', [key(1, 64, 0)]: 'oak_log' });
    const text = situationOf(bot).render();
    assert.match(text, /North: open for 2, then dirt\./);
    assert.match(text, /South: open for 8 or more\./);
    assert.match(text, /East: at feet oak_log right next to you, at head open for 8 or more; a step up is possible\./);
});

test('warns of a drop and of water in the step ahead', () => {
    const bot = fakeBot({
        [key(0, 63, 1)]: 'air', [key(0, 62, 1)]: 'air', [key(0, 61, 1)]: 'air',
        [key(-1, 63, 0)]: 'water',
    });
    const text = situationOf(bot).render();
    assert.match(text, /South: open for 8 or more; a drop of 3 ahead\./);
    assert.match(text, /West: open for 8 or more; water just ahead\./);
    assert.match(text, /Nearest water: \(-1, 63, 0\)\./);
});

test('lists a chest in sight, and one behind a wall only when not limited to sight', () => {
    const chest = { [key(5, 64, 0)]: 'chest' };
    assert.match(situationOf(fakeBot(chest)).render(), /Blocks in sight: chest \(5, 64, 0\)\./);
    const hidden = fakeBot({ ...wall(3), ...chest });
    assert.doesNotMatch(situationOf(hidden).render(), /chest/);
    setSettings({ situation: { enabled: true, sight_only: false } });
    assert.match(situationOf(hidden).render(), /Blocks nearby: chest \(5, 64, 0\)\./);
});

test('sees through glass', () => {
    const behind_glass = fakeBot({ ...wall(3, 'glass'), [key(5, 64, 0)]: 'chest' });
    assert.match(situationOf(behind_glass).render(), /Blocks in sight: chest \(5, 64, 0\)\./);
});

test('says where each player stands, what they look at and what they hold', () => {
    const bot = fakeBot();
    addPlayer(bot, 'Steve', 3.5, -2.5, { heldItem: { name: 'torch' } });
    const text = situationOf(bot).render();
    assert.match(text, /Steve stands in block \(3, 64, -3\) and looks north, at stone \(3, 63, -2\)\. Steve is 4 blocks away to the northeast, holding torch\./);
});

test('names the hostile mobs in sight and counts the other creatures', () => {
    const bot = fakeBot(wall(-4));
    addMob(bot, 2, 'zombie', 'hostile', 6.5, 0.5);
    addMob(bot, 3, 'skeleton', 'hostile', -7.5, 0.5);
    addMob(bot, 4, 'cow', 'animal', 0.5, 4.5);
    addMob(bot, 5, 'cow', 'animal', 1.5, 4.5);
    const text = situationOf(bot).render();
    assert.match(text, /Hostile zombie: 6 blocks away to the east\./);
    assert.doesNotMatch(text, /skeleton/);
    assert.match(text, /Other creatures: 2 cow\./);
});

test('keeps what just happened for two minutes, with its age', () => {
    const bot = fakeBot();
    const clock = { time: 1_000_000 };
    const situation = situationOf(bot, clock);
    bot.emit('playerJoined', { username: 'Early' });
    bot.emit('spawn');
    clock.time += 5000;
    bot.emit('playerJoined', { username: 'Alex' });
    bot.emit('playerLeft', { username: 'Alex' });
    bot.emit('playerCollect', bot.entity, { name: 'item', getDroppedItem: () => ({ name: 'cobblestone', count: 3 }) });
    bot.emit('entityHurt', bot.entity);
    bot.health = 17;
    bot.emit('health');
    bot.emit('blockUpdate', { name: 'air' }, { name: 'dirt', position: new Vec3(1, 64, 1) });
    bot.emit('blockUpdate', { name: 'dirt' }, { name: 'dirt', position: new Vec3(1, 64, 1) });
    bot.emit('blockUpdate', { name: 'air' }, { name: 'sand', position: new Vec3(20, 64, 1) });
    situation.note('skill', 'you placed a torch');
    clock.time += 30_000;
    const text = situation.render();
    assert.doesNotMatch(text, /Early|sand/);
    assert.equal(text.slice(text.indexOf('Recently (')), [
        'Recently (block changes include your own):',
        '30s ago: Alex joined the game',
        '30s ago: Alex left the game',
        '30s ago: you picked up 3 cobblestone',
        '30s ago: you were hurt, health now 17/20',
        '30s ago: air -> dirt at (1, 64, 1)',
        '30s ago: you placed a torch',
    ].join('\n'));
    clock.time += 91_000;
    assert.doesNotMatch(situation.render(), /Recently/);
});

test('tells many block changes at once as a count', () => {
    const bot = fakeBot();
    const situation = situationOf(bot);
    for (let x = 0; x < 9; x++)
        bot.emit('blockUpdate', { name: 'stone' }, { name: 'air', position: new Vec3(x % 3, 63, Math.floor(x / 3)) });
    const text = situation.render();
    assert.match(text, /0s ago: 9 blocks changed around you/);
    assert.doesNotMatch(text, /stone -> air/);
});

test('gives up detail by whole lines to keep to the length limit, but never the bot or the players', () => {
    const bot = fakeBot({
        [key(3, 64, 1)]: 'chest', [key(3, 64, -1)]: 'furnace', [key(4, 64, 2)]: 'crafting_table',
        [key(5, 64, 3)]: 'iron_ore', [key(-1, 65, 0)]: 'oak_log',
    });
    addPlayer(bot, 'Steve', 0.5, 3.5);
    addMob(bot, 4, 'cow', 'animal', 0.5, -4.5);
    const situation = situationOf(bot);
    for (let i = 0; i < 25; i++) situation.note('test', `event number ${i}`);
    const full = situation.render(10_000);
    assert.equal(full.match(/event number/g).length, 20);
    assert.match(full, /iron_ore/);

    const without_animals = situation.render(full.length - 1);
    assert.doesNotMatch(without_animals, /cow/);
    assert.match(without_animals, /iron_ore/);
    const trimmed = situation.render(700);
    assert.ok(trimmed.length <= 700, `${trimmed.length}`);
    assert.doesNotMatch(trimmed, /iron_ore|event number 5\b/);
    assert.match(trimmed, /event number 24/);
    for (const line of trimmed.split('\n')) assert.ok(full.split('\n').includes(line) || line.startsWith('Blocks in sight') || line.startsWith('West'), line);

    const tiny = situation.render(10);
    assert.match(tiny, /^You: /);
    assert.match(tiny, /Steve stands in block/);
    assert.doesNotMatch(tiny, /Around you|Recently/);
});

test('says nothing before the bot is in the world', () => {
    assert.equal(new Situation({}).render(), '');
    const bot = fakeBot();
    bot.entity = undefined;
    const situation = situationOf(bot);
    bot.emit('blockUpdate', { name: 'air' }, { name: 'dirt', position: new Vec3(1, 64, 1) });
    assert.equal(situation.render(), '');
});

test('sees past nothing solid with the raycast of a real world', () => {
    const registry = prismarineRegistry('1.21.6');
    const Chunk = prismarineChunk(registry);
    const chunk = new Chunk({ minY: -64, worldHeight: 384 });
    const set = (x, y, z, name) => chunk.setBlockStateId(new Vec3(x, y, z), registry.blocksByName[name].defaultState);
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) set(x, 63, z, 'stone');
    set(12, 64, 2, 'chest');
    set(12, 64, 12, 'furnace');
    for (let y = 64; y < 70; y++) for (let x = 9; x < 16; x++) set(x, y, 8, 'cobblestone');
    const World = prismarineWorld(registry);
    const world = new World(() => chunk).sync;
    world.getColumn(0, 0) ?? world.setColumn(0, 0, chunk);

    const bot = fakeBot();
    bot.entity.position = new Vec3(12.5, 64, 6.5);
    bot.world = world;
    bot.blockAt = (pos) => world.getBlock(pos);
    bot.findBlocks = ({ matching }) => [new Vec3(12, 64, 2), new Vec3(12, 64, 12)]
        .filter(at => matching(bot.blockAt(at)));
    const text = situationOf(bot).render();
    assert.match(text, /chest \(12, 64, 2\)/);
    assert.doesNotMatch(text, /furnace/);
});
