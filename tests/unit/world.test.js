import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { scanBlocks, describePlayerView } from '../../src/agent/library/world.js';

// a bot whose world is described by a function from coordinates to a block name, state, or null for unloaded
function fakeBot(blockAt) {
    return {
        blockAt: (pos) => {
            const block = blockAt(pos.x, pos.y, pos.z);
            if (block === null) return null;
            const [name, properties] = typeof block === 'string' ? [block, {}] : block;
            return { name, getProperties: () => properties };
        }
    };
}

test('counts blocks and draws each layer from above', () => {
    // a 3x3 stone floor with a log in the middle of the layer above it
    const bot = fakeBot((x, y, z) => y === 0 ? 'stone' : (y === 1 && x === 1 && z === 1 ? ['oak_log', { axis: 'y' }] : 'air'));
    const scan = scanBlocks(bot, 0, 0, 0, 2, 2, 2);
    assert.match(scan, /- stone: 9/);
    assert.match(scan, /- oak_log: 1/);
    assert.match(scan, /- air: 17/);
    assert.match(scan, /A=stone B=oak_log\[axis=y\]/);
    assert.match(scan, /y=0:\nAAA\nAAA\nAAA/);
    assert.match(scan, /y=1:\n\.\.\.\n\.B\.\n\.\.\./);
    assert.match(scan, /y=2: all air/);
});

test('rows run north to south and columns west to east, whichever corners are given', () => {
    const bot = fakeBot((x, y, z) => x === 10 && z === 20 ? 'gold_block' : 'air');
    const scan = scanBlocks(bot, 11, 5, 21, 10, 5, 20);
    assert.match(scan, /Blocks from \(10, 5, 20\) to \(11, 5, 21\)/);
    assert.match(scan, /y=5:\nA\.\n\.\./);
});

test('separates blocks that only differ by how they face', () => {
    const bot = fakeBot((x) => ['oak_stairs', { facing: x === 0 ? 'north' : 'south', half: 'bottom', waterlogged: false }]);
    const scan = scanBlocks(bot, 0, 0, 0, 1, 0, 0);
    assert.match(scan, /- oak_stairs: 2/);
    assert.match(scan, /oak_stairs\[facing=north,half=bottom\]/);
    assert.match(scan, /oak_stairs\[facing=south,half=bottom\]/);
    assert.match(scan, /y=0:\nAB/);
});

test('repeated layers are not drawn twice', () => {
    const bot = fakeBot(() => 'stone');
    const scan = scanBlocks(bot, 0, 0, 0, 1, 2, 1);
    assert.match(scan, /y=1: same as y=0/);
    assert.match(scan, /y=2: same as y=0/);
});

test('marks blocks that are too far away to read', () => {
    const bot = fakeBot((x) => x === 0 ? 'stone' : null);
    const scan = scanBlocks(bot, 0, 0, 0, 1, 0, 0);
    assert.match(scan, /unloaded \(too far away to read\): 1/);
    assert.match(scan, /y=0:\nA\?/);
});

test('large regions get counts but no map, and huge ones are refused', () => {
    const bot = fakeBot(() => 'stone');
    const large = scanBlocks(bot, 0, 0, 0, 31, 31, 31);
    assert.match(large, /- stone: 32768/);
    assert.match(large, /No map, the region is too large/);
    assert.match(scanBlocks(bot, 0, 0, 0, 99, 99, 99), /too large to scan/);
});

test('a scan says when its box cuts through a row of the same block', () => {
    // six stones in a row at x 0 to 5, on ground that goes on everywhere
    const bot = fakeBot((x, y, z) => y === 0 ? 'dirt' : (y === 1 && z === 0 && x >= 0 && x <= 5 ? 'stone' : 'air'));
    const short = scanBlocks(bot, 0, 1, -1, 4, 1, 1);
    assert.match(short, /- stone: 5/);
    assert.match(short, /The box cuts through: stone goes on to the east\. These counts are not the whole of it/);
    const whole = scanBlocks(bot, -1, 1, -1, 6, 1, 1);
    assert.match(whole, /- stone: 6, at x 0 to 5 at y=1 z=0/);
    assert.doesNotMatch(whole, /cuts through/);
});

test('a player is described by the block they stand in and what they look at', () => {
    const seen = { name: 'cobblestone_stairs', position: new Vec3(-44, 45, -80) };
    const bot = {
        players: { Steve: { entity: { position: new Vec3(-43.226, 47.5, -77.879), yaw: 0, pitch: -0.5 } }, Away: {} },
        blockAtEntityCursor: () => seen,
    };
    assert.equal(describePlayerView(bot, 'Steve'),
        'Steve stands in block (-44, 47, -78) and looks north and down, at cobblestone_stairs (-44, 45, -80).');
    bot.players.Steve.entity.yaw = Math.PI / 2;
    bot.players.Steve.entity.pitch = 0;
    bot.blockAtEntityCursor = () => null;
    assert.equal(describePlayerView(bot, 'Steve'), 'Steve stands in block (-44, 47, -78) and looks west, at no block within 16 blocks.');
    assert.equal(describePlayerView(bot, 'Away'), null, 'out of sight');
    assert.equal(describePlayerView(bot, 'Nobody'), null);
});
