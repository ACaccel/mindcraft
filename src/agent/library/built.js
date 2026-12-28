import settings from "../settings.js";

// Where players have built, found from the blocks themselves, so that nothing has to be marked out by hand.
// What moves the bot or fills a box may not break solid blocks there: a path search would rather go through a
// wall than round to the door, and a shaft dug toward a place far below starts wherever the bot stands, which is
// usually indoors. Breaking that is asked for by position (fillBlocks with air, breakBlockAt) is not held back.

// block kinds that are made or placed by players and seldom lie about in the wild
const BUILT_PATTERNS = [
    /_planks$/, /_stairs$/, /_slab$/, /_door$/, /_trapdoor$/, /_fence$/, /_fence_gate$/, /_wall$/,
    /bricks?$/, /glass/, /_wool$/, /_carpet$/, /_bed$/, /_sign$/, /_concrete$/, /_glazed_terracotta$/,
    /_banner$/, /shulker_box$/, /^polished_/, /^smooth_/, /^chiseled_/, /^cut_/, /^stripped_/, /^waxed_/,
];
const BUILT_NAMES = new Set([
    'cobblestone', 'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'chest', 'trapped_chest', 'barrel',
    'ladder', 'bookshelf', 'anvil', 'lantern', 'soul_lantern', 'farmland', 'composter', 'loom', 'lectern',
    'cartography_table', 'fletching_table', 'smithing_table', 'grindstone', 'stonecutter', 'enchanting_table',
    'brewing_stand', 'cauldron', 'jukebox', 'note_block', 'hopper', 'dropper', 'dispenser', 'piston',
    'sticky_piston', 'observer', 'redstone_lamp', 'beacon', 'iron_bars', 'scaffolding', 'hay_block',
]);

export function isBuiltName(name) {
    return BUILT_NAMES.has(name) || BUILT_PATTERNS.some(pattern => pattern.test(name));
}

// what only makes a way through: stairs and ladders run down mines as well as through houses. They do not make
// the rock round them a build, or a bot could not go on digging the passage it is in, but no path breaks them
const PASSAGE_PATTERNS = [/_stairs$/, /^ladder$/];

export function isPassageName(name) {
    return PASSAGE_PATTERNS.some(pattern => pattern.test(name));
}

const CELL = 4; // columns are grouped in squares of this many blocks
const MIN_BLOCKS = 4; // fewer built blocks in a square are a stray block, not a build
const BELOW = 5; // how far under the lowest built block the ground is left alone
const ABOVE = 3;
const SCAN_RANGE = 40;
const SCAN_COUNT = 4000;
const STALE_MS = 5000;
const STALE_BLOCKS = 12;
const PERMIT_MS = 10 * 60 * 1000;

// one number for a square: 24 bits a coordinate, which is more squares than the world is wide
const cellKey = (cx, cz) => (cx + 0x800000) * 0x1000000 + (cz + 0x800000);

export class BuiltAreas {
    constructor(bot) {
        this.bot = bot;
        this.ids = null;
        this.cells = new Map(); // square -> [lowest y, highest y] that is left alone there
        this.scanned_at = 0;
        this.scanned_from = null;
        this.refused = 0; // how often breaking a block was held back, for the skills to say so
        this.permit_until = 0; // until when builds may be broken: a player said so, for one action
        this.own = new Map(); // where the bot itself placed a block since it started, and which kind of block
        this.asked = null; // the one block being collected right now, which was judged when it was picked
    }

    /** Notes a block the bot has just placed. Nothing is noted when the placing left the cell empty. */
    markOwn(block) {
        if (!block?.position || block.boundingBox !== 'block') return;
        this.own.set(String(block.position), block.name);
    }

    /** Whether the bot placed this block. A block of another kind standing there now is somebody else's. */
    isOwn(block) {
        const key = String(block.position);
        const name = this.own.get(key);
        if (name === undefined) return false;
        if (name === block.name) return true;
        this.own.delete(key);
        return false;
    }

