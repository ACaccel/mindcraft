/* global process */
import { writeFileSync, readFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import path from 'path';

const MAX_CHARS = 4000;

/**
 * The places every bot knows of, in one file all of them read: where the base is, what the chests hold. Each bot
 * keeps its own facts; the ones about places are copied here whenever they change, and a bot is shown the places
 * the others wrote down that it has no fact about itself. A new bot knows its way around from its first turn.
 */
export class SharedPlaces {
    constructor(file_path = './bots/shared/places.json') {
        this.file_path = file_path;
    }

    _read() {
        if (!existsSync(this.file_path)) return [];
        try {
            const places = JSON.parse(readFileSync(this.file_path, 'utf8')).places;
            return Array.isArray(places) ? places.filter(place => place && typeof place.by === 'string' && typeof place.text === 'string') : [];
        } catch (err) {
            // another bot may be writing it this moment, and nothing here is worth stopping for
            console.warn(`Could not read the shared places in ${this.file_path}: ${err.message}`);
            return null;
        }
    }

    /**
     * Puts a bot's facts about places in the place of the ones it shared before.
     * @param {string} name - the bot.
     * @param {{category: string, subject: string, text: string, updated: number}[]} facts - all its facts.
     */
    publish(name, facts) {
        const all = this._read();
        if (all === null) return;
        const mine = facts.filter(fact => fact.category === 'place').map(fact => ({ by: name, subject: fact.subject ?? '', text: fact.text, updated: fact.updated ?? 0 }));
        const before = all.filter(place => place.by === name);
        if (JSON.stringify(before) === JSON.stringify(mine)) return;
        const places = [...all.filter(place => place.by !== name), ...mine];
        mkdirSync(path.dirname(this.file_path), { recursive: true });
        // written whole to another name first, so that a bot reading meanwhile never finds half a file
        const part = `${this.file_path}.${process.pid}.tmp`;
        writeFileSync(part, JSON.stringify({ places }, null, 2));
        renameSync(part, this.file_path);
    }

    /**
     * What the other bots know of places, for a prompt.
     * @param {string} name - the bot the prompt is for.
     * @param {string[]} own_subjects - the subjects of its own facts about places, which are not repeated.
     * @returns {string} empty if there is nothing to add.
     */
    render(name, own_subjects = []) {
        const places = (this._read() ?? []).filter(place => place.by !== name && !own_subjects.includes(place.subject))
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
