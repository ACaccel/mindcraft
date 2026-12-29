// Prompts the model on game events, not only when it is spoken to. Which events, and how often, is set by
// settings.proactive: { preset: 'off' | 'conservative' | 'active', events: {name: boolean}, <number key>: n }.
// Everything besides the preset overrides it, events one by one. The keys are those of PRESETS below.
//
// Limits that are always on: nothing without a human player online or after the agent was told to shut up, and
// events that happen while it is busy wait to be told together, except being attacked.

import settings from './settings.js';
import { serverProxy } from './mindserver_proxy.js';

const EVENTS = ['attacked', 'item_received', 'player_joined', 'player_left', 'player_near', 'nightfall', 'low_vitals', 'idle'];

const eventsOn = (...names) => Object.fromEntries(EVENTS.map(event => [event, names.includes(event)]));

const QUIET_LIMITS = {
    min_interval_secs: 60,
    event_cooldown_secs: 120,
    max_per_hour: 20,
    idle_after_secs: 600,
    idle_jitter_secs: 120,
    activity_max_minutes: 10,
    activity_max_prompts: 15,
};

const PRESETS = {
    off: { events: eventsOn(), ...QUIET_LIMITS },
    conservative: { events: eventsOn('attacked', 'item_received', 'player_joined', 'player_left'), ...QUIET_LIMITS },
    active: {
        events: eventsOn(...EVENTS),
        ...QUIET_LIMITS,
        min_interval_secs: 120,
        event_cooldown_secs: 300,
        max_per_hour: 30,
        idle_after_secs: 300,
    },
};

const HOUR_MS = 3600000;
const STALE_MS = 120000; // an event that waited longer than this is no longer news
const JOIN_GRACE_MS = 10000; // every player already online is reported as joining right after the spawn
// events every bot gets at the same moment, and for how long one bot's claim on the reaction holds
const SHARED_EVENTS = { player_joined: 30000, player_left: 30000, nightfall: 60000, idle: 5 * 60000 };
const NIGHTFALL = 12000;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {Object} [raw] - settings.proactive. Undefined means preset off.
 * @returns {Object} the preset with the overrides applied: {preset, events, ...numbers}.
 * @throws {Error} naming the unknown preset, key or event, or the value of the wrong kind.
 */
export function resolveProactiveSettings(raw) {
    const given = raw === undefined ? {} : raw;
    if (!isObject(given)) throw new Error('proactive settings must be an object');
    const { preset = 'off', events = {}, ...numbers } = given;
    if (!Object.hasOwn(PRESETS, preset))
        throw new Error(`unknown proactive preset '${preset}', expected one of: ${Object.keys(PRESETS).join(', ')}`);
    const base = PRESETS[preset];
    const resolved = { ...base, preset, events: { ...base.events } };

    if (!isObject(events)) throw new Error('proactive.events must be an object');
    for (const [name, value] of Object.entries(events)) {
        if (!EVENTS.includes(name)) throw new Error(`unknown proactive event '${name}'`);
        if (typeof value !== 'boolean') throw new Error(`proactive.events.${name} must be true or false`);
        resolved.events[name] = value;
    }
    for (const [key, value] of Object.entries(numbers)) {
        if (!Object.hasOwn(QUIET_LIMITS, key)) throw new Error(`unknown proactive setting '${key}'`);
        if (!Number.isFinite(value) || value < 0) throw new Error(`proactive.${key} must be a number, 0 or more`);
        resolved[key] = value;
    }
    return resolved;
}

/** Decides what becomes of an event. Knows nothing of the game: the caller says how things stand. */
export class ProactiveGate {
    /**
     * @param {Object} limits - from resolveProactiveSettings.
     * @param {() => number} now - the clock, in milliseconds.
     */
    constructor(limits, now = () => Date.now()) {
        this.limits = limits;
        this.now = now;
        this.sent = []; // when each prompt of the last hour was sent
        this.offered = new Map(); // event type -> when it was last prompted or queued
    }

    /**
     * @param {string} type - the event.
     * @param {{human_online: boolean, quiet: boolean, busy: boolean}} state
     * @returns {'prompt' | 'queue' | 'drop'} for 'prompt' the caller has to call record() when it sends.
     */
    offer(type, state) {
        if (!this.wouldTake(type, state)) return 'drop';
        const now = this.now();
        this.offered.set(type, now);
        if (type === 'attacked') return 'prompt';
        return state.busy || this._tooSoon() ? 'queue' : 'prompt';
    }

    /** @returns {boolean} whether offer() would take the event now. Changes nothing. */
    wouldTake(type, state) {
        if (!this.limits.events[type] || state.quiet || !state.human_online || this._capped()) return false;
        const last = this.offered.get(type);
        return last === undefined || this.now() - last >= this.limits.event_cooldown_secs * 1000;
    }