    /** Looks again when the last look is old or was made from somewhere else. */
    refresh(force = false) {
        const bot = this.bot;
        const pos = bot.entity?.position;
        if (!pos || !bot.findBlocks) return;
        const now = Date.now();
        if (!force && this.scanned_from && now - this.scanned_at < STALE_MS
            && Math.abs(pos.x - this.scanned_from.x) + Math.abs(pos.z - this.scanned_from.z) < STALE_BLOCKS) return;
        this.scanned_at = now;
        this.scanned_from = { x: pos.x, z: pos.z };
        if (!this.ids)
            this.ids = (bot.registry?.blocksArray ?? []).filter(block => isBuiltName(block.name) && !isPassageName(block.name)).map(block => block.id);
        let found = [];
        try {
            found = bot.findBlocks({ matching: this.ids, maxDistance: SCAN_RANGE, count: SCAN_COUNT });
        } catch (err) {
            console.warn('Could not look for built blocks:', err.message);
        }
        this.cells = cellsFrom(found);
    }

    /** Lets builds be broken until the action that follows has ended, or for ten minutes if none does. */
    permit(now = Date.now()) {
        this.permit_until = now + PERMIT_MS;
    }

    endPermit() {
        this.permit_until = 0;
    }

    permitted(now = Date.now()) {
        return now < this.permit_until;
    }

    /** Whether the solid block at this position is part of a build or of the ground a build stands on. */
    covers(position) {
        this.refresh();
        const range = this.cells.get(cellKey(Math.floor(position.x / CELL), Math.floor(position.z / CELL)));
        return !!range && position.y >= range[0] && position.y <= range[1];
    }
}

/** The squares that are left alone, from the positions of built blocks: each square that holds a build, and those round it. */
export function cellsFrom(positions) {
    const counts = new Map();
    for (const p of positions) {
        const cx = Math.floor(p.x / CELL), cz = Math.floor(p.z / CELL);
        const key = cellKey(cx, cz);
        const cell = counts.get(key);
        if (cell) {
            cell.n++;
            if (p.y < cell.lo) cell.lo = p.y;
            if (p.y > cell.hi) cell.hi = p.y;
        }
        else counts.set(key, { cx, cz, n: 1, lo: p.y, hi: p.y });
    }
    const cells = new Map();
    for (const cell of counts.values()) {
        if (cell.n < MIN_BLOCKS) continue;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                const key = cellKey(cell.cx + dx, cell.cz + dz);
                const range = cells.get(key);
                if (range) {
                    range[0] = Math.min(range[0], cell.lo - BELOW);
                    range[1] = Math.max(range[1], cell.hi + ABOVE);
                }
                else cells.set(key, [cell.lo - BELOW, cell.hi + ABOVE]);
            }
        }
    }
    return cells;
}

export function builtAreas(bot) {
    return bot.built_areas ?? (bot.built_areas = new BuiltAreas(bot));
}

/**
 * Whether this block may not be broken. Plants and other blocks one walks through are never held back.
 * @param {boolean} in_the_way true when the block would be broken only to get past it: then stairs and ladders are
 * left standing wherever they are, since breaking the way through is never the way on.
 */
export function isProtected(bot, block, in_the_way = false) {
    if (settings.protect_builds === false || !block || block.boundingBox !== 'block' || !block.position) return false;
    const areas = builtAreas(bot);
    if (areas.permitted() || areas.asked === String(block.position)) return false;
    // what the bot placed it may take up again, but a path still does not dig through a build it made
    if (!in_the_way && areas.isOwn(block)) return false;
    if (!(in_the_way && isPassageName(block.name ?? '')) && !areas.covers(block.position)) return false;
    areas.refused++;
    return true;
}

/** Makes every path search leave builds standing, whichever skill set up its movements. */
export function guardPathfinder(pf) {
    const proto = pf.Movements.prototype;
    if (proto.safeToBreakAnywhere) return;
    proto.safeToBreakAnywhere = proto.safeToBreak;
    proto.safeToBreak = function (block, ...rest) {
        return this.safeToBreakAnywhere(block, ...rest) && !isProtected(this.bot, block, true);
    };
}
