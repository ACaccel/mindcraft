import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import settings from './settings.js';

// What the agent is working on, kept apart from the conversation: a goal, its steps and how far they are. The
// conversation is compacted and forgets, and a goal that lives only there is lost half way through long work.

const MAX_STEPS = 20;
const MAX_SUSPENDED = 3;
// A step is something that can be looked at and found done or not. A whole plan written as one sentence can not: it
// is never marked done, and nothing is learnt along the way. One clear piece of work fits in 80 characters, so one
// longer step alone is most likely the plan. Among several, a step may carry more detail, but 160 is a paragraph
const MAX_SINGLE_STEP = 80;
const MAX_STEP = 160;
// enough of what was tried to see a pattern, short enough to be in every request
const MAX_ATTEMPTS = 8;
const MAX_ATTEMPT_TEXT = 120;
// coordinates and counts this close are the same try again: a few blocks aside does not change how it goes
const SIMILAR_NUMBER = 4;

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

const tooCoarse = (steps) => steps.some(step => step.text.length > (steps.length === 1 ? MAX_SINGLE_STEP : MAX_STEP));

const COARSE_STEPS = `The steps were not taken: ${MAX_SINGLE_STEP} characters and more in one step, or ${MAX_STEP} among several, is a whole plan, not a step, and it can not be checked as you go. Split the work into several short steps parted by semicolons, each with a result you can check in the game, and give them with replan.`;

const cut = (text) => text.length > MAX_ATTEMPT_TEXT ? text.substring(0, MAX_ATTEMPT_TEXT - 3) + '...' : text;

/** The line of an action's output that says best how it went. */
function telling(message) {
    const lines = String(message ?? '').split('\n').map(line => line.trim())
        .filter(line => line && !/^(Action output|In the world, you |!!Code threw|Stack trace:|at )/.test(line));
    return lines.find(line => line.startsWith('Error: ')) ?? lines.at(-1) ?? '';
}

function similar(a, b) {
    const number = /-?\d+(?:\.\d+)?/g;
    if (a.command !== b.command || a.params.replace(number, '#') !== b.params.replace(number, '#')) return false;
    const others = b.params.match(number) ?? [];
    return (a.params.match(number) ?? []).every((value, i) => Math.abs(value - others[i]) <= SIMILAR_NUMBER);
}

const failed = (attempt) => attempt.outcome === 'failed' || attempt.outcome === 'timed out';

/** The attempts of a saved step or goal that can be read. */
function soundAttempts(attempts) {
    return (Array.isArray(attempts) ? attempts : [])
        .filter(a => a && typeof a.command === 'string' && typeof a.params === 'string' && typeof a.outcome === 'string')
        .map(a => ({ command: a.command, params: a.params, outcome: a.outcome, line: typeof a.line === 'string' ? a.line : '' }))
        .slice(-MAX_ATTEMPTS);
}