    /** Notes that a prompt was sent now. */
    record() {
        this.sent.push(this.now());
    }

    /** @returns {boolean} whether queued events may be sent now. */
    readyToFlush(state) {
        return !state.quiet && state.human_online && !state.busy && !this._tooSoon() && !this._capped();
    }

    _capped() {
        const now = this.now();
        this.sent = this.sent.filter(at => now - at < HOUR_MS);
        return this.sent.length >= this.limits.max_per_hour;
    }

    _tooSoon() {
        const last = this.sent[this.sent.length - 1];
        return last !== undefined && this.now() - last < this.limits.min_interval_secs * 1000;
    }
}

/** Watches the game for the agent and prompts it about what happens. Made once the bot has spawned. */
export class Proactive {
    constructor(agent, { now = () => Date.now(), random = Math.random } = {}) {
        this.agent = agent;
        this.bot = agent.bot;
        this.now = now;
        this.random = random;
        this.limits = agent.proactive_settings;
        this.gate = new ProactiveGate(this.limits, now);
        this.queue = new Map(); // event type -> {line, at}, the newest of each
        this.spawned_at = now();
        this.far_players = new Set(); // players that have been far off since they were last near
        this.health = this.bot.health;
        this.food = this.bot.food;
        this.time_of_day = this.bot.time?.timeOfDay;
        this.idle_prompt_inputs = null; // agent.player_inputs when the idle prompt in progress was sent
        this._resetIdle();

        this._on('playerJoined', player => this._presence('player_joined', player, 'joined the game'));
        this._on('playerLeft', player => {
            this.far_players.delete(player.username);
            this._presence('player_left', player, 'left the game');
        });
        this._on('playerCollect', (collector, collected) => this._collected(collector, collected));
        this._on('health', () => this._vitals());
        // the server names who dealt a blow, so a fall or a fire next to a player is not laid at their door
        this._on('entityHurt', (entity, source) => {
            if (entity !== this.bot.entity || source?.type !== 'player' || !source.username || !this._isHuman(source.username)) return;
            this._event('attacked', `${source.username} hit you.`);
        });
    }

    /**
     * Sends what waited, and looks for the events that the game does not announce.
     */
    update() {
        this._checkNearby();
        this._checkNightfall();
        this._checkIdle();
        this._flush();
    }

    /**
     * @returns {{max_minutes: number, max_prompts: number} | null} the limits of an activity the agent starts of
     *     its own, while it answers an idle event. Null otherwise, and once a player has said something since.
     */
    activityBudget() {
        if (this.idle_prompt_inputs === null || this.idle_prompt_inputs !== this.agent.player_inputs) return null;
        return { max_minutes: this.limits.activity_max_minutes, max_prompts: this.limits.activity_max_prompts };
    }

    _on(event, listener) {
        this.bot.on(event, (...args) => {
            try {
                listener(...args);
            } catch (error) {
                console.error(`Error handling ${event} for proactive events:`, error);
            }
        });
    }

    _isHuman(name) {
        return name !== this.bot.username && name !== this.agent.name && !serverProxy.isOtherAgent(name);
    }

    _humans() {
        return Object.keys(this.bot.players).filter(name => this._isHuman(name));
    }

    _distanceTo(entity) {
        if (!entity || !this.bot.entity) return Infinity;
        return entity.position.distanceTo(this.bot.entity.position);
    }

    // the closest human player within this many blocks, if any
    _humanWithin(blocks) {
        let closest = null, distance = blocks;
        for (const name of this._humans()) {
            const d = this._distanceTo(this.bot.players[name].entity);
            if (d <= distance) {
                closest = name;
                distance = d;
            }
        }
        return closest;
    }

    _state() {
        return {
            human_online: this._humans().length > 0,
            quiet: !!this.agent.shut_up,
            busy: this.agent.prompting > 0 || !this.agent.isIdle(),
        };
    }

    _presence(type, player, what) {
        if (this.now() - this.spawned_at < JOIN_GRACE_MS || !this._isHuman(player.username)) return;
        this._event(type, `${player.username} ${what}.`);
    }

    _collected(collector, collected) {
        if (collector !== this.bot.entity || collected?.name === 'experience_orb') return;
        // what the bot picks up in the course of its own work is not a present
        const action = this.agent.actions.currentActionLabel;
        if (action && action !== 'mode:item_collecting') return;
        const giver = this._humanWithin(8);
        if (!giver) return;
        let item = null;
        try {
            item = collected.getDroppedItem?.();
        } catch {
            // its data is not there to be read: it is still worth telling, without a name
        }
        const what = item?.name ? `${item.count} ${item.name}` : 'an item';
        this._event('item_received', `You picked up ${what} near ${giver}, who may have given it to you.`);
    }

