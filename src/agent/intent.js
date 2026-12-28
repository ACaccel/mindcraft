import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import settings from './settings.js';

// What the agent is working on, kept apart from the conversation: a goal, its steps and how far they are. The
// conversation is compacted and forgets, and a goal that lives only there is lost half way through long work.

const MAX_STEPS = 20;
const MAX_SUSPENDED = 3;

/** Steps written as one text, one a line or parted by semicolons of either width, with or without numbers in front. */
export function parseSteps(text) {
    if (Array.isArray(text)) text = text.join('\n');
    if (typeof text !== 'string') return [];
    return text.split(/\n|;|；/)
        .map(step => step.replace(/^\s*(?:\d+[.)、:]|[-*•])\s*/, '').trim())
        .filter(step => step.length > 0)
        .slice(0, MAX_STEPS)
        .map(step => ({ text: step, state: 'todo', note: '' }));
}

/** A saved goal with every field the rest relies on, or null when it is not a goal at all. */
function sound(intent) {
    if (!intent || typeof intent.goal !== 'string' || !intent.goal) return null;
    const steps = (Array.isArray(intent.steps) ? intent.steps : [])
        .filter(step => step && typeof step.text === 'string' && step.text)
        .map(step => ({ text: step.text, state: ['todo', 'doing', 'done'].includes(step.state) ? step.state : 'todo', note: typeof step.note === 'string' ? step.note : '' }));
    return {
        ...intent,
        asked_by: typeof intent.asked_by === 'string' ? intent.asked_by : '',
        done_when: typeof intent.done_when === 'string' ? intent.done_when : '',
        budgeted: !!intent.budgeted,
        steps,
    };
}

export class IntentStore {
    constructor(agent) {
        this.agent = agent;
        this.verify = !!settings.verify_work; // whether what was done is checked against what the bot records
        this.dir = `./bots/${agent.name}`;
        this.path = `${this.dir}/intent.json`;
        this.current = null;
        this.suspended = []; // goals put aside for a side job, the last put aside is taken up first
        this.interrupted_by = null; // the player who spoke while the goal was worked on, until the work goes on
        this.waiting_for_players = false; // the goal was paused because every player was offline
        this.had_file = false; // whether a saved state was read, which then says what the goal is after a restart
        this.step_start = null; // the ledger mark and the inventory when the step in hand was taken up
        this.looked = false; // whether the world was looked at since the last step was done
        this.end_refused = false; // an end without a look is sent back once, not for ever
    }

    /** A command that reads the world was used. */
    noteLook() {
        this.looked = true;
    }

    _inventory() {
        const counts = {};
        for (const item of this.agent.bot?.inventory?.items?.() ?? []) counts[item.name] = (counts[item.name] ?? 0) + item.count;
        return counts;
    }

    _beginStep() {
        this.step_start = { mark: this.agent.ledger?.mark() ?? 0, items: this._inventory() };
        this.looked = false;
        this.end_refused = false;
    }

    /** What the bot did since the step in hand was taken up, as the ledger and its inventory have it. */
    _sinceStep() {
        if (!this.step_start) return '';
        const parts = [];
        const did = this.agent.ledger?.since(this.step_start.mark);
        if (did) parts.push(did);
        const now = this._inventory();
        const changes = [];
        for (const name of new Set([...Object.keys(now), ...Object.keys(this.step_start.items)])) {
            const diff = (now[name] ?? 0) - (this.step_start.items[name] ?? 0);
            if (diff !== 0) changes.push(`${diff > 0 ? '+' : ''}${diff} ${name}`);
        }
        if (changes.length > 0) parts.push(`your items changed by ${changes.slice(0, 10).join(', ')}`);
        return parts.length > 0 ? ` As recorded, during it you ${parts.join('; ')}. If that is not what the step was for, it is not done.` : ' As recorded, during it you broke and placed nothing and your items did not change.';
    }

    /**
     * Whether the goal may end now. A goal with a condition is ended after a look at the world, not from memory.
     * @returns {string | null} what to tell the model instead of ending, or null to end.
     */
    refuseEnd() {
        const intent = this.current;
        if (!intent?.done_when || this.looked || this.end_refused) return null;
        this.end_refused = true;
        return `Not ended yet. This goal is done when: ${intent.done_when}. You have not looked since your last step. Check it in the world first, with a command that reads it (scanBlocks, blockAt, inventory, checkPath or the like), then use endGoal again. If it can not be reached, say why and use endGoal again.`;
    }

    load() {
        try {
            if (!existsSync(this.path)) return;
            const saved = JSON.parse(readFileSync(this.path, 'utf8'));
            this.had_file = true;
            // a goal the agent set itself when idle is not taken up again after a restart
            const current = sound(saved?.current);
            this.current = current && !current.budgeted ? current : null;
            this.suspended = (Array.isArray(saved?.suspended) ? saved.suspended : []).map(sound).filter(Boolean);
            this.waiting_for_players = saved?.waiting_for_players === true && !!this.current;
        } catch (error) {
            console.error(`Could not read ${this.path}, starting without a goal:`, error.message);
            this.current = null;
            this.suspended = [];
        }
    }

    save() {
        try {
            mkdirSync(this.dir, { recursive: true });
            writeFileSync(this.path, JSON.stringify({ current: this.current, suspended: this.suspended, waiting_for_players: this.waiting_for_players }, null, 4));
        } catch (error) {
            console.error(`Could not save ${this.path}:`, error.message);
        }
    }

