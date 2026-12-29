// Notices bots that message each other without getting anywhere, and holds their messages for a while. There is
// no limit on how much bots may say: a long exchange is fine as long as something comes of it. What is watched is
// the run of messages between two bots since either of them last did something in the world or was spoken to by a
// player. A long run, or one that repeats itself, is only a suspicion: a model reads it and says whether it is
// two bots settling how to do a job or two bots going round in circles.
//
// Three bots that pass a message round, each to the next, give every pair only a third of the messages. So the
// messages a bot has had with all others since it last got something done are counted as well, with a higher
// limit: half as many again. A run like that is read the same way, and a loop holds that bot's messages with each
// of the bots in it, which breaks the ring.

import { nearlySame } from '../utils/text.js';

const DEFAULTS = { idle_messages: 6, repeats: 3, quiet_secs: 300 };
const MAX_RUN = 30;

const pairKey = (a, b) => [a, b].sort().join('|');

export class ExchangeGuard {
    /** @param {{idle_messages?: number, repeats?: number, quiet_secs?: number}} options - 0 idle_messages turns it off. */
    constructor(options = {}, now = () => Date.now()) {
        this.options = { ...DEFAULTS, ...options };
        this.now = now;
        // "a|b" -> {run: [{from, text}], quiet_until, judging, settled, epoch, quiet_secs}. epoch grows whenever the
        // run starts anew, so that a reading asked for before then is told from one of the run as it is now
        this.pairs = new Map();
        this.bots = new Map(); // name -> {run: [{from, to, text}], judging, epoch, quiet_secs}: its messages with all bots
        this.next_epoch = 1; // never given twice: a pair made anew after a bot left has no epoch of the old one
    }

    _pair(a, b) {
        const key = pairKey(a, b);
        if (!this.pairs.has(key)) this.pairs.set(key, { run: [], quiet_until: 0, judging: false, settled: '', epoch: this.next_epoch++, quiet_secs: this.options.quiet_secs });
        return this.pairs.get(key);
    }

    _bot(name) {
        if (!this.bots.has(name)) this.bots.set(name, { run: [], judging: false, epoch: this.next_epoch++, quiet_secs: this.options.quiet_secs });
        return this.bots.get(name);
    }

    /** Whether the messages between two bots are held now, and for how many more seconds. */
    quiet(a, b) {
        const left = (this.pairs.get(pairKey(a, b))?.quiet_until ?? 0) - this.now();
        return left > 0 ? Math.ceil(left / 1000) : 0;
    }

    /**
     * Records a message from one bot to another.
     * @param {Object} [own] - the sender's settings, which go before the guard's: bots may be set differently.
     * @returns {{quiet: number, judging: boolean, judge: {transcript: string, settled: string, epoch: number, ring?: string[]} | null}}
     *   quiet is the seconds the pair's messages are still held for, 0 if they are not. judge is set when the run
     *   has become suspicious and nobody is reading it yet: the caller has a model read the transcript and reports
     *   back with verdict(), giving the epoch along; with ring set it is the sender's run with those bots, and the
     *   report goes to verdictRing(). judging says a reading is under way: until it is known what the exchange
     *   is, its messages should wake nobody.
     */
    message(from, to, text, own = {}) {
        const options = { ...this.options, ...own };
        const pair = this._pair(from, to);
        const quiet = this.quiet(from, to);
        if (options.idle_messages <= 0) return { quiet: 0, judging: false, judge: null };
        if (quiet > 0) return { quiet, judging: false, judge: null };
        pair.quiet_secs = options.quiet_secs;
        pair.run.push({ from, text: String(text) });
        if (pair.run.length > MAX_RUN) pair.run.shift();
        const same = pair.run.filter(said => nearlySame(said.text, String(text))).length;
        const suspicious = pair.run.length >= options.idle_messages || same >= options.repeats;
        // and the sender's messages with every bot, which a ring of three or more shows where no pair does
        const sender = this._bot(from);
        for (const bot of [sender, this._bot(to)]) {
            bot.run.push({ from, to, text: String(text) });
            if (bot.run.length > MAX_RUN) bot.run.shift();
        }
        sender.quiet_secs = options.quiet_secs;
        if (pair.judging || sender.judging) return { quiet: 0, judging: true, judge: null };
        if (!suspicious) {
            const others = [...new Set(sender.run.map(said => said.from === from ? said.to : said.from))];
            if (others.length < 2 || sender.run.length < Math.ceil(options.idle_messages * 1.5)) return { quiet: 0, judging: false, judge: null };
            sender.judging = true;
            return { quiet: 0, judging: true, judge: { transcript: sender.run.map(said => `${said.from} to ${said.to}: ${said.text}`).join('\n'), settled: '', epoch: sender.epoch, ring: others } };
        }
        pair.judging = true;
        return { quiet: 0, judging: true, judge: { transcript: pair.run.map(said => `${said.from}: ${said.text}`).join('\n'), settled: pair.settled, epoch: pair.epoch } };
    }

