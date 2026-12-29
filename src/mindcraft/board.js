// What every bot is doing, where, and which jobs are open: kept by the MindServer from what the agents report and
// given back to each of them for its prompts. Bots that told each other this in words would pay a model request
// for every line, and would be wrong about it as often as they are about their own work.

const MAX_TEXT = 100;
const MAX_TASKS = 20;
const TASK_KEEP_MS = 30 * 60 * 1000; // a job that is done stays on the board this long
const POINT_REACH = 2; // a claimed block also claims the blocks this near it: a chest and where one stands to use it

const cut = (text, max = MAX_TEXT) => {
    text = String(text ?? '').replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
};
// a number, or a string that is one: null, '' and false would count as 0, which is a place in the world
const num = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value)) ? Math.round(Number(value)) : null;

/**
 * The places a command works on, read from its params: a box given by two corners, or positions written as
 * (x, y, z) in a text param.
 * @param {Object} params - the command's params by name.
 * @returns {{box: number[]}[]} boxes as [x1, y1, z1, x2, y2, z2] with the smaller corner first.
 */
export function claimsOf(params) {
    params = params ?? {};
    const claims = [];
    const corners = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].map(name => num(params[name]));
    if (corners.every(value => value !== null)) {
        const [x1, y1, z1, x2, y2, z2] = corners;
        claims.push({ box: [Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2), Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2)] });
    }
    const single = ['x', 'y', 'z'].map(name => num(params[name]));
    if (single.every(value => value !== null)) claims.push({ box: [...single, ...single] });
    for (const value of Object.values(params)) {
        if (typeof value !== 'string') continue;
        for (const match of value.matchAll(/\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/g)) {
            const at = match.slice(1, 4).map(num);
            claims.push({ box: [...at, ...at] });
            if (claims.length >= 6) return claims;
        }
    }
    return claims;
}

/** Whether two claimed boxes touch, counting the reach around a single block. */
export function overlaps(a, b) {
    const grow = (box) => box[0] === box[3] && box[1] === box[4] && box[2] === box[5] ? POINT_REACH : 0;
    const reach = Math.max(grow(a.box), grow(b.box));
    for (let axis = 0; axis < 3; axis++) {
        if (a.box[axis] - reach > b.box[axis + 3] || b.box[axis] - reach > a.box[axis + 3]) return false;
    }
    return true;
}

export const boxText = (box) => box[0] === box[3] && box[1] === box[4] && box[2] === box[5]
    ? `(${box[0]}, ${box[1]}, ${box[2]})`
    : `(${box[0]}, ${box[1]}, ${box[2]}) to (${box[3]}, ${box[4]}, ${box[5]})`;

export class Board {
    constructor(now = () => Date.now()) {
        this.now = now;
        this.bots = {}; // name -> {goal, step, action, position, claims, updated}
        this.tasks = []; // {id, by, text, taken_by, state: 'open'|'taken'|'done', result, at}
        this.next_id = 1;
    }

    /** What an agent reports about itself. Returns whether anything on the board changed. */
    update(name, state = {}) {
        const entry = {
            goal: cut(state.goal),
            step: cut(state.step),
            action: cut(state.action, 60),
            position: Array.isArray(state.position) && state.position.length === 3 && state.position.every(value => num(value) !== null) ? state.position.map(num) : null,
            claims: (Array.isArray(state.claims) ? state.claims : []).filter(claim => Array.isArray(claim?.box) && claim.box.length === 6 && claim.box.every(Number.isFinite)).slice(0, 6),
        };
        const before = this.bots[name];
        const same = before && JSON.stringify({ ...before, updated: 0 }) === JSON.stringify({ ...entry, updated: 0 });
        this.bots[name] = { ...entry, updated: this.now() };
        return !same;
    }

    /** A bot that left the game: it is off the board, and the jobs it had taken are free again. */
    remove(name) {
        const changed = !!this.bots[name] || this.tasks.some(task => task.taken_by === name && task.state === 'taken');
        delete this.bots[name];
        for (const task of this.tasks) {
            if (task.taken_by === name && task.state === 'taken') Object.assign(task, { taken_by: null, state: 'open' });
        }
        return changed;
    }