    /**
     * Takes up a goal.
     * @param {{goal: string, asked_by?: string, done_when?: string, steps?: string, budgeted?: boolean, aside?: boolean}} intent
     *   aside: the goal in hand is put aside and taken up again when this one ends, instead of being dropped.
     */
    begin({ goal, asked_by = '', done_when = '', steps = '', budgeted = false, aside = false }) {
        this.waiting_for_players = false;
        const parsed = parseSteps(steps);
        const same = this.current && this.current.goal === goal;
        if (same) {
            // the same goal said again: what was done stays done, unless new steps come with it
            if (done_when) this.current.done_when = done_when;
            if (parsed.length > 0) this.current.steps = parsed;
            this.current.updated = Date.now();
        }
        else {
            if (this.current && aside && !this.current.budgeted) {
                this.suspended.push(this.current);
                if (this.suspended.length > MAX_SUSPENDED) this.suspended.shift();
            }
            this.current = { goal, asked_by, done_when, steps: parsed, budgeted, started: Date.now(), updated: Date.now() };
        }
        this.startNext();
        this.save();
        return this.current;
    }

    startNext() {
        const steps = this.current?.steps ?? [];
        if (!steps.some(step => step.state === 'doing')) {
            const next = steps.find(step => step.state === 'todo');
            if (next) next.state = 'doing';
            this._beginStep();
        }
        else if (!this.step_start) this._beginStep();
    }

    stepInHand() {
        const index = this.current?.steps.findIndex(step => step.state === 'doing') ?? -1;
        return index >= 0 ? { index, step: this.current.steps[index] } : null;
    }

    /** Marks the step in hand done and takes up the next. @returns {string} what to tell the model. */
    stepDone(note = '') {
        if (!this.current) return 'You have no goal.';
        const hand = this.stepInHand();
        if (!hand) return this.current.steps.length > 0
            ? `Every step is already done. Check that the goal is reached${this.current.done_when ? ` (${this.current.done_when})` : ''}, then end it with endGoal, or use replan if more is needed.`
            : 'This goal has no steps. Use replan to give it some, or endGoal when it is reached.';
        hand.step.state = 'done';
        hand.step.note = note;
        this.current.updated = Date.now();
        const record = this.verify ? this._sinceStep() : '';
        this.step_start = null;
        this.startNext();
        this.save();
        const next = this.stepInHand();
        return next
            ? `Step ${hand.index + 1} is done.${record} Now step ${next.index + 1}: ${next.step.text}`
            : `Step ${hand.index + 1} is done, and it was the last.${record} Check that the goal is reached${this.current.done_when ? ` (${this.current.done_when})` : ''}, then end it with endGoal, or use replan if more is needed.`;
    }

    /** Replaces the steps that are not done yet. */
    replan(steps, note = '') {
        if (!this.current) return 'You have no goal.';
        const parsed = parseSteps(steps);
        if (parsed.length === 0) return 'No steps were given.';
        // the new steps all fit: when the list is full, the oldest of the done ones make room
        const done = this.current.steps.filter(step => step.state === 'done');
        this.current.steps = [...done.slice(Math.max(0, done.length + parsed.length - MAX_STEPS)), ...parsed];
        if (note) this.current.replanned = note;
        this.current.updated = Date.now();
        this.startNext();
        this.save();
        const next = this.stepInHand();
        return `The plan has ${parsed.length} new steps. Now step ${next.index + 1}: ${next.step.text}`;
    }

    /** Ends the goal in hand. @returns {object | null} the goal that was put aside for it, now in hand again. */
    finish() {
        this.waiting_for_players = false;
        this.current = this.suspended.pop() ?? null;
        this.interrupted_by = null;
        this.step_start = null;
        this.end_refused = false;
        this.save();
        return this.current;
    }

    /** Drops everything, as when the conversation is cleared. */
    clear() {
        this.waiting_for_players = false;
        this.current = null;
        this.suspended = [];
        this.interrupted_by = null;
        this.save();
    }

    /** The goal and its steps as the model reads them. @param {boolean} active whether it is being worked on now. */
    render(active = true) {
        const intent = this.current;
        if (!intent) return '';
        const lines = [];
        const whose = intent.budgeted ? 'your own idea' : intent.asked_by ? `asked by ${intent.asked_by}` : '';
        lines.push(`YOUR CURRENT GOAL${whose ? ` (${whose})` : ''}: "${intent.goal}"`);
        if (!active) lines.push('It is stopped for now. When a player wants it continued, use goal with no params to take it up where it is.');
        if (intent.done_when) lines.push(`It is done when: ${intent.done_when}`);
        if (intent.steps.length > 0) {
            lines.push('Steps:');
            intent.steps.forEach((step, index) => {
                const mark = step.state === 'done' ? 'done' : step.state === 'doing' ? 'NOW ' : 'todo';
                lines.push(`[${mark}] ${index + 1}. ${step.text}${step.note ? ` (${step.note})` : ''}`);
            });
        }
        for (const waiting of this.suspended.slice().reverse())
            lines.push(`Put aside, to take up again after this: "${waiting.goal}"`);
        return lines.join('\n') + '\n';
    }
}