    /**
     * What the model made of a suspicious run.
     * @param {boolean} loop - true if the bots are getting nowhere.
     * @param {string} settled - for an exchange that is going somewhere, what has been settled so far: the next
     *   reading is asked what came after that.
     * @param {number} [epoch] - as message() gave it. A reading of a run that has since started anew, because a bot
     *   did something or left, says nothing about the bots now and is dropped.
     * @returns {number} the seconds the pair's messages are held for, 0 if they are not.
     */
    verdict(a, b, loop, settled = '', epoch = undefined) {
        const pair = this.pairs.get(pairKey(a, b));
        if (!pair || (epoch !== undefined && epoch !== pair.epoch)) return 0;
        pair.judging = false;
        pair.run = [];
        if (!loop) {
            pair.settled = String(settled).slice(0, 300);
            return 0;
        }
        pair.settled = '';
        pair.quiet_until = this.now() + pair.quiet_secs * 1000;
        return pair.quiet_secs;
    }

    /**
     * What the model made of a bot's run with several bots.
     * @param {string} name - the bot whose run it was.
     * @param {number} epoch - as message() gave it.
     * @returns {{seconds: number, others: string[]}} how long its messages with each of the others are held for:
     *   0 seconds if they are not.
     */
    verdictRing(name, loop, epoch) {
        const bot = this.bots.get(name);
        if (!bot || epoch !== bot.epoch) return { seconds: 0, others: [] };
        const others = [...new Set(bot.run.map(said => said.from === name ? said.to : said.from))];
        bot.judging = false;
        bot.run = [];
        if (!loop) return { seconds: 0, others: [] };
        for (const other of others) {
            const pair = this._pair(name, other);
            pair.run = [];
            pair.settled = '';
            pair.quiet_until = this.now() + bot.quiet_secs * 1000;
        }
        return { seconds: bot.quiet_secs, others };
    }

    /**
     * A bot did something in the world, or a player spoke to it: whatever it was saying to other bots led
     * somewhere, or has a person in it now. Its runs start anew and its held messages are let through again.
     * @returns {string[]} the bots whose messages with this one were held and no longer are.
     */
    progress(name) {
        const freed = [];
        const bot = this.bots.get(name);
        if (bot) Object.assign(bot, { run: [], judging: false, epoch: this.next_epoch++ });
        for (const [key, pair] of this.pairs) {
            const members = key.split('|');
            if (!members.includes(name)) continue;
            if (pair.quiet_until > this.now()) freed.push(members.find(member => member !== name));
            pair.run = [];
            pair.quiet_until = 0;
            // what was settled belonged to the talk that is over, and so does a reading still under way
            pair.settled = '';
            pair.judging = false;
            pair.epoch = this.next_epoch++;
        }
        return freed;
    }

    /** A bot that left the game. */
    remove(name) {
        for (const key of [...this.pairs.keys()]) if (key.split('|').includes(name)) this.pairs.delete(key);
        this.bots.delete(name);
        for (const bot of this.bots.values()) bot.run = bot.run.filter(said => said.from !== name && said.to !== name);
    }
}

/**
 * Reads the model's answer to the judging prompt: a first word LOOP or TALK, and after TALK what has been settled.
 * An answer that is neither is taken for TALK: an exchange is not stopped on an answer that could not be read.
 * @returns {{loop: boolean, settled: string}}
 */
export function readVerdict(answer) {
    const text = String(answer ?? '').trim();
    if (/^\W*LOOP\b/i.test(text)) return { loop: true, settled: '' };
    return { loop: false, settled: text.replace(/^\W*TALK\b[\s:：,.-]*/i, '').trim() };
}
