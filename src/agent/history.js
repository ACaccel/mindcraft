import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import settings from './settings.js';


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

        // Natural language memory as a summary of recent messages + previous memory
        this.memory = '';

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

    // a turn is kept with the time it was added, for the records. The model gets its role and content only
    getHistory() { // expects an Examples object
        return [...this.pending, ...this.turns].map(({ role, content }) => JSON.parse(JSON.stringify({ role, content })));
    }

    /**
     * Writes the memory anew from the old memory and the given turns.
     * @returns {Promise<boolean>} false if the model gave nothing to store, and the old memory was kept.
     */
    async summarizeMemories(turns) {
        console.log("Storing memories...");
        const new_memory = await this.agent.prompter.promptMemSaving(turns);
        if (!new_memory || new_memory.trim().length === 0) {
            console.warn('Memory summary came back empty, keeping the old memory.');
            return false;
        }
        this.memory = new_memory;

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

    async appendFullHistory(to_store) {
        if (this.full_history_fp === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            this.full_history_fp = `./bots/${this.name}/histories/${string_timestamp}.json`;
            writeFileSync(this.full_history_fp, '[]', 'utf8');
        }
        try {
            const data = readFileSync(this.full_history_fp, 'utf8');
            let full_history = JSON.parse(data);
            full_history.push(...to_store);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Error reading ${this.name}'s full history file: ${err.message}`);
        }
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
        const done = this.pending.splice(0);
        await this.appendFullHistory(done);
        if (this.agent.self_prompter) this.save(); // the agent saves after its own turns, and this ends after them
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                // turns still waiting for a summary are saved as part of the conversation, and wait again after a restart
                turns: [...this.pending, ...this.turns],
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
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
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    clear() {
        this.turns = [];
        this.pending = [];
        this.memory = '';
    }
}