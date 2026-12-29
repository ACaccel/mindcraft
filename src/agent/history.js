import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import settings from './settings.js';
import { FactStore } from './memory/facts.js';
import { SharedPlaces } from './memory/shared.js';
import { Archive } from './memory/archive.js';
import { parseConsolidation } from './memory/consolidate.js';


// summaries that may fail in a row before the turns they were for are dropped from the conversation unsummarized
const MAX_FAILED_SUMMARIES = 3;

export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.memory_fp = `./bots/${this.name}/memory.json`;
        this.full_history_fp = undefined;

        mkdirSync(`./bots/${this.name}/histories`, { recursive: true });

        this.turns = [];

        // Turns taken out of the window that the memory does not hold yet. The model still gets them, so nothing
        // goes missing while a summary is being written, or when writing one fails
        this.pending = [];
        this.failed_summaries = 0;

        // Turns the memory holds that could not be written to the archive, because the disk was full or the like.
        // They are saved with the conversation and written when writing works again
        this.unarchived = [];
        this.histories_dir = `./bots/${this.name}/histories`;

        // Memory has three parts. This one is a summary of what has been going on lately, written anew from itself
        // and the turns that leave the conversation
        this.memory = '';

        // lasting facts, changed one at a time, so they do not wear away as the summary is rewritten
        this.facts = new FactStore(`./bots/${this.name}/facts.json`, settings.max_fact_chars ?? 8000);
        this.facts.load();
        // with several bots, the places each wrote down are there for all of them
        this.shared_places = settings.shared_places ? new SharedPlaces() : null;
        this.shareFacts();

        // and every turn that ever left the conversation, to look things up in
        this.archive = new Archive(`./bots/${this.name}/histories`);
        this.archive.load();

        // Maximum number of messages to keep in context before saving chunk to memory
        this.max_messages = settings.max_messages;

        // Length the model is asked to keep its memory summary under
        this.max_memory_chars = settings.max_memory_chars ?? 4000;

        // Number of messages to remove from current history and save into memory
        const percent_to_compact = 0.75;
        this.summary_chunk_size = Math.floor(this.max_messages * percent_to_compact); 
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary
    }

    /** Saves the facts, and with them what the other bots are shown of this one's places. */
    saveFacts() {
        this.facts.save();
        this.shareFacts();
    }

    shareFacts() {
        try {
            this.shared_places?.publish(this.name, this.facts.facts);
        } catch (err) {
            console.warn('Could not share the facts about places:', err.message);
        }
    }

    // a turn is kept with the time it was added, for the records. The model gets its role and content only
    getHistory() { // expects an Examples object
        return [...this.pending, ...this.turns].map(({ role, content }) => JSON.parse(JSON.stringify({ role, content })));
    }

    /**
     * Stores the given turns in the memory: the model changes the facts they bear on and writes the summary anew.
     * @returns {Promise<boolean>} false if the model gave nothing to store, and the memory was left as it was.
     * @throws {Error} if what the model gave can not be read. The memory is left as it was then too.
     */
    async summarizeMemories(turns) {
        console.log("Storing memories...");
        const stored = parseConsolidation(await this.agent.prompter.promptMemSaving(turns));
        if (!stored || (stored.summary.length === 0 && stored.facts.length === 0)) {
            console.warn('Memory summary came back empty, keeping the old memory.');
            return false;
        }

        if (stored.facts.length > 0) {
            const changed = this.facts.apply(stored.facts);
            console.log(`Facts: ${changed.added} added, ${changed.updated} updated, ${changed.deleted} deleted.`);
            for (const ignored of changed.ignored) console.warn('Ignored a change to the facts:', ignored);
        }
        for (const fact of this.facts.trim())
            console.warn(`The facts are over ${this.facts.max_chars} chars. Deleted the one unchanged for longest: [${fact.category}] ${fact.subject}: ${fact.text}`);
        this.saveFacts();

        // a model that only had facts to add may leave the summary out. The old one still stands
        if (stored.summary.length === 0) return true;
        this.memory = stored.summary;

        // the model is asked for max_memory_chars. models tend to overshoot a little, and cutting right at the
        // limit they were given would lose the end of nearly every summary, which is the newest information
        const cutoff = Math.round(this.max_memory_chars * 1.5);
        if (this.memory.length > cutoff) {
            this.memory = this.memory.slice(0, cutoff);
            this.memory += `...(Memory truncated to ${cutoff} chars. Compress it more next time)`;
        }

        console.log("Memory updated to: ", this.memory);
        return true;
    }

    /**
     * Writes turns that left the conversation to this session's history file, after the ones that could not be
     * written before. Turns that can not be written now either are kept for the next time.
     * @returns {boolean} whether they were written.
     */
    appendFullHistory(to_store) {
        this.unarchived.push(...to_store);
        const newFile = () => {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            let file = `${this.histories_dir}/${string_timestamp}.json`;
            for (let n = 2; existsSync(file); n++) file = `${this.histories_dir}/${string_timestamp}_${n}.json`;
            return file;
        };
        let full_history = [];
        if (this.full_history_fp === undefined) {
            this.full_history_fp = newFile();
        } else {
            try {
                full_history = JSON.parse(readFileSync(this.full_history_fp, 'utf8'));
                if (!Array.isArray(full_history)) throw new Error('it does not hold a list');
            } catch (err) {
                // the file is left as it is, for what can still be read from it, and a new one is begun
                console.error(`Could not read ${this.name}'s history file ${this.full_history_fp}: ${err.message}. Starting a new one.`);
                this.full_history_fp = newFile();
                full_history = [];
            }
        }
        try {
            full_history.push(...this.unarchived);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Could not write ${this.name}'s history file: ${err.message}. Keeping ${this.unarchived.length} turns to write later.`);
            return false;
        }
        this.archive.append(this.unarchived.splice(0));
        return true;
    }

    add(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        this.turns.push({role, content, time: Date.now()});

        // Compaction asks the model for a summary, which takes seconds, so it runs behind the conversation and add
        // does not wait for it. One at a time: two at once summarized from the same old memory, and the later one
        // to finish threw the other's away
        this.compacting = (this.compacting ?? Promise.resolve()).then(() => this.compact()).catch(err => console.error('Error compacting history:', err));
    }

    /** Resolves once every compaction that was started has finished. */
    async idle() {
        let last;
        do {
            last = this.compacting;
            await last;
        } while (last !== this.compacting);
    }

    async compact() {
        if (this.turns.length < this.max_messages) return;
        let chunk = this.turns.splice(0, this.summary_chunk_size);
        while (this.turns.length > 0 && this.turns[0].role === 'assistant')
            chunk.push(this.turns.shift()); // remove until turns starts with system/user message
        this.pending.push(...chunk);

        let stored = false;
        try {
            stored = await this.summarizeMemories(this.pending.map(({ role, content }) => ({ role, content })));
        } catch (err) {
            console.error('Error summarizing memories:', err);
        }
        if (!stored) {
            // the turns wait for the next compaction, which summarizes them with its own. Not forever: a model
            // that keeps failing would let the conversation grow without end
            this.failed_summaries++;
            if (this.failed_summaries < MAX_FAILED_SUMMARIES) return;
            console.warn(`No memory summary after ${this.failed_summaries} tries. ${this.pending.length} turns leave the conversation without one.`);
        }
        this.failed_summaries = 0;
        this.appendFullHistory(this.pending.splice(0));
        if (this.agent.self_prompter) this.save(); // the agent saves after its own turns, and this ends after them
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                // turns still waiting for a summary are saved as part of the conversation, and wait again after a restart
                turns: [...this.pending, ...this.turns],
                unarchived: this.unarchived,
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
                self_prompt_budgeted: !this.agent.self_prompter.isStopped() && !!this.agent.self_prompter.budget,
                // the timers that are running, with the time each was set at, so that a restart can start them again
                timers: (this.agent.timers ?? []).map(({ seconds, message, at }) => ({ seconds, message, at }))
            };
            writeFileSync(this.memory_fp, JSON.stringify(data, null, 2));
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            this.memory = data.memory || '';
            this.turns = data.turns || [];
            this.unarchived = data.unarchived || [];
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    /** Starts the conversation over. The facts and the archive stay: they are what the agent knows, not what was said. */
    clear() {
        this.turns = [];
        this.pending = [];
        this.memory = '';
    }

    /**
     * Passages from the archive that have to do with what is being said, for the prompt.
     * @param {{role: string, content: any}[]} messages - the conversation. Its last few turns are what is looked for.
     * @returns {string} empty if nothing fits.
     */
    recall(messages) {
        const count = settings.recall_count ?? 4;
        if (!(count > 0) || !messages) return '';
        const said = messages.filter(turn => turn.role !== 'system' && typeof turn.content === 'string').slice(-3);
        // without the command blocks, and without the speaker's name that leads a player's turn: it is in every
        // turn they ever said, and would match them all
        const query = said.map(turn => turn.content.replace(/```[\s\S]*?```/g, ' ').replace(/^[^\s:]{1,40}: /, '')).join(' ');
        const passages = this.archive.search(query, { k: count, max_chars: settings.recall_max_chars ?? 2000 });
        return Archive.format(passages, this.name);
    }
}