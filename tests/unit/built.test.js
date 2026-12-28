import test from 'node:test';
import assert from 'node:assert/strict';
import { isBuiltName, isPassageName, cellsFrom, BuiltAreas, isProtected, guardPathfinder } from '../../src/agent/library/built.js';

const at = (x, y, z) => ({ x, y, z });
const fakeBot = (blocks) => ({
    entity: { position: at(0, 64, 0) },
    registry: { blocksArray: [{ id: 1, name: 'oak_planks' }, { id: 2, name: 'stone' }] },
    findBlocks: () => blocks,
});
// a floor of planks, 5 by 5, at y 64
const floor = [];
for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) floor.push(at(x, 64, z));

test('tells what players make from what lies in the wild', () => {
    for (const name of ['oak_planks', 'cobblestone', 'cobblestone_stairs', 'oak_door', 'glass_pane', 'stone_bricks', 'chest', 'farmland', 'white_wool'])
        assert.equal(isBuiltName(name), true, name);
    for (const name of ['stone', 'dirt', 'grass_block', 'andesite', 'oak_log', 'iron_ore', 'gravel', 'torch', 'wheat', 'water'])
        assert.equal(isBuiltName(name), false, name);
});

test('a build covers its own blocks, the ground under it and a margin round it', () => {
    const areas = new BuiltAreas(fakeBot(floor));
    assert.equal(areas.covers(at(2, 64, 2)), true);
    assert.equal(areas.covers(at(2, 60, 2)), true, 'the ground under the floor');
    assert.equal(areas.covers(at(-3, 64, 2)), true, 'the square next to it');
    assert.equal(areas.covers(at(2, 50, 2)), false, 'far under it');
    assert.equal(areas.covers(at(2, 80, 2)), false, 'far over it');
    assert.equal(areas.covers(at(30, 64, 2)), false, 'away from it');
});

test('builds far apart, on either side of zero and near the edge of the world, are kept apart', () => {
    const square = (x, z) => [at(x, 64, z), at(x + 1, 64, z), at(x, 64, z + 1), at(x + 1, 64, z + 1)];
    for (const [x, z] of [[-80, -80], [-29999900, 29999900], [4, 8388612]]) {
        const cells = cellsFrom([...square(0, 0), ...square(x, z)]);
        assert.equal(cells.size, 18, `two builds at (0, 0) and (${x}, ${z})`);
    }
    const areas = new BuiltAreas(fakeBot([...floor.map(p => at(p.x - 40, p.y, p.z - 40))]));
    assert.equal(areas.covers(at(-38, 64, -38)), true);
    assert.equal(areas.covers(at(2, 64, 2)), false);
});

test('a stray built block is not a build', () => {
    assert.equal(cellsFrom([at(0, 64, 0), at(1, 64, 0), at(40, 64, 40)]).size, 0);
});

test('only solid blocks are held back, and each one is counted', () => {
    const bot = fakeBot(floor);
    assert.equal(isProtected(bot, { boundingBox: 'block', position: at(1, 63, 1) }), true);
    assert.equal(isProtected(bot, { boundingBox: 'empty', position: at(1, 65, 1) }), false, 'a crop or a torch');
    assert.equal(isProtected(bot, { boundingBox: 'block', position: at(40, 63, 1) }), false);
    assert.equal(isProtected(bot, null), false);
    assert.equal(bot.built_areas.refused, 1);
});

test('looks again after the bot has moved on', () => {
    let blocks = [];
    const bot = fakeBot(null);
    bot.findBlocks = () => blocks;
    const areas = new BuiltAreas(bot);
    assert.equal(areas.covers(at(2, 64, 2)), false);
    blocks = floor;
    assert.equal(areas.covers(at(2, 64, 2)), false, 'the last look is still fresh');
    bot.entity.position = at(20, 64, 0);
    assert.equal(areas.covers(at(2, 64, 2)), true);
});

test('a path search does not break blocks of a build', () => {
    class Movements {
        constructor(bot) { this.bot = bot; }
        safeToBreak(block) { return block.type !== 0; }
    }
    guardPathfinder({ Movements });
    guardPathfinder({ Movements }); // a second call does not wrap it twice
    const movements = new Movements(fakeBot(floor));
    assert.equal(movements.safeToBreak({ type: 2, boundingBox: 'block', position: at(1, 63, 1) }), false);
    assert.equal(movements.safeToBreak({ type: 2, boundingBox: 'block', position: at(40, 63, 1) }), true);
    assert.equal(movements.safeToBreak({ type: 0, boundingBox: 'block', position: at(40, 63, 1) }), false, 'what the search itself refuses');
});

