/* global process */
import { writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync, renameSync } from 'fs';
import path from 'path';

const MAX_CHARS = 4000;

/**
 * The places every bot knows of, in a folder all of them read: where the base is, what the chests hold. Each bot
 * keeps its own facts; the ones about places are copied here whenever they change, and a bot is shown the places
 * the others wrote down that it has no fact about itself. A new bot knows its way around from its first turn.
 */
export class SharedPlaces {
    /** @param {string} dir - holds a file per bot, which only that bot writes: two bots can not undo each other's. */
    constructor(dir = './bots/shared/places') {
        this.dir = dir;
    }

    _file(name) {
        return path.join(this.dir, `${name.replace(/[^\w-]/g, '_')}.json`);
    }

    _readFile(file) {
        try {
            const places = JSON.parse(readFileSync(file, 'utf8')).places;
            return Array.isArray(places) ? places.filter(place => place && typeof place.text === 'string') : [];
        } catch (err) {
            // nothing here is worth stopping for
            console.warn(`Could not read the shared places in ${file}: ${err.message}`);
            return [];
        }
    }

    /** The places of every bot but the one named, each with the bot it is from. */
    _others(name) {
        if (!existsSync(this.dir)) return [];
        const own = path.basename(this._file(name));
        return readdirSync(this.dir).filter(file => file.endsWith('.json') && file !== own)
            .flatMap(file => this._readFile(path.join(this.dir, file)).map(place => ({ ...place, by: file.slice(0, -5) })));
    }

    /**
     * Puts a bot's facts about places in the place of the ones it shared before.
     * @param {string} name - the bot.
     * @param {{category: string, subject: string, text: string, updated: number}[]} facts - all its facts.
     */
    publish(name, facts) {
        const file = this._file(name);
        const mine = facts.filter(fact => fact.category === 'place').map(fact => ({ subject: fact.subject ?? '', text: fact.text, updated: fact.updated ?? 0 }));
        const before = existsSync(file) ? this._readFile(file) : [];
        if (JSON.stringify(before) === JSON.stringify(mine)) return;
        mkdirSync(this.dir, { recursive: true });
        // written whole to another name first, so that a bot reading meanwhile never finds half a file
        const part = `${file}.${process.pid}.tmp`;
        writeFileSync(part, JSON.stringify({ places: mine }, null, 2));
        renameSync(part, file);
    }

    /**
     * What the other bots know of places, for a prompt.
     * @param {string} name - the bot the prompt is for.
     * @param {string[]} own_subjects - the subjects of its own facts about places, which are not repeated.
     * @returns {string} empty if there is nothing to add.
     */
    render(name, own_subjects = []) {
        const places = this._others(name).filter(place => !own_subjects.includes(place.subject))
            .sort((a, b) => b.updated - a.updated);
        const lines = [];
        let chars = 0;
        for (const place of places) {
            const line = `- ${place.subject ? place.subject + ': ' : ''}${place.text} (from ${place.by})`;
            if (chars + line.length > MAX_CHARS) break;
            chars += line.length;
            lines.push(line);
        }
        return lines.length > 0 ? `[places the other bots wrote down]\n${lines.join('\n')}` : '';
    }
}