    _vitals() {
        const { health, food } = this.bot;
        const before_health = this.health, before_food = this.food;
        this.health = health;
        this.food = food;
        if (health <= 0) return; // the death has its own prompt

        const low = [];
        if (before_food > 6 && food <= 6) low.push(`Your food is down to ${Math.round(food)} of 20.`);
        if (before_health > 8 && health <= 8) low.push(`Your health is down to ${Math.round(health)} of 20.`);
        if (low.length > 0) this._event('low_vitals', low.join(' '));
    }

    _checkNearby() {
        const grace = this.now() - this.spawned_at < JOIN_GRACE_MS; // players around the bot are not all loaded yet
        if (grace) return;
        for (const name of this._humans()) {
            const distance = this._distanceTo(this.bot.players[name].entity);
            if (distance > 12)
                this.far_players.add(name);
            else if (distance <= 6 && this.far_players.delete(name))
                this._event('player_near', `${name} came up to you.`);
        }
    }

    _checkNightfall() {
        const before = this.time_of_day;
        this.time_of_day = this.bot.time?.timeOfDay;
        if (before < NIGHTFALL && this.time_of_day >= NIGHTFALL)
            this._event('nightfall', 'Night is falling.');
    }

    _resetIdle() {
        this.idle_since = this.now();
        this.idle_threshold_ms = (this.limits.idle_after_secs + this.random() * this.limits.idle_jitter_secs) * 1000;
        this.idle_prompts_started = this.agent.prompts_started;
        this.idle_player_inputs = this.agent.player_inputs;
    }

    _checkIdle() {
        const { busy } = this._state();
        // the counters catch a prompt or a player's command that came and went between two updates
        if (busy || this.agent.self_prompter.isActive()
            || this.idle_prompts_started !== this.agent.prompts_started
            || this.idle_player_inputs !== this.agent.player_inputs) {
            this.queue.delete('idle');
            this._resetIdle();
            return;
        }
        const quiet_for = this.now() - this.idle_since;
        if (quiet_for < this.idle_threshold_ms) return;
        this._resetIdle();
        const minutes = Math.round(quiet_for / 60000);
        this._event('idle', `Nothing has happened for ${minutes} minute(s). Online: ${this._humans().join(', ')}. You may start something of your own.`);
    }

    _event(type, line) {
        // what every bot sees at once, like a player joining or night falling, is reacted to by one of them: all
        // of them saying hello costs a request each
        const shared = SHARED_EVENTS[type];
        if (shared && serverProxy.getNumOtherAgents() > 0) {
            // a bot that would let the event pass does not ask for it: its claim would keep the others from it
            if (!this.gate.wouldTake(type, this._state())) return;
            const key = type === 'idle' || type === 'nightfall' ? type : `${type}|${line}`;
            serverProxy.claimEvent(key, shared).then(won => { if (won) this._offer(type, line); });
            return;
        }
        this._offer(type, line);
    }

    _offer(type, line) {
        const decision = this.gate.offer(type, this._state());
        if (decision === 'drop') return;
        this.queue.delete(type);
        this.queue.set(type, { line, at: this.now() });
        if (decision === 'prompt') this._send();
    }

    _dropStale() {
        for (const [type, event] of this.queue) {
            if (this.now() - event.at > STALE_MS) this.queue.delete(type);
        }
    }

    _flush() {
        if (this.agent.shut_up) this.queue.clear();
        this._dropStale();
        if (this.queue.size > 0 && this.gate.readyToFlush(this._state())) this._send();
    }

    // everything that waits goes out as one prompt
    _send() {
        this._dropStale();
        const idle = this.queue.has('idle');
        const lines = [...this.queue.values()].map(event => event.line);
        this.queue.clear();
        const text = `(EVENT) ${lines.join(' ')} This is not a request: react as in the game by saying something, doing something, or replying with only a tab character to let it pass.`;

        let max_responses = null;
        // a goal loop is running its own chain of commands: an event gets one answer and no second chain
        if (this.agent.self_prompter.isActive())
            max_responses = 1;
        else if (idle)
            max_responses = settings.max_commands > 0 ? Math.min(settings.max_commands, this.limits.activity_max_prompts) : this.limits.activity_max_prompts;

        this.gate.record();
        if (idle) this.idle_prompt_inputs = this.agent.player_inputs;
        this.agent.handleMessage('system', text, max_responses)
            .catch(error => console.error('Error handling a proactive event:', error))
            .finally(() => {
                if (idle) this.idle_prompt_inputs = null;
            });
    }
}
