// What the bot itself did to the world, noted as it happens: which blocks it broke and placed, whatever asked for
// them. A walk that digs through a wall or leaves a pillar behind did so for the path search, and no skill
// reported it; a model that says a step is done has not looked. The ledger gives both the facts.

const MAX_ENTRIES = 4000;
const MAX_KINDS = 6;
// Blocks dug without their tool are only worth a word when there were this many in one action.
const BARE_WORTH_SAYING = 4;
const TOOLS = ['axe', 'pickaxe', 'shovel'];
// what the head of a tool is made of, best first, with how much faster than a bare hand it digs
const TOOL_MATERIALS = [
    { tier: 'iron', items: ['iron_ingot'], faster: 6 },
    { tier: 'stone', items: ['cobblestone', 'cobbled_deepslate', 'blackstone'], faster: 4 },
    { tier: 'wooden', items: null, faster: 2 }, // any planks
];
const HEAD_COUNT = { axe: 3, pickaxe: 3, shovel: 1 };

/** The tool a block is dug with, when the bot holds none of that kind: 'axe', 'pickaxe', 'shovel' or null. */
export function missingTool(block, held_name) {
    const wanted = TOOLS.find(tool => String(block?.material ?? '').split(';').includes(`mineable/${tool}`));
    if (!wanted) return null;
    const held = /_(pickaxe|axe|shovel)$/.exec(held_name ?? '')?.[1];
    return held === wanted ? null : wanted;
}

/**
 * What to tell the model about blocks it dug without their tool. It is a fact about what happened and what the
 * bot carries, not an instruction: whether a tool is worth making first is the model's call.
 * @param {Map<string, Map<string, number>>} bare - for each tool, how many of which block were dug without it.
 * @param {Object<string, number>} counts - the inventory, item name to count.
 * @returns {string} '' when nothing is worth saying.
 */
export function toolNote(bare, counts) {
    const have = (name) => counts[name] ?? 0;
    const planks = Object.keys(counts).filter(name => name.endsWith('_planks')).reduce((sum, name) => sum + counts[name], 0);
    const logs = Object.keys(counts).filter(name => /_(log|stem)$/.test(name)).reduce((sum, name) => sum + counts[name], 0);
    const sticks_planks = have('stick') >= 2 ? 0 : 2; // two planks make the sticks of one tool
    const dug = [], makeable = [];
    for (const tool of TOOLS) {
        const blocks = bare.get(tool);
        const total = blocks ? [...blocks.values()].reduce((sum, count) => sum + count, 0) : 0;
        if (total < BARE_WORTH_SAYING) continue;
        const named = [...blocks].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => `${count} ${name}`).join(', ');
        dug.push(`${named} without ${tool === 'axe' ? 'an' : 'a'} ${tool}`);
        const best = TOOL_MATERIALS.find(({ items }) => items
            ? items.some(item => have(item) >= HEAD_COUNT[tool]) && planks + 4 * logs >= sticks_planks
            : planks + 4 * logs >= HEAD_COUNT[tool] + sticks_planks);
        if (best) makeable.push(`a ${best.tier}_${tool} (digs these ${best.faster} times as fast)`);
    }
    if (dug.length === 0) return '';
    const carried = makeable.length > 0
        ? ` What you carry is enough to craft ${makeable.join(' and ')}.`
        : ' A wooden tool digs twice as fast as a hand, a stone one four times.';
    return `You dug ${dug.join('; ')}, which is slow.${carried}`;
}

export class Ledger {
    constructor() {
        this.entries = []; // {kind: 'broke' | 'placed', name, x, y, z, bare?}, oldest first; bare: the tool it was dug without
        this.dropped = 0; // how many entries were let go from the front, so that marks stay true
    }

    /** Wraps the bot's own breaking and placing. Other players' changes never go through these. */
    attach(bot) {
        const wrap = (owner, method, kind, describe) => {
            const inner = owner?.[method];
            if (typeof inner !== 'function' || inner.ledgered) return;
            const ledger = this;
            const wrapped = async function (...args) {
                let noted = null;
                try {
                    noted = describe(bot, ...args);
                } catch (error) { /* an odd call is passed on as it is */ }
                const result = await inner.apply(this, args);
                if (noted) ledger.note(kind, noted.name, noted.position, noted.bare);
                return result;
            };
            wrapped.ledgered = true;
            owner[method] = wrapped;
        };
        const broken = (bot, block) => block?.position
            ? { name: block.name, position: block.position, bare: missingTool(block, bot.heldItem?.name) } : null;
        const placed = (bot, against, face) => {
            if (!against?.position || !face) return null;
            return { name: bot.heldItem?.name ?? 'a block', position: against.position.plus(face) };
        };
        wrap(bot, 'dig', 'broke', broken);
        wrap(bot, 'placeBlock', 'placed', placed);
        wrap(bot, '_placeBlockWithOptions', 'placed', placed);
    }

    note(kind, name, position, bare = null) {
        const entry = { kind, name, x: position.x, y: position.y, z: position.z };
        if (bare) entry.bare = bare;
        this.entries.push(entry);
        if (this.entries.length > MAX_ENTRIES) {
            const over = this.entries.length - MAX_ENTRIES;
            this.entries.splice(0, over);
            this.dropped += over;
        }
    }

    /** A point in time to count from. */
    mark() {
        return this.dropped + this.entries.length;
    }

    /** The blocks dug since a mark without the tool for them: for each tool, how many of which block. */
    bareSince(mark) {
        const bare = new Map();
        for (const entry of this.entries.slice(Math.max(0, mark - this.dropped))) {
            if (!entry.bare) continue;
            const blocks = bare.get(entry.bare) ?? new Map();
            blocks.set(entry.name, (blocks.get(entry.name) ?? 0) + 1);
            bare.set(entry.bare, blocks);
        }
        return bare;
    }

    /**
     * What was broken and placed since a mark, one line for each, '' when nothing was.
     * @returns {string} like "broke 12 stone and 3 dirt between (1, 60, 2) and (4, 64, 2); placed 2 cobblestone at (3, 61, 2) and (3, 62, 2)".
     */
    since(mark) {
        const entries = this.entries.slice(Math.max(0, mark - this.dropped));
        const parts = [];
        for (const [kind, verb] of [['broke', 'broke'], ['placed', 'placed']]) {
            const mine = entries.filter(entry => entry.kind === kind);
            if (mine.length === 0) continue;
            const counts = new Map();
            for (const entry of mine) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
            const kinds = [...counts].sort((a, b) => b[1] - a[1]);
            const named = kinds.slice(0, MAX_KINDS).map(([name, count]) => `${count} ${name}`);
            if (kinds.length > MAX_KINDS) named.push(`${kinds.slice(MAX_KINDS).reduce((sum, [, count]) => sum + count, 0)} other blocks`);
            parts.push(`${verb} ${named.join(', ')} ${where(mine)}`);
        }
        return parts.join('; ');
    }
}

function where(entries) {
    const at = (entry) => `(${entry.x}, ${entry.y}, ${entry.z})`;
    const places = [...new Set(entries.map(at))];
    if (places.length <= 3) return `at ${places.join(' and ')}`;
    const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity };
    for (const entry of entries) {
        for (const axis of ['x', 'y', 'z']) {
            min[axis] = Math.min(min[axis], entry[axis]);
            max[axis] = Math.max(max[axis], entry[axis]);
        }
    }
    return `between ${at(min)} and ${at(max)}`;
}
