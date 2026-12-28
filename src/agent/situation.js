import { Vec3 } from 'vec3';
import settings from './settings.js';
import { builtAreas } from './library/built.js';
import { isHostile } from './library/mobs.js';
import { describePlayerView } from './library/world.js';

// What the bot has around it, worked out from the game state for every request, so that it need not spend a turn
// looking. The model believes what it reads here, so nothing in it is guessed and no model output goes in.

const DEFAULT_MAX_CHARS = 1600;
const EYE_HEIGHT = 1.62;
const WAYS = [['North', 0, -1], ['South', 0, 1], ['East', 1, 0], ['West', -1, 0]];
const COMPASS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
const FACES = [[0, 0.5, 0.5], [1, 0.5, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [0.5, 0.5, 0], [0.5, 0.5, 1]];
const WALL_RANGE = 8;
const DROP_DEPTH = 4;
const COVER_HEIGHT = 16;
const FLUID_RANGE = 8;
const NOTABLE_RANGE = 12;
const NOTABLE_LIMIT = 8;
const NOTABLE_KEPT = 3; // how many of them are left when the text is too long
const PLAYER_RANGE = 32;
const MOB_RANGE = 16;
const HOSTILE_LIMIT = 6;
const CREATURE_TYPES = new Set(['mob', 'hostile', 'animal', 'passive', 'ambient', 'water_creature']);
const RECENT_MS = 2 * 60 * 1000;
const RECENT_LIMIT = 20;
const RECENT_KEPT = 5;
const CHANGE_RANGE = 6;
const BURST_MS = 1000;
const BURST_LIMIT = 5; // more changes than this within a second are told as a count
const JOIN_SETTLE_MS = 3000; // the players already online are announced as joining while the bot logs in
const SAME_HURT_MS = 500; // one blow can be reported by two packets

const isSolid = (block) => block?.boundingBox === 'block';
// glass and leaves stand in the way of the feet, not of the eye
const blocksSight = (block) => isSolid(block) && !block.transparent;
const coords = (p) => `(${p.x}, ${p.y}, ${p.z})`;
const isUtility = ({ name }) => name.endsWith('chest') || name.endsWith('furnace') || name.endsWith('_bed')
    || name.endsWith('_door') || name === 'crafting_table';
const isOre = ({ name }) => name.endsWith('_ore');
const isWater = ({ name }) => name === 'water';
const isLava = ({ name }) => name === 'lava';

export class Situation {
    /** @param {function} now - the clock, in milliseconds. */
    constructor(agent, now = Date.now) {
        this.agent = agent;
        this.now = now;
        this.bot = null;
        this.events = []; // {at, kind, text}, oldest first
        this.burst = null; // the block changes of the running second: {start, entries, count}
        this.hurt = null; // the last blow taken, whose health is still to be reported
        this.spawned_at = null;
        this.ids = new Map(); // the block ids each search looks for, by its test
    }

    attach(bot) {
        this.bot = bot;
        const listen = (event, handler) => bot.on(event, (...args) => {
            try {
                handler(...args);
            } catch (error) {
                console.warn(`Could not note a ${event} event:`, error.message);
            }
        });
        listen('spawn', () => this.spawned_at ??= this.now());
        listen('blockUpdate', (old_block, new_block) => this._blockChanged(old_block, new_block));
        listen('playerCollect', (collector, collected) => this._collected(collector, collected));
        listen('entityHurt', (entity) => this._hurt(entity));
        listen('health', () => this._healthChanged());
        listen('playerJoined', (player) => this._playerCame(player, 'joined the game'));
        listen('playerLeft', (player) => this._playerCame(player, 'left the game'));
    }

    /** Adds something that just happened to the recent events. */
    note(kind, text, at = this.now()) {
        const entry = { at, kind, text };
        this.events.push(entry);
        this._prune();
        return entry;
    }

    /**
     * The situation as plain text, '' when nothing can be said.
     * @param {number} max_chars - over this, detail is dropped by whole lines. The bot itself and the players are
     *     always kept, so the text can be longer than a very small limit.
     */
    render(max_chars = settings.situation?.max_chars ?? DEFAULT_MAX_CHARS) {
        const bot = this.bot;
        if (!bot?.entity?.position) return '';
        const guard = (part, fallback) => {
            try {
                return part();
            } catch (error) {
                console.warn('Could not describe part of the situation:', error.message);
                return fallback;
            }
        };
        const view = {
            self: guard(() => this._self(), []),
            ways: guard(() => this._ways(), []),
            fluids: guard(() => this._fluids(), []),
            notable: guard(() => this._notable(), []),
            players: guard(() => this._players(), []),
            hostiles: guard(() => this._hostiles(), []),
            animals: guard(() => this._animals(), ''),
            recent: guard(() => this._recent(), []),
            head: true,
        };
        const drop = (list) => () => list.length > 0 && (list.pop(), true);
        const dropOldest = (keep) => () => view.recent.length > keep && (view.recent.shift(), true);
        // each takes one thing away and says whether it did; in the order they are given up
        const cuts = [
            () => !!view.animals && !(view.animals = ''),
            () => view.notable.length > NOTABLE_KEPT && (view.notable.pop(), true),
            dropOldest(RECENT_KEPT),
            () => view.head && !(view.head = false),
            drop(view.fluids),
            drop(view.ways),
            drop(view.notable),
            dropOldest(0),
            drop(view.hostiles),
        ];
        let text = this._compose(view);
        for (const cut of cuts) {
            while (text.length > max_chars && cut()) text = this._compose(view);
        }
        return text;
    }

    _compose(view) {
        const lines = [...view.self];
        const section = (title, content) => {
            if (content.length > 0) lines.push(title, ...content);
        };
        const sight = this._sightOnly();
        const terrain = view.ways.map(way => view.head ? way.full : way.feet);
        terrain.push(...view.fluids);
        if (view.notable.length > 0)
            terrain.push(`Blocks ${sight ? 'in sight' : 'nearby'}: ${view.notable.join(', ')}.`);
        section('Around you:', terrain);
        const beings = [...view.players, ...view.hostiles];
        if (view.animals) beings.push(view.animals);
        section(sight ? 'Beings in sight:' : 'Beings nearby:', beings);
        section('Recently (block changes include your own):', view.recent);
        return lines.join('\n');
    }

    _sightOnly() {
        return settings.situation?.sight_only !== false;
    }

    _self() {
        const bot = this.bot;
        const pos = bot.entity.position;
        const block = pos.floored();
        const status = [`at block ${coords(block)}`];
        if (bot.health !== undefined) status.push(`health ${Math.round(bot.health)}/20`);
        if (bot.food !== undefined) status.push(`food ${Math.round(bot.food)}/20`);
        status.push(`holding ${bot.heldItem?.name ?? 'nothing'}`);

        const ground = bot.blockAt(pos.offset(0, -0.2, 0));
        const around = [`standing on ${ground?.name ?? 'an unknown block'}`];
        let cover = 'open sky above';
        for (let up = 2; up <= COVER_HEIGHT + 1; up++) {
            const above = bot.blockAt(block.offset(0, up, 0));
            if (isSolid(above)) {
                cover = `covered by ${above.name} ${up - 1} blocks over your head`;
                break;
            }
        }
        around.push(cover);
        try {
            around.push(builtAreas(bot).covers(block) ? 'inside a player build' : 'not inside a build');
        } catch (error) {
            console.warn('Could not tell whether this is a build:', error.message);
        }
        const line = around.join(', ');
        return [`You: ${status.join(', ')}.`, `${line[0].toUpperCase()}${line.slice(1)}.`];
    }

    /** For each way, what is at feet and head level and whether the next step goes down or up. */
    _ways() {
        const pos = this.bot.entity.position;
        // on a slab or farmland the feet are a little under the block they walk at
        const feet = new Vec3(Math.floor(pos.x), Math.floor(pos.y + 0.5), Math.floor(pos.z));
        return WAYS.map(([name, dx, dz]) => {
            const low = this._march(feet, dx, dz);
            const high = this._march(feet.offset(0, 1, 0), dx, dz);
            const step = this._step(feet.offset(dx, 0, dz), low, high);
            const full = low === high ? low : `at feet ${low}, at head ${high}`;
            return { full: `${name}: ${full}${step}.`, feet: `${name}: ${low}${step}.` };
        });
    }

    _march(from, dx, dz) {
        for (let d = 1; d <= WALL_RANGE; d++) {
            const block = this.bot.blockAt(from.offset(dx * d, 0, dz * d));
            if (!block) return d === 1 ? 'not loaded' : `open for ${d - 1}, then not loaded`;
            if (isSolid(block))
                return d === 1 ? `${block.name} right next to you` : `open for ${d - 1}, then ${block.name}`;
        }
        return `open for ${WALL_RANGE} or more`;
    }

    _step(ahead, low, high) {
        const bot = this.bot;
        const at = (dy) => bot.blockAt(ahead.offset(0, dy, 0));
        if (high.endsWith('right next to you') || high === 'not loaded') return '';
        if (isSolid(at(0))) return isSolid(at(2)) ? '' : '; a step up is possible';
        if (low === 'not loaded') return '';
        for (let depth = 0; depth <= DROP_DEPTH; depth++) {
            const below = at(-1 - depth);
            if (!below) return '';
            if (below.name === 'water' || below.name === 'lava')
                return depth === 0 ? `; ${below.name} just ahead` : `; a drop of ${depth} into ${below.name} ahead`;
            if (isSolid(below)) return depth === 0 ? '' : `; a drop of ${depth} ahead`;
        }
        return `; a drop of more than ${DROP_DEPTH} ahead`;
    }

    _fluids() {
        const lines = [];
        for (const name of ['water', 'lava']) {
            const [nearest] = this._find(name === 'water' ? isWater : isLava, FLUID_RANGE, 64, 1);
            if (nearest) lines.push(`Nearest ${name}: ${coords(nearest.position)}.`);
        }
        return lines;
    }

    /** Containers, work blocks, beds, doors and ores, nearest first. */
    _notable() {
        const found = [
            ...this._find(isUtility, NOTABLE_RANGE, 32, NOTABLE_LIMIT * 2),
            ...this._find(isOre, NOTABLE_RANGE, 64, NOTABLE_LIMIT),
        ];
        const eye = this._eye();
        found.sort((a, b) => a.position.distanceTo(eye) - b.position.distanceTo(eye));
        const listed = [];
        for (const block of found) {
            // a door and a bed are two blocks each
            const half = /_(door|bed)$/.test(block.name) && listed.some(other => other.name === block.name
                && other.position.manhattanDistanceTo(block.position) === 1);
            if (!half) listed.push(block);
            if (listed.length === NOTABLE_LIMIT) break;
        }
        return listed.map(block => `${block.name} ${coords(block.position)}`);
    }

    /** The nearest blocks that match, leaving out those not in sight when only what is seen counts. */
    _find(matches, range, candidates, limit) {
        const bot = this.bot;
        const positions = this._positions(matches, range, candidates);
        const found = [];
        for (const position of positions) {
            if (this._sightOnly() && !this._blockVisible(position)) continue;
            const block = bot.blockAt(position);
            if (!block) continue;
            found.push({ name: block.name, position });
            if (found.length === limit) break;
        }
        return found;
    }

    /** Where the blocks of the wanted kinds are within range, nearest first. */
    _positions(matches, range, count) {
        const bot = this.bot;
        const kinds = bot.registry?.blocksArray;
        if (!kinds || !bot.world?.getBlockType) {
            if (!bot.findBlocks) return [];
            return bot.findBlocks({ matching: (block) => !!block?.name && matches(block), maxDistance: range, count });
        }
        let ids = this.ids.get(matches);
        if (!ids) {
            ids = new Set(kinds.filter(kind => matches(kind)).map(kind => kind.id));
            this.ids.set(matches, ids);
        }
        // read by type alone, with one position that is moved along: a search that builds a block for each
        // place it looks at takes a tenth of a second here, on every request, and holds up the bot meanwhile
        const from = bot.entity.position.floored();
        const at = new Vec3(0, 0, 0);
        const found = [];
        for (let x = -range; x <= range; x++) {
            for (let y = -range; y <= range; y++) {
                for (let z = -range; z <= range; z++) {
                    const far = x * x + y * y + z * z;
                    if (far > range * range) continue;
                    at.set(from.x + x, from.y + y, from.z + z);
                    if (ids.has(bot.world.getBlockType(at))) found.push({ far, position: at.clone() });
                }
            }
        }
        return found.sort((a, b) => a.far - b.far).slice(0, count).map(entry => entry.position);
    }

    _eye() {
        return this.bot.entity.position.offset(0, EYE_HEIGHT, 0);
    }

    _blockVisible(position) {
        return FACES.some(([x, y, z]) => this._clear(position.offset(x, y, z), position));
    }

    /** Whether no solid block stands between the eye and the point, other than the block that is looked at. */
    _clear(point, target = null) {
        const bot = this.bot;
        const eye = this._eye();
        const way = point.minus(eye);
        const length = way.norm();
        if (length < 0.5) return true;
        const direction = way.scaled(1 / length);
        const isTarget = (position) => !!target && position.floored().equals(target);
        if (bot.world?.raycast) {
            const hit = bot.world.raycast(eye, direction, length, blocksSight);
            return !hit || isTarget(hit.position);
        }
        for (let d = 0.25; d < length; d += 0.25) {
            const at = eye.plus(direction.scaled(d)).floored();
            if (isTarget(at)) return true;
            if (blocksSight(bot.blockAt(at))) return false;
        }
        return true;
    }

    /** The entities within range that the bot can see, or all of them, with the nearest first. */
    _around(range, wanted) {
        const bot = this.bot;
        const pos = bot.entity.position;
        return Object.values(bot.entities ?? {})
            .filter(entity => entity !== bot.entity && entity.position && entity.isValid !== false && wanted(entity))
            .map(entity => ({ entity, distance: entity.position.distanceTo(pos) }))
            .filter(({ entity, distance }) => distance <= range && this._entityVisible(entity))
            .sort((a, b) => a.distance - b.distance);
    }

    _entityVisible(entity) {
        if (!this._sightOnly()) return true;
        // the middle or the head: someone looking over a wall is seen
        const height = entity.height ?? 1.8;
        return this._clear(entity.position.offset(0, height / 2, 0)) || this._clear(entity.position.offset(0, height * 0.9, 0));
    }

    _whereIs(entity, distance) {
        const from = this.bot.entity.position;
        const dx = entity.position.x - from.x, dz = entity.position.z - from.z;
        const dy = entity.position.y - from.y;
        let way = '';
        if (Math.hypot(dx, dz) >= 1) {
            const eighth = Math.round(Math.atan2(dx, -dz) / (Math.PI / 4));
            way = ` to the ${COMPASS[(eighth + 8) % 8]}`;
        }
        const height = Math.abs(dy) >= 2 ? `, ${Math.round(Math.abs(dy))} ${dy > 0 ? 'above' : 'below'} you` : '';
        return `${Math.round(distance)} blocks away${way}${height}`;
    }

    _players() {
        const bot = this.bot;
        const pos = bot.entity.position;
        const seen = [];
        for (const [name, player] of Object.entries(bot.players ?? {})) {
            const entity = player?.entity;
            if (name === bot.username || !entity?.position) continue;
            const distance = entity.position.distanceTo(pos);
            if (distance > PLAYER_RANGE || !this._entityVisible(entity)) continue;
            seen.push({ name, entity, distance });
        }
        seen.sort((a, b) => a.distance - b.distance);
        return seen.map(({ name, entity, distance }) => {
            const held = entity.heldItem?.name;
            return `${describePlayerView(bot, name)} ${name} is ${this._whereIs(entity, distance)}`
                + `${held ? `, holding ${held}` : ''}.`;
        });
    }

    _hostiles() {
        const hostiles = this._around(MOB_RANGE, entity => entity.type !== 'player' && isHostile(entity));
        const lines = hostiles.slice(0, HOSTILE_LIMIT)
            .map(({ entity, distance }) => `Hostile ${entity.name}: ${this._whereIs(entity, distance)}.`);
        if (hostiles.length > HOSTILE_LIMIT) lines.push(`And ${hostiles.length - HOSTILE_LIMIT} more hostile mobs.`);
        return lines;
    }

    _animals() {
        const counts = new Map();
        for (const { entity } of this._around(MOB_RANGE, e => CREATURE_TYPES.has(e.type) && !isHostile(e)))
            counts.set(entity.name, (counts.get(entity.name) ?? 0) + 1);
        if (counts.size === 0) return '';
        return `Other creatures: ${[...counts].map(([name, count]) => `${count} ${name}`).join(', ')}.`;
    }

    _prune() {
        const oldest = this.now() - RECENT_MS;
        this.events = this.events.filter(event => event.at >= oldest).slice(-RECENT_LIMIT);
    }

    _recent() {
        this._prune();
        const now = this.now();
        return this.events.map(event => `${Math.max(0, Math.round((now - event.at) / 1000))}s ago: ${event.text}`);
    }

    _blockChanged(old_block, new_block) {
        const pos = this.bot.entity?.position;
        const at = new_block?.position;
        if (!pos || !at || !old_block || old_block.name === new_block.name || at.distanceTo(pos) > CHANGE_RANGE) return;
        const now = this.now();
        if (!this.burst || now - this.burst.start >= BURST_MS) this.burst = { start: now, count: 0, entries: [] };
        const burst = this.burst;
        burst.count++;
        if (burst.count <= BURST_LIMIT) {
            burst.entries.push(this.note('block', `${old_block.name} -> ${new_block.name} at ${coords(at)}`, now));
            return;
        }
        const text = `${burst.count} blocks changed around you`;
        if (burst.count === BURST_LIMIT + 1) {
            const single = new Set(burst.entries);
            this.events = this.events.filter(event => !single.has(event));
            burst.entries = [this.note('block', text, burst.start)];
        }
        else burst.entries[0].text = text;
    }

    _collected(collector, collected) {
        if (!collector || collector !== this.bot.entity || collected?.name !== 'item') return;
        const item = collected.getDroppedItem?.();
        this.note('collect', item ? `you picked up ${item.count} ${item.name}` : 'you picked up an item');
    }

    _hurt(entity) {
        if (!entity || entity !== this.bot.entity) return;
        const now = this.now();
        if (this.hurt && now - this.hurt.at < SAME_HURT_MS) return;
        this.hurt = this.note('hurt', '', now);
        this._healthChanged();
    }

    // the health that a blow leaves can arrive after the report of the blow
    _healthChanged() {
        if (!this.hurt || this.now() - this.hurt.at >= SAME_HURT_MS) return;
        const health = this.bot.health;
        this.hurt.text = health === undefined ? 'you were hurt' : `you were hurt, health now ${Math.round(health)}/20`;
    }

    _playerCame(player, what) {
        if (this.spawned_at === null || this.now() - this.spawned_at < JOIN_SETTLE_MS) return;
        if (!player?.username || player.username === this.bot.username) return;
        this.note('player', `${player.username} ${what}`);
    }
}
