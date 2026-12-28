import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, renameSync } from 'fs';
import settings from './settings.js';

// Code that did a routine well, kept by name so the bot can run it again instead of having it written anew, which
// is the most expensive request there is. Only the code is kept: it runs through Coder.runSavedCode, the same
// checks and sandbox as fresh code, so a file on disk is trusted no further than an answer of the model.

// the names become file names, so nothing that could leave the folder is let through
const NAME = /^[a-z0-9_]{1,40}$/;
const DEFAULT_MAX = 30;
const MAX_DESCRIPTION_CHARS = 200;

export const SKILL_COMMANDS = ['!saveSkill', '!runSkill', '!forgetSkill'];

export function isSkillName(name) {
    return typeof name === 'string' && NAME.test(name);
}

export class SavedSkills {
    constructor(agent) {
        this.dir = `./bots/${agent.name}/skills`;
        this.index_path = `${this.dir}/index.json`;
        const max = settings.saved_skills?.max;
        this.max = Number.isInteger(max) && max >= 1 ? max : DEFAULT_MAX;
    }

    /** The index as it is on disk. A broken one throws and is left alone: saving over it would end what it held. */
    _load() {
        if (!existsSync(this.index_path)) return [];
        let data;
        try {
            data = JSON.parse(readFileSync(this.index_path, 'utf8'));
        } catch (err) {
            throw new Error(`Could not read the saved skills in ${this.index_path}: ${err.message}`);
        }
        if (!Array.isArray(data?.skills)) throw new Error(`Could not read the saved skills in ${this.index_path}: no list of skills.`);
        // an edited index must not name a file outside the folder
        return data.skills.filter(skill => skill && isSkillName(skill.name));
    }

    _save(skills) {
        mkdirSync(this.dir, { recursive: true });
        // written aside and moved over, so that a kill in between does not leave half an index
        writeFileSync(this.index_path + '.tmp', JSON.stringify({ skills }, null, 2));
        renameSync(this.index_path + '.tmp', this.index_path);
    }

    _file(name) {
        if (!isSkillName(name)) throw new Error('Not a skill name.');
        return `${this.dir}/${name}.js`;
    }

    /**
     * Keeps code under a name. A skill of that name is replaced and starts its count anew.
     * @returns {{replaced: boolean} | {error: string}}
     */
    add(name, description, code) {
        if (!isSkillName(name))
            return { error: `"${name}" can not be a skill name. Use 1 to 40 lowercase letters, digits and underscores.` };
        description = String(description).replace(/\s+/g, ' ').trim().slice(0, MAX_DESCRIPTION_CHARS);
        if (!description) return { error: 'A skill needs a description of what it does.' };
        const skills = this._load();
        const at = skills.findIndex(skill => skill.name === name);
        if (at === -1 && skills.length >= this.max) {
            const least = [...skills].sort((a, b) => a.uses - b.uses || String(a.saved).localeCompare(String(b.saved))).slice(0, 3);
            return { error: `There are already ${skills.length} saved skills, the most there can be. Least used: ` +
                `${least.map(skill => `${skill.name} (used ${skill.uses} times)`).join(', ')}. Delete one with forgetSkill first.` };
        }
        const entry = { name, description, saved: new Date().toISOString(), uses: 0, last_result: null };
        mkdirSync(this.dir, { recursive: true });
        writeFileSync(this._file(name), code);
        if (at === -1) skills.push(entry);
        else skills[at] = entry;
        this._save(skills);
        return { replaced: at !== -1 };
    }

    /** The code of a skill, or null if there is none of that name. */
    code(name) {
        if (!this._load().some(skill => skill.name === name)) return null;
        const file = this._file(name);
        return existsSync(file) ? readFileSync(file, 'utf8') : null;
    }

    /** Counts a run of a skill. result is 'ok', 'failed' or 'interrupted'. */
    record(name, result) {
        const skills = this._load();
        const skill = skills.find(skill => skill.name === name);
        if (!skill) return;
        skill.uses = (Number(skill.uses) || 0) + 1;
        skill.last_result = result;
        this._save(skills);
    }

    /** @returns {boolean} false if there was no skill of that name. */
    remove(name) {
        const skills = this._load();
        const left = skills.filter(skill => skill.name !== name);
        if (left.length === skills.length) return false;
        this._save(left);
        rmSync(this._file(name), { force: true });
        return true;
    }

    /** One line per skill for the prompt, empty when there is none. */
    render() {
        try {
            return this._load().map(skill => `${skill.name}: ${skill.description} (used ${skill.uses} times)`).join('\n');
        } catch (err) {
            // a prompt is still made without them, the commands say what is wrong
            console.warn(err.message);
            return '';
        }
    }
}