    _prune() {
        const now = this.now();
        this.tasks = this.tasks.filter(task => task.state !== 'done' || now - task.at < TASK_KEEP_MS);
    }

    /**
     * Puts jobs on the board for other bots to take.
     * @returns {{ids: number[]} | {error: string}}
     */
    post(by, texts) {
        this._prune();
        texts = texts.map(text => cut(text, 160)).filter(Boolean);
        if (texts.length === 0) return { error: 'There is no job in that.' };
        const open = this.tasks.filter(task => task.state !== 'done').length;
        if (open + texts.length > MAX_TASKS) return { error: `The board holds at most ${MAX_TASKS} jobs that are not done, and has ${open}.` };
        const ids = texts.map(text => {
            const id = this.next_id++;
            this.tasks.push({ id, by, text, taken_by: null, state: 'open', result: '', at: this.now() });
            return id;
        });
        return { ids };
    }

    /** Takes a job. Only one bot gets it: the second to ask is told who has it. */
    take(name, id) {
        const task = this.tasks.find(task => task.id === Number(id));
        if (!task) return { error: `There is no job ${id} on the board.` };
        if (task.state === 'done') return { error: `Job ${id} is done already${task.taken_by ? `, by ${task.taken_by}` : ''}.` };
        if (task.state === 'taken') return { error: task.taken_by === name ? `You have job ${id} already.` : `${task.taken_by} has taken job ${id} already.` };
        Object.assign(task, { taken_by: name, state: 'taken', at: this.now() });
        return { task };
    }

    /** Marks a job done, by the bot that took it or the one that posted it. */
    finish(name, id, result = '') {
        const task = this.tasks.find(task => task.id === Number(id));
        if (!task) return { error: `There is no job ${id} on the board.` };
        if (task.state === 'done') return { error: `Job ${id} is done already.` };
        if (task.taken_by !== name && task.by !== name) return { error: `Job ${id} is ${task.taken_by ? `${task.taken_by}'s` : 'not taken'}: take it first.` };
        Object.assign(task, { taken_by: task.taken_by ?? name, state: 'done', result: cut(result, 160), at: this.now() });
        return { task };
    }

    /** Gives a job back, by the bot that took it. */
    drop(name, id) {
        const task = this.tasks.find(task => task.id === Number(id));
        if (!task || task.state !== 'taken' || task.taken_by !== name) return { error: `You do not have job ${id}.` };
        Object.assign(task, { taken_by: null, state: 'open', at: this.now() });
        return { task };
    }

    /** The board as the agents are sent it. */
    snapshot() {
        this._prune();
        return { bots: this.bots, tasks: this.tasks };
    }
}

/**
 * The board in the words a prompt gets, for one bot: the others, and the jobs. Empty with no other bot and no job.
 * @param {{bots: Object, tasks: Object[]}} board - a snapshot.
 * @param {string} self - the bot the prompt is for.
 */
export function renderBoard(board, self) {
    if (!board) return '';
    const lines = [];
    for (const [name, bot] of Object.entries(board.bots ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (name === self) continue;
        const parts = [];
        if (bot.goal) parts.push(`goal "${bot.goal}"${bot.step ? `, on step "${bot.step}"` : ''}`);
        if (bot.action) parts.push(`now ${bot.action}${bot.claims?.length ? ` at ${bot.claims.map(claim => boxText(claim.box)).join(', ')}` : ''}`);
        lines.push(`- ${name}${bot.position ? ` at (${bot.position.join(', ')})` : ''}: ${parts.join('; ') || 'nothing in hand'}`);
    }
    const tasks = (board.tasks ?? []).map(task => {
        const state = task.state === 'open' ? 'free' : task.state === 'taken' ? `taken by ${task.taken_by === self ? 'you' : task.taken_by}`
            : `done by ${task.taken_by === self ? 'you' : task.taken_by}${task.result ? `: ${task.result}` : ''}`;
        return `- job ${task.id} from ${task.by === self ? 'you' : task.by}: "${task.text}" (${state})`;
    });
    if (lines.length === 0 && tasks.length === 0) return '';
    let text = '';
    if (lines.length > 0) text += `The other bots, as the program sees them now:\n${lines.join('\n')}\n`;
    if (tasks.length > 0) text += `Jobs on the board:\n${tasks.join('\n')}\n`;
    return text;
}