test('leave to break builds lasts ten minutes at most and can be ended', () => {
    const bot = fakeBot(floor);
    const block = { boundingBox: 'block', position: at(1, 63, 1) };
    assert.equal(isProtected(bot, block), true);
    const areas = bot.built_areas;
    areas.permit(1000);
    assert.equal(areas.permitted(1000 + 9 * 60 * 1000), true);
    assert.equal(areas.permitted(1000 + 10 * 60 * 1000), false);
    areas.permit();
    assert.equal(isProtected(bot, block), false);
    areas.endPermit();
    assert.equal(isProtected(bot, block), true);
});

test('allowBuildBreaking needs a player who is online, and its leave ends with the next action', async () => {
    const { getCommand } = await import('../../src/agent/commands/index.js');
    const command = (name) => getCommand(name).perform;
    const bot = fakeBot(floor);
    bot.username = 'bot';
    bot.players = { bot: {}, Steve: {} };
    const agent = { name: 'bot', bot, actions: { runAction: () => Promise.resolve({ success: true, message: 'done' }) } };
    const quiet = console.log;
    console.log = () => {};
    try {
        assert.match(await command('!allowBuildBreaking')(agent, 'Nobody'), /not a player who is online/);
        assert.equal(agent.last_action_ok, false);
        assert.match(await command('!allowBuildBreaking')(agent, 'bot'), /not a player who is online/, 'the bot can not give itself leave');
        assert.equal(bot.built_areas?.permitted() ?? false, false);
        assert.match(await command('!allowBuildBreaking')(agent, 'Steve'), /as Steve said/);
        assert.equal(bot.built_areas.permitted(), true);
        await command('!digDown')(agent, 1);
        assert.equal(bot.built_areas.permitted(), false);

        // with the ledger at hand, a walk that broke nothing does not use the leave up, the dig after it does
        const { Ledger } = await import('../../src/agent/ledger.js');
        agent.ledger = new Ledger();
        await command('!allowBuildBreaking')(agent, 'Steve');
        await command('!goToSurface')(agent);
        assert.equal(bot.built_areas.permitted(), true);
        agent.actions.runAction = () => { agent.ledger.note('broke', 'stone', { x: 1, y: 63, z: 1 }); return Promise.resolve({ success: true, message: 'done' }); };
        await command('!digDown')(agent, 1);
        assert.equal(bot.built_areas.permitted(), false);
    } finally {
        console.log = quiet;
    }
});

test('stairs and ladders do not make the rock round them a build, but are not broken to get past', () => {
    assert.equal(isPassageName('cobblestone_stairs'), true);
    assert.equal(isPassageName('ladder'), true);
    assert.equal(isPassageName('cobblestone'), false);
    const bot = fakeBot([]);
    bot.registry.blocksArray.push({ id: 3, name: 'cobblestone_stairs' }, { id: 4, name: 'ladder' });
    const areas = new BuiltAreas(bot);
    areas.refresh();
    assert.deepEqual(areas.ids, [1], 'only the planks are looked for');
    const step = { name: 'cobblestone_stairs', boundingBox: 'block', position: at(1, 30, 1) };
    assert.equal(isProtected(bot, step, true), true, 'a path does not dig through a step');
    assert.equal(isProtected(bot, step), false, 'the step itself can be taken up');
    assert.equal(isProtected(bot, { name: 'stone', boundingBox: 'block', position: at(1, 29, 1) }, true), false, 'the rock under it');
});

test('a block the bot put down for itself can be taken back inside a build', () => {
    const bot = fakeBot(floor);
    const table = { name: 'crafting_table', boundingBox: 'block', position: { x: 1, y: 65, z: 1, toString: () => '(1, 65, 1)' } };
    assert.equal(isProtected(bot, table), true);
    bot.built_areas.markOwn(table);
    assert.equal(isProtected(bot, table), false);
    assert.equal(isProtected(bot, table, true), true, 'a path still does not dig through it');
    // a player's block standing there later is not the bot's
    assert.equal(isProtected(bot, { ...table, name: 'oak_planks' }), true);
    assert.equal(isProtected(bot, table), true, 'and the note is gone');
    bot.built_areas.markOwn({ name: 'air', boundingBox: 'empty', position: table.position });
    assert.equal(bot.built_areas.own.size, 0, 'a failed placing notes nothing');
});
