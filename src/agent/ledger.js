// What the bot itself did to the world, noted as it happens: which blocks it broke and placed, whatever asked for
// them. A walk that digs through a wall or leaves a pillar behind did so for the path search, and no skill
// reported it; a model that says a step is done has not looked. The ledger gives both the facts.

const MAX_ENTRIES = 4000;
const MAX_KINDS = 6;

export class Ledger {
    constructor() {
        this.entries = []; // {kind: 'broke' | 'placed', name, x, y, z}, oldest first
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
                if (noted) ledger.note(kind, noted.name, noted.position);
                return result;
            };
            wrapped.ledgered = true;
            owner[method] = wrapped;
        };
        const broken = (bot, block) => block?.position ? { name: block.name, position: block.position } : null;
        const placed = (bot, against, face) => {
            if (!against?.position || !face) return null;
            return { name: bot.heldItem?.name ?? 'a block', position: against.position.plus(face) };
        };
        wrap(bot, 'dig', 'broke', broken);
        wrap(bot, 'placeBlock', 'placed', placed);
        wrap(bot, '_placeBlockWithOptions', 'placed', placed);
    }

    note(kind, name, position) {
        this.entries.push({ kind, name, x: position.x, y: position.y, z: position.z });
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
