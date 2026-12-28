import { writeFileSync, readFileSync, existsSync } from 'fs';

// What a fact is about, in the order the model is shown them. 'impression' is what the agent has come to think of a
// player, 'self' what it has come to like, dislike or want.
export const FACT_CATEGORIES = ['player', 'impression', 'self', 'place', 'agreement', 'task', 'event'];

// Which go first when the store is over its limit, one category after the other. Events age, and views form again
// from what happens next; what is in the categories not named here stays true and goes last.
const EVICTED_FIRST = ['event', 'impression', 'self'];

const clean = (value) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

/**
 * The agent's lasting memory: short entries, each about one thing, that are added, changed and deleted one at a
 * time. A summary that is written anew from itself loses a little every time. These are only touched when
 * something about them changed, so they hold.
 */
export class FactStore {
    /**
     * @param {string} file_path - where the facts are kept.
     * @param {number} max_chars - how long the facts may be together, as text.
     */
    constructor(file_path, max_chars = 8000) {
        this.file_path = file_path;
        this.max_chars = max_chars;
        this.facts = [];
        this.next_id = 1;
    }

    load() {
        if (!existsSync(this.file_path)) return;
        try {
            const data = JSON.parse(readFileSync(this.file_path, 'utf8'));
            this.facts = (data.facts || []).filter(fact => fact && typeof fact.id === 'string' && clean(fact.text));
            this.next_id = Math.max(data.next_id || 1, 1 + Math.max(0, ...this.facts.map(fact => parseInt(fact.id.substring(1)) || 0)));
        } catch (err) {
            // a broken file is left where it is, for a person to look at: saving over it would end what it held
            throw new Error(`Could not read the facts in ${this.file_path}: ${err.message}`);
        }
    }

    save() {
        writeFileSync(this.file_path, JSON.stringify({ next_id: this.next_id, facts: this.facts }, null, 2));
    }

    /** How long the facts are together, in the form the model is given them. */
    get chars() {
        return this.facts.reduce((sum, fact) => sum + fact.subject.length + fact.text.length + 4, 0);
    }

    /**
     * Adds a fact.
     * @returns {{id: string} | {error: string}}
     */
    add({ category, subject, text }) {
        category = clean(category).toLowerCase();
        subject = clean(subject);
        text = clean(text);
        if (!FACT_CATEGORIES.includes(category)) return { error: `"${category}" is not a category. Use one of: ${FACT_CATEGORIES.join(', ')}.` };
        if (!text) return { error: 'A fact needs a text.' };
        const same = this.facts.find(fact => fact.category === category && fact.subject === subject && fact.text === text);
        if (same) return { id: same.id };
        const fact = { id: 'f' + this.next_id++, category, subject, text, updated: Date.now() };
        this.facts.push(fact);
        return { id: fact.id };
    }

    /**
     * Makes the changes a consolidation asked for. One that makes no sense is left out and the rest are made.
     * @param {Object[]} ops - {op: 'add', category, subject, text}, {op: 'update', id, text?, subject?, category?} or
     *     {op: 'delete', id}.
     * @returns {{added: number, updated: number, deleted: number, ignored: string[]}}
     */
    apply(ops) {
        const result = { added: 0, updated: 0, deleted: 0, ignored: [] };
        const ignore = (op, why) => result.ignored.push(`${JSON.stringify(op)}: ${why}`);
        for (const op of Array.isArray(ops) ? ops : []) {
            if (!op || typeof op !== 'object') {
                ignore(op, 'not an operation');
            } else if (op.op === 'add') {
                const added = this.add(op);
                if (added.error) ignore(op, added.error);
                else result.added++;
            } else if (op.op === 'update' || op.op === 'delete') {
                const index = this.facts.findIndex(fact => fact.id === op.id);
                if (index === -1) {
                    ignore(op, 'no fact has this id');
                } else if (op.op === 'delete') {
                    this.facts.splice(index, 1);
                    result.deleted++;
                } else {
                    const fact = this.facts[index];
                    const category = op.category === undefined ? fact.category : clean(op.category).toLowerCase();
                    const text = op.text === undefined ? fact.text : clean(op.text);
                    if (!FACT_CATEGORIES.includes(category)) {
                        ignore(op, 'unknown category');
                    } else if (!text) {
                        ignore(op, 'the text is empty');
                    } else {
                        Object.assign(fact, { category, text, subject: op.subject === undefined ? fact.subject : clean(op.subject), updated: Date.now() });
                        result.updated++;
                    }
                }
            } else {
                ignore(op, 'unknown op');
            }
        }
        return result;
    }

    /**
     * Brings the facts back under the limit when the model did not: events go first, then impressions, then what
     * the agent holds about itself, then the rest; within each, the ones that went longest without a change.
     * @returns {Object[]} the facts that were deleted.
     */
    trim() {
        const deleted = [];
        const oldest = (facts) => facts.reduce((a, b) => b.updated < a.updated ? b : a);
        while (this.chars > this.max_chars && this.facts.length > 0) {
            const category = EVICTED_FIRST.find(category => this.facts.some(fact => fact.category === category));
            const fact = oldest(category ? this.facts.filter(fact => fact.category === category) : this.facts);
            this.facts.splice(this.facts.indexOf(fact), 1);
            deleted.push(fact);
        }
        return deleted;
    }

    /**
     * The facts as text, by category.
     * @param {boolean} ids - with each fact's id in front, for a model that is to change them.
     * @returns {string} empty if there are none.
     */
    render(ids = false) {
        const lines = [];
        for (const category of FACT_CATEGORIES) {
            const facts = this.facts.filter(fact => fact.category === category);
            if (facts.length === 0) continue;
            lines.push(`[${category}]`);
            for (const fact of facts)
                lines.push(`- ${ids ? `(${fact.id}) ` : ''}${fact.subject ? fact.subject + ': ' : ''}${fact.text}`);
        }
        return lines.join('\n');
    }
}
