// Which bots answer a line of open chat when several are in the game. Every bot hears every line: without a
// choice all of them would answer, each with a model request, and a choice made by asking each bot's model
// whether it was meant costs as much. So the choice is made here, by rule, from what the bots report about
// themselves.

const NEAR_BLOCKS = 16;
const PARTNER_MS = 2 * 60 * 1000;
// words that speak to everyone at once
const EVERYONE = [/大家/, /你們/, /妳們/, /所有人/, /各位/, /\beveryone\b/i, /\beverybody\b/i, /\ball of you\b/i, /\byou all\b/i, /\byou guys\b/i];

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether a line names someone by one of their names. A name in Latin letters has to stand as a word of its own,
 * so that "Ann" is not found in "cannot"; other scripts have no word breaks to go by.
 * @param {string} text - what was said.
 * @param {string[]} names - the name and the nicknames.
 */
export function mentions(text, names) {
    return names.some(name => {
        name = String(name ?? '').trim();
        if (!name) return false;
        if (/^[\w ]+$/.test(name)) return new RegExp(`(^|[^A-Za-z0-9_])${escape(name)}($|[^A-Za-z0-9_])`, 'i').test(text);
        return text.includes(name);
    });
}

/**
 * Chooses who answers a line of open chat.
 * @param {string} text - what the player said.
 * @param {{name: string, nicknames?: string[], distance?: number|null, looked_at?: boolean, idle?: boolean,
 *   spoke_ago_ms?: number|null}[]} bots - what each bot that heard the line reports: how far the speaker is from it
 *   (null if out of sight), whether the speaker looks at it, whether it has nothing in hand, and how long ago the
 *   speaker last spoke with it.
 * @returns {{names: string[], rule: string}} the bots that answer, and the rule that chose them.
 */
export function route(text, bots) {
    if (bots.length === 0) return { names: [], rule: 'nobody' };
    const all = bots.map(bot => bot.name);
    const one = (list, rule) => ({ names: [list[0].name], rule });
    // ties go to the same bot every time, whatever order the reports came in
    const byName = (a, b) => a.name.localeCompare(b.name);
    const sorted = [...bots].sort(byName);

    const named = sorted.filter(bot => mentions(text, [bot.name, ...(bot.nicknames ?? [])]));
    if (named.length > 0) return { names: named.map(bot => bot.name), rule: 'named' };
    if (EVERYONE.some(word => word.test(text))) return { names: all.sort(), rule: 'everyone' };

    // the one the speaker was just talking with: a second sentence is rarely for someone new
    const partners = sorted.filter(bot => Number.isFinite(bot.spoke_ago_ms) && bot.spoke_ago_ms <= PARTNER_MS)
        .sort((a, b) => a.spoke_ago_ms - b.spoke_ago_ms);
    if (partners.length > 0) return one(partners, 'partner');

    const looked = sorted.filter(bot => bot.looked_at);
    if (looked.length > 0) return one(looked.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity)), 'looked at');
    const near = sorted.filter(bot => Number.isFinite(bot.distance) && bot.distance <= NEAR_BLOCKS).sort((a, b) => a.distance - b.distance);
    if (near.length > 0) return one(near, 'nearest');

    const idle = sorted.filter(bot => bot.idle);
    if (idle.length > 0) return one(idle, 'idle');
    // nobody near and everyone busy: someone still answers
    const seen = sorted.filter(bot => Number.isFinite(bot.distance)).sort((a, b) => a.distance - b.distance);
    return one(seen.length > 0 ? seen : sorted, 'fallback');
}

/**
 * Gathers the reports of the bots that heard one line and answers each with whether it is to answer. The bots
 * hear a line within milliseconds of each other and report on their own, so the first report opens a short wait
 * for the others.
 */
export class ChatRouter {
    /**
     * @param {{wait_ms?: number, keep_ms?: number, expected?: () => number, onRouted?: Function}} options -
     *   expected is how many bots are in the game: with all of them heard from, the wait ends early.
     */
    constructor({ wait_ms = 400, keep_ms = 2000, expected = () => Infinity, onRouted = null } = {}) {
        this.wait_ms = wait_ms;
        this.keep_ms = keep_ms;
        this.expected = expected;
        this.onRouted = onRouted;
        this.lines = new Map(); // speaker and text -> {reports, waiting: [{name, resolve}], decided, timer}
    }

    /**
     * @param {string} speaker - the player.
     * @param {string} text - what they said.
     * @param {Object} report - the reporting bot, as route() takes it.
     * @returns {Promise<boolean>} whether that bot answers.
     */
    heard(speaker, text, report) {
        const key = `${speaker}\n${text}`;
        let line = this.lines.get(key);
        if (line?.reports.some(known => known.name === report.name)) {
            // the bot heard these words before: the player said them again, which is a new line
            clearTimeout(line.timer);
            if (!line.decided) this._decide(key, speaker, text);
            line = null;
        }
        if (line?.decided) {
            // heard late, after the others were answered: it answers only if it was named, which does not depend
            // on who else reported
            return Promise.resolve(route(text, [report]).rule === 'named' || line.decided.rule === 'everyone');
        }
        if (!line) {
            line = { reports: [], waiting: [], decided: null, timer: null };
            this.lines.set(key, line);
            line.timer = setTimeout(() => this._decide(key, speaker, text, line), this.wait_ms);
        }
        line.reports.push(report);
        const answer = new Promise(resolve => line.waiting.push({ name: report.name, resolve }));
        if (line.reports.length >= this.expected()) this._decide(key, speaker, text, line);
        return answer;
    }

    /**
     * With several bots answering one line, they take turns, so that each knows what the ones before it said.
     * @returns {string[]} the bots that answer before this one. Empty for the first, and for a line that is not
     *   known. A bot that reported late comes after all that were chosen.
     */
    turnOf(speaker, text, name) {
        const names = this.lines.get(`${speaker}\n${text}`)?.decided?.names;
        if (!names) return [];
        const turn = names.indexOf(name);
        return turn < 0 ? [...names] : names.slice(0, turn);
    }

    _decide(key, speaker, text, line = this.lines.get(key)) {
        if (!line || line.decided) return;
        clearTimeout(line.timer);
        line.decided = route(text, line.reports);
        for (const { name, resolve } of line.waiting) resolve(line.decided.names.includes(name));
        line.waiting = [];
        this.onRouted?.(speaker, text, line.decided, line.reports.map(report => report.name));
        // the same words said again a moment later are a new line
        const forget = setTimeout(() => { if (this.lines.get(key) === line) this.lines.delete(key); }, this.keep_ms);
        forget.unref?.();
    }
}