/** A saved goal with every field the rest relies on, or null when it is not a goal at all. */
function sound(intent) {
    if (!intent || typeof intent.goal !== 'string' || !intent.goal) return null;
    const steps = (Array.isArray(intent.steps) ? intent.steps : [])
        .filter(step => step && typeof step.text === 'string' && step.text)
        .map(step => ({ text: step.text, state: ['todo', 'doing', 'done'].includes(step.state) ? step.state : 'todo', note: typeof step.note === 'string' ? step.note : '', ...(step.attempts && { attempts: soundAttempts(step.attempts) }) }));
    return {
        ...intent,
        asked_by: typeof intent.asked_by === 'string' ? intent.asked_by : '',
        done_when: typeof intent.done_when === 'string' ? intent.done_when : '',
        budgeted: !!intent.budgeted,
        steps,
        ...(intent.attempts && { attempts: soundAttempts(intent.attempts) }),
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
        this.advice = []; // what the last begin has to tell the model about how the goal was written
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
        return `Not ended yet. This goal is done when: ${intent.done_when}. You have not looked since your last step. Check it in the world first, with a command that reads it (scanBlocks, blockAt, viewChest, checkPath or the like), then use endGoal again. If it can not be reached, say why and use endGoal again.`;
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
     * @param {{goal: string, asked_by?: string, done_when?: string, steps?: string, budgeted?: boolean, aside?: boolean, written?: boolean}} intent
     *   aside: the goal in hand is put aside and taken up again when this one ends, instead of being dropped.
     *   written: the model wrote this goal just now, rather than it being taken up again. How it is written is
     *   then checked, and what is wrong with it is left in this.advice.
     */
    begin({ goal, asked_by = '', done_when = '', steps = '', budgeted = false, aside = false, written = false }) {
        this.waiting_for_players = false;
        this.advice = [];
        let parsed = parseSteps(steps);
        const same = this.current && this.current.goal === goal;
        // a side job or an idea of its own is small or has a limit anyway
        const checked = this.verify && written && !budgeted && !aside;
        // each complaint is made once per goal: the model must never be stuck at one it can not satisfy
        const refused = checked && tooCoarse(parsed) && !(same && this.current.steps_refused);
        if (refused) parsed = [];
        if (same) {
            // the same goal said again: what was done stays done, unless new steps come with it
            if (done_when) this.current.done_when = done_when;
            if (parsed.length > 0) {
                this.current.steps = parsed;
                delete this.current.attempts;
            }
            this.current.updated = Date.now();
        }
        else {
            if (this.current && aside && !this.current.budgeted) {
                this.suspended.push(this.current);
                if (this.suspended.length > MAX_SUSPENDED) this.suspended.shift();
            }
            this.current = { goal, asked_by, done_when, steps: parsed, budgeted, ...(aside && { aside }), started: Date.now(), updated: Date.now() };
        }
        if (refused) {
            this.current.steps_refused = true;
            this.advice.push(COARSE_STEPS);
        }
        if (checked && this.current.asked_by && !this.current.done_when && !this.current.done_when_asked) {
            this.current.done_when_asked = true;
            this.advice.push(`This work is for ${this.current.asked_by} and nothing says when it is done. Use goal again with exactly the same prompt, ${JSON.stringify(goal)}, and a done_when: what can be checked in the game. What you have done so far is kept.`);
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
        const intent = this.current;
        if (this.verify && !intent.budgeted && !intent.aside && !intent.steps_refused && tooCoarse(parsed)) {
            intent.steps_refused = true;
            this.save();
            return COARSE_STEPS;
        }
        // the new steps all fit: when the list is full, the oldest of the done ones make room
        const done = this.current.steps.filter(step => step.state === 'done');
        this.current.steps = [...done.slice(Math.max(0, done.length + parsed.length - MAX_STEPS)), ...parsed];
        if (note) this.current.replanned = note;
        delete this.current.attempts;
        this.current.updated = Date.now();
        this.startNext();
        this.save();
        const next = this.stepInHand();
        return `The plan has ${parsed.length} new steps. Now step ${next.index + 1}: ${next.step.text}`;
    }

    /** What was tried is kept with the step in hand, or with the goal while it has none. */
    _attemptsHolder() {
        return this.stepInHand()?.step ?? this.current;
    }

    /**
     * Keeps how an action went, so that a method that does not work is seen not to work.
     * @param {string} command - the command's name, without the "!".
     * @param {Object} params - its arguments by name, only those that were given.
     * @param {{success: boolean, result?: any, message?: string, interrupted: boolean, timedout: boolean}} run - from the ActionManager.
     */
    noteAttempt(command, params, run) {
        const holder = this._attemptsHolder();
        if (!this.verify || !holder) return;
        const given = Object.entries(params).map(([name, value]) => `${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' ');
        // a time out interrupts the action. The ActionManager's flag alone stays set after the first one
        const outcome = run.interrupted ? (run.timedout ? 'timed out' : 'interrupted')
            : !run.success || run.result === false ? 'failed' : 'ok';
        holder.attempts = [...(holder.attempts ?? []), { command, params: cut(given.replace(/\s+/g, ' ')), outcome, line: cut(telling(run.message)) }].slice(-MAX_ATTEMPTS);
        this.save();
    }

    /** What to say when the last actions were the same one failing. Empty otherwise. */
    repeatWarning() {
        if (!this.verify) return '';
        // an interruption says nothing about the method, either way
        const tried = (this._attemptsHolder()?.attempts ?? []).filter(a => a.outcome !== 'interrupted');
        const last = tried.at(-1);
        if (!last || !failed(last)) return '';
        let times = 1;
        while (times < tried.length && failed(tried.at(-1 - times)) && similar(tried.at(-1 - times), last)) times++;
        if (times < 2) return '';
        const what = [last.command, last.params].filter(Boolean).join(' ');
        const same = `${what} has failed ${times} times in a row${last.line ? `: ${last.line}` : ''}`;
        return times === 2
            ? `${same}. Do not repeat it unchanged: change the approach, look first, or use replan. `
            : `STOP: ${same}. It will not work this way. Do NOT use it again like this. Look at why with a command that reads the world, then do something else, use replan, or tell the player you are stuck. `;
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
        const attempts = this.verify ? this._attemptsHolder()?.attempts ?? [] : [];
        if (attempts.length > 0) {
            lines.push(`Tried ${this.stepInHand() ? 'in this step' : 'for this goal'}, latest last:`);
            for (const a of attempts)
                lines.push(`- ${[a.command, a.params].filter(Boolean).join(' ')}: ${a.outcome}${a.line ? ` (${a.line})` : ''}`);
        }
        for (const waiting of this.suspended.slice().reverse())
            lines.push(`Put aside, to take up again after this: "${waiting.goal}"`);
        return lines.join('\n') + '\n';
    }
}
