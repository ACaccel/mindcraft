import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import path from 'path';

// how much of one turn is shown in a passage. Action output can run to thousands of characters
const MAX_TURN_CHARS = 300;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * The terms a text is found by: words and numbers in lower case, so a coordinate is found by its numbers, and for
 * Chinese and Japanese, which have no spaces, every two characters that stand next to each other.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
    const tokens = [];
    const runs = String(text).toLowerCase().match(/[a-z0-9_]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) || [];
    for (const run of runs) {
        if (!CJK.test(run)) {
            // a single letter says nothing. A single digit can be a coordinate
            if (run.length > 1 || /\d/.test(run)) tokens.push(run);
        } else if (run.length === 1) {
            tokens.push(run);
        } else {
            for (let i = 0; i < run.length - 1; i++) tokens.push(run.substring(i, i + 2));
        }
    }
    return tokens;
}

const stamp = (time) => {
    if (!Number.isFinite(time)) return 'earlier';
    const d = new Date(time);
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/**
 * Every turn that left the agent's conversation, searchable by the words in it. The files are the ones History
 * writes under bots/<name>/histories, and nothing here changes them.
 */
export class Archive {
    /** @param {string} dir - the folder of history files. */
    constructor(dir) {
        this.dir = dir;
        this.turns = []; // {role, content, time, terms: Map<term, count>, length, group}
        this.df = new Map(); // term -> number of turns it is in
        this.total_length = 0;
        this.groups = 0; // turns of one group were said one after the other, so they can be shown together
    }

    /** Reads every history file. One that can not be read is left out, with a warning. */
    load() {
        if (!existsSync(this.dir)) return;
        const files = readdirSync(this.dir).filter(name => name.endsWith('.json'))
            .map(name => path.join(this.dir, name))
            .map(file => ({ file, time: statSync(file).mtimeMs }))
            .sort((a, b) => a.time - b.time);
        for (const { file, time } of files) {
            try {
                const turns = JSON.parse(readFileSync(file, 'utf8'));
                // files from before turns carried a time are dated by the file
                this.append(turns.map(turn => ({ ...turn, time: turn.time ?? time })));
            } catch (err) {
                console.warn(`Could not read the history file ${file}: ${err.message}`);
            }
        }
    }

    /** Takes turns that were just archived, in the order they were said. */
    append(turns) {
        const group = this.groups++;
        for (const turn of turns) {
            if (!turn || typeof turn.content !== 'string') continue;
            const terms = new Map();
            const tokens = tokenize(turn.content);
            for (const token of tokens) terms.set(token, (terms.get(token) || 0) + 1);
            for (const term of terms.keys()) this.df.set(term, (this.df.get(term) || 0) + 1);
            this.total_length += tokens.length;
            this.turns.push({ role: turn.role, content: turn.content, time: turn.time, terms, length: tokens.length, group });
        }
    }

    /**
     * Finds the passages that have most to do with a text, by BM25.
     * @param {string} query - what to look for: a question, or what was just said.
     * @param {Object} options
     * @param {number} options.k - the most passages to return.
     * @param {number} options.max_chars - the most text to return in all.
     * @param {number} options.context - turns before and after a match that are shown with it.
     * @returns {{time: number, score: number, turns: {role: string, content: string, time: number}[]}[]} best first.
     */
    search(query, { k = 4, max_chars = 2000, context = 1 } = {}) {
        const asked = new Set(tokenize(query));
        const terms = [...asked].filter(term => this.df.has(term));
        if (terms.length === 0 || this.turns.length === 0) return [];
        const n = this.turns.length;
        const average = this.total_length / n || 1;
        const idf = new Map(terms.map(term => [term, Math.log(1 + (n - this.df.get(term) + 0.5) / (this.df.get(term) + 0.5))]));
        // Most of what is said has nothing in the archive to go with it, and a passage that only shares a word by
        // chance is worse than none. So one shared term is not enough unless the query is that short, and one of
        // them has to tell something: a term found in most of a large archive, like "the" or a player's name, does not
        const needed = asked.size >= 3 ? 2 : 1;
        const common = (term) => n >= 20 && this.df.get(term) > n / 2;

        const scored = [];
        this.turns.forEach((turn, index) => {
            let score = 0, matched = 0, telling = 0;
            for (const term of terms) {
                const count = turn.terms.get(term);
                if (!count) continue;
                matched++;
                if (!common(term)) telling++;
                score += idf.get(term) * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * turn.length / average));
            }
            if (matched >= needed && telling > 0) scored.push({ index, score });
        });
        scored.sort((a, b) => b.score - a.score);

        const passages = [];
        const used = new Set();
        let chars = 0;
        for (const { index, score } of scored) {
            // far weaker than the best match: the tail of a search is noise
            if (passages.length >= k || score < scored[0].score / 2) break;
            if (used.has(index)) continue;
            const turns = [];
            for (let i = Math.max(0, index - context); i <= Math.min(n - 1, index + context); i++) {
                if (used.has(i) || this.turns[i].group !== this.turns[index].group) continue;
                used.add(i);
                const { role, content, time } = this.turns[i];
                turns.push({ role, time, content: content.length > MAX_TURN_CHARS ? content.substring(0, MAX_TURN_CHARS) + '...' : content });
            }
            const length = turns.reduce((sum, turn) => sum + turn.content.length, 0);
            if (chars + length > max_chars && passages.length > 0) break;
            chars += length;
            passages.push({ time: this.turns[index].time, score, turns });
        }
        return passages;
    }

    /**
     * Passages as text for the model, each under the time it was said at.
     * @param {Object[]} passages - from search.
     * @param {string} name - the agent's name, for its own turns.
     * @returns {string} empty if there are none.
     */
    static format(passages, name) {
        return passages.map(passage => `[${stamp(passage.time)}]\n` + passage.turns.map(turn => {
            const who = turn.role === 'assistant' ? `${name}: ` : turn.role === 'system' ? 'System: ' : '';
            return who + turn.content.replace(/\s*\n\s*/g, ' ');
        }).join('\n')).join('\n\n');
    }
}
