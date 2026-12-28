import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';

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
        this.dir = `./bots/${agent.name}`;
        this.path = `${this.dir}/intent.json`;
        this.current = null;
        this.suspended = []; // goals put aside for a side job, the last put aside is taken up first
        this.interrupted_by = null; // the player who spoke while the goal was worked on, until the work goes on
        this.had_file = false; // whether a saved state was read, which then says what the goal is after a restart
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
        } catch (error) {
            console.error(`Could not read ${this.path}, starting without a goal:`, error.message);
            this.current = null;
            this.suspended = [];
        }
    }

    save() {
        try {
            mkdirSync(this.dir, { recursive: true });
            writeFileSync(this.path, JSON.stringify({ current: this.current, suspended: this.suspended }, null, 4));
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
        }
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
        this.startNext();
        this.save();
        const next = this.stepInHand();
        return next
            ? `Step ${hand.index + 1} is done. Now step ${next.index + 1}: ${next.step.text}`
            : `Step ${hand.index + 1} is done, and it was the last. Check that the goal is reached${this.current.done_when ? ` (${this.current.done_when})` : ''}, then end it with endGoal, or use replan if more is needed.`;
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
        this.current = this.suspended.pop() ?? null;
        this.interrupted_by = null;
        this.save();
        return this.current;
    }

    /** Drops everything, as when the conversation is cleared. */
    clear() {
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
