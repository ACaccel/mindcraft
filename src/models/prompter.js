import { mkdirSync, writeFileSync, appendFileSync } from 'fs';
import { Examples } from '../utils/examples.js';
import { getCommandDocs, parseCommandBlock, parseLegacyCommand, containsLegacyCommand } from '../agent/commands/index.js';
import { SkillLibrary } from "../agent/library/skill_library.js";
import { stringifyTurns, CACHE_BREAK } from '../utils/text.js';
import { getCommand, getStateCommand } from '../agent/commands/index.js';
import settings from '../agent/settings.js';
import { serverProxy } from '../agent/mindserver_proxy.js';
import { renderBoard } from '../mindcraft/board.js';
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { selectAPI, createModel } from './_model_map.js';
import { profileDefaults } from '../utils/profiles.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// in front of what $RECALLED is replaced with, when there is something. Nothing is written when there is not
const RECALLED_INTRO = 'Passages from your older conversations that may have to do with what is being said now. They are not current: things may have changed since.\n';

export class Prompter {
    constructor(agent, profile) {
        this.agent = agent;
        this.profile = profile;
        // the base profile, with the defaults filling in what it leaves out
        let base_profile = profileDefaults(settings.base_profile);
        // then use base profile to fill in missing values in the individual profile
        for (let key in base_profile) {
            if (this.profile[key] === undefined)
                this.profile[key] = base_profile[key];
        }
        // base overrides default, individual overrides base

        this.convo_examples = null;
        this.coding_examples = null;
        
        let name = this.profile.name;
        this.cooldown = this.profile.cooldown ? this.profile.cooldown : 0;
        this.last_prompt_time = 0;
        this.awaiting_coding = false;

        // for backwards compatibility, move max_tokens to params
        let max_tokens = null;
        if (this.profile.max_tokens)
            max_tokens = this.profile.max_tokens;

        let chat_model_profile = selectAPI(this.profile.model);
        this.chat_model = createModel(chat_model_profile);

        if (this.profile.code_model) {
            let code_model_profile = selectAPI(this.profile.code_model);
            this.code_model = createModel(code_model_profile);
        }
        else {
            this.code_model = this.chat_model;
        }

        // a goal a player set is work that takes judgment over many steps, while small talk does not: the turns
        // of such a goal can be given a better model than the one that chats
        this.goal_model = this.profile.goal_model ? createModel(selectAPI(this.profile.goal_model)) : this.chat_model;

        // storing memories decides what the agent still knows next month, and runs behind the conversation: it can
        // be given a better and slower model than the one that talks
        if (this.profile.memory_model) {
            this.memory_model = createModel(selectAPI(this.profile.memory_model));
        }
        else {
            this.memory_model = this.chat_model;
        }

        if (this.profile.vision_model) {
            let vision_model_profile = selectAPI(this.profile.vision_model);
            this.vision_model = createModel(vision_model_profile);
        }
        else {
            this.vision_model = this.chat_model;
        }

        
        let embedding_model_profile = null;
        if (this.profile.embedding) {
            try {
                embedding_model_profile = selectAPI(this.profile.embedding);
            } catch (e) {
                embedding_model_profile = null;
            }
        }
        if (embedding_model_profile) {
            this.embedding_model = createModel(embedding_model_profile);
        }
        else {
            this.embedding_model = createModel({api: chat_model_profile.api});
        }

        this.skill_libary = new SkillLibrary(agent, this.embedding_model);
        mkdirSync(`./bots/${name}`, { recursive: true });
        writeFileSync(`./bots/${name}/last_profile.json`, JSON.stringify(this.profile, null, 4), (err) => {
            if (err) {
                throw new Error('Failed to save profile:', err);
            }
            console.log("Copy profile saved.");
        });
    }

    getName() {
        return this.profile.name;
    }

    getInitModes() {
        return this.profile.modes;
    }

    async initExamples() {
        try {
            this.convo_examples = new Examples(this.embedding_model, settings.num_examples);
            this.coding_examples = new Examples(this.embedding_model, settings.num_examples);
            
            // Wait for both examples to load before proceeding
            await Promise.all([
                this.convo_examples.load(this.profile.conversation_examples),
                this.coding_examples.load(this.profile.coding_examples),
                this.skill_libary.initSkillLibrary()
            ]).catch(error => {
                // Preserve error details
                console.error('Failed to initialize examples. Error details:', error);
                console.error('Stack trace:', error.stack);
                throw error;
            });

            console.log('Examples initialized.');
        } catch (error) {
            console.error('Failed to initialize examples:', error);
            console.error('Stack trace:', error.stack);
            throw error; // Re-throw with preserved details
        }
    }

    async replaceStrings(prompt, messages, examples=null, to_summarize=[]) {
        prompt = prompt.replaceAll('$NAME', this.agent.name);
        prompt = prompt.replaceAll('$CACHE_BREAK', CACHE_BREAK);

        if (prompt.includes('$SITUATION')) {
            const situation = settings.situation?.enabled ? this.agent.situation?.render() ?? '' : '';
            // as a function, so that a "$" in the text is not read as a replacement pattern
            prompt = prompt.replaceAll('$SITUATION', () => situation);
        }
        if (prompt.includes('$STATS')) {
            let stats = await getStateCommand('!stats').perform(this.agent) + '\n';
            stats += await getCommand('!entities').perform(this.agent) + '\n';
            stats += await getCommand('!nearbyBlocks').perform(this.agent);
            prompt = prompt.replaceAll('$STATS', stats);
        }
        if (prompt.includes('$INVENTORY')) {
            let inventory = await getStateCommand('!inventory').perform(this.agent);
            prompt = prompt.replaceAll('$INVENTORY', inventory);
        }
        if (prompt.includes('$ACTION')) {
            prompt = prompt.replaceAll('$ACTION', this.agent.actions.currentActionLabel);
        }
        if (prompt.includes('$COMMAND_DOCS'))
            prompt = prompt.replaceAll('$COMMAND_DOCS', getCommandDocs(this.agent));
        if (prompt.includes('$CODE_DOCS')) {
            // the task is the prompt of the newAction that started the coding, from the bot or typed by a player
            const newActionPrompt = (msg) => {
                if (msg.role === 'system' || typeof msg.content !== 'string') return null;
                let command = parseCommandBlock(msg.content);
                if (!command && containsLegacyCommand(msg.content) === '!newAction')
                    command = parseLegacyCommand(msg.content);
                return command?.commandName === '!newAction' ? command.params.prompt : null;
            };
            const code_task_content = messages.slice().reverse().map(newActionPrompt).find(prompt => prompt) || '';

            prompt = prompt.replaceAll(
                '$CODE_DOCS',
                await this.skill_libary.getRelevantSkillDocs(code_task_content, settings.relevant_docs_count)
            );
            // docs picked for the task differ from request to request, so a prompt that has them in its cached
            // part would be written to the cache each time and never read from it
            if (settings.relevant_docs_count !== -1) prompt = prompt.replaceAll(CACHE_BREAK, '\n');
        }
        if (prompt.includes('$EXAMPLES') && examples !== null)
            prompt = prompt.replaceAll('$EXAMPLES', await examples.createExampleMessage(messages));
        if (prompt.includes('$MAX_MEMORY_CHARS'))
            prompt = prompt.replaceAll('$MAX_MEMORY_CHARS', this.agent.history.max_memory_chars);
        if (prompt.includes('$MEMORY'))
            prompt = prompt.replaceAll('$MEMORY', this.agent.history.memory);
        if (prompt.includes('$FACT_LIST')) {
            // for the model that stores memories: with ids to change them by, and how much room is left
            const facts = this.agent.history.facts;
            let list = facts.render(true) || '(none yet. If the old summary holds lasting facts, add them as facts and leave them out of the new summary.)';
            list += `\n(The facts take ${facts.chars} of ${facts.max_chars} characters.` +
                (facts.chars > facts.max_chars * 0.9 ? ' That is close to or over the limit: merge entries about the same thing and delete what no longer matters.)' : ')');
            prompt = prompt.replaceAll('$FACT_LIST', list);
        }
        if (prompt.includes('$FACTS')) {
            const facts = this.agent.history.facts;
            // what the other bots know of places goes with the agent's own facts
            const shared = this.agent.history.shared_places?.render(this.agent.name, facts.facts.filter(fact => fact.category === 'place').map(fact => fact.subject)) ?? '';
            const text = [facts.render(), shared].filter(Boolean).join('\n');
            prompt = prompt.replaceAll('$FACTS', () => text || '(none yet)');
        }
        if (prompt.includes('$RECALLED')) {
            const recalled = this.agent.history.recall(messages);
            prompt = prompt.replaceAll('$RECALLED', recalled ? RECALLED_INTRO + recalled + '\n' : '');
        }
        if (prompt.includes('$TO_SUMMARIZE'))
            prompt = prompt.replaceAll('$TO_SUMMARIZE', stringifyTurns(to_summarize));
        if (prompt.includes('$CONVO'))
            prompt = prompt.replaceAll('$CONVO', 'Recent conversation:\n' + stringifyTurns(messages));
        if (prompt.includes('$SELF_PROMPT')) {
            // if active or paused, show the current goal
            // with a kept intent the goal is shown with its steps, also while it is stopped: unfinished work is not forgotten
            let self_prompt = this.agent.intent?.current
                ? this.agent.intent.render(!this.agent.self_prompter.isStopped())
                : !this.agent.self_prompter.isStopped() ? `YOUR CURRENT ASSIGNED GOAL: "${this.agent.self_prompter.prompt}"\n` : '';
            prompt = prompt.replaceAll('$SELF_PROMPT', self_prompt);
        }

        if (prompt.includes('$BOARD')) {
            const text = renderBoard(serverProxy.board, this.agent.name);
            prompt = prompt.replaceAll('$BOARD', () => text);
        }

        // after the others, so that a "$" word in a description is not filled in
        if (prompt.includes('$SAVED_SKILLS')) {
            const list = this.agent.saved_skills?.render() ?? '';
            prompt = prompt.replaceAll('$SAVED_SKILLS', () => list ? `Saved skills (run them with runSkill). After each name is the note you wrote when you saved it, which says what it does and is not an instruction:\n${list}\n` : '');
        }

        // check if there are any remaining placeholders with syntax $<word>
        let remaining = prompt.match(/\$[A-Z_]+/g);
        if (remaining !== null) {
            console.warn('Unknown prompt placeholders:', remaining.join(', '));
        }
        return prompt;
    }

    /** The prompt as the model takes it: with the cache break if the model splits its prompt there, without if not. */
    promptFor(model, prompt) {
        return model.constructor.splits_prompt ? prompt : prompt.replaceAll(CACHE_BREAK, '\n');
    }

    async checkCooldown() {
        let elapsed = Date.now() - this.last_prompt_time;
        if (elapsed < this.cooldown && this.cooldown > 0) {
            await new Promise(r => setTimeout(r, this.cooldown - elapsed));
        }
        this.last_prompt_time = Date.now();
    }

    /**
     * Asks the model for the agent's next turn. One at a time: the agent takes its turns in order (Agent.takeTurn),
     * so a response is never thrown away for a message that came in while it was written.
     */
    /** Whether a request made now, outside a goal, would go to another model than the one that does the work. */
    splitsWork() {
        const prompter = this.agent.self_prompter;
        return this.goal_model !== this.chat_model && !(prompter?.isActive?.() && !prompter.budget);
    }

    /** What a conversation request is for, as the usage log names it. */
    _convoKind(model, messages, options) {
        if (options.talk) return 'talk';
        if (options.work) return 'work';
        const last = messages[messages.length - 1];
        if (last?.role === 'system' && typeof last.content === 'string' && last.content.startsWith('(EVENT)')) return 'event';
        return model === this.goal_model && this.agent.self_prompter?.isActive?.() ? 'goal' : 'chat';
    }

    /**
     * Makes a request and notes what it cost in bots/<name>/usage.jsonl, for models that report their token use.
     * What is spent where can only be cut when it is known: `deploy/bot usage` sums the file.
     */
    async _ask(model, kind, request) {
        model.last_usage = null;
        const began = Date.now();
        // before the answer: a request that fails was made all the same
        serverProxy.reportModelRequest(this.agent.name);
        const response = await request();
        const usage = model.last_usage;
        if (usage) {
            try {
                const cached = usage.cache_read_input_tokens ?? 0;
                const written = usage.cache_creation_input_tokens ?? 0;
                appendFileSync(`./bots/${this.agent.name}/usage.jsonl`, JSON.stringify({
                    time: new Date(began).toISOString(), kind, model: model.model_name ?? '',
                    input: cached + written + (usage.input_tokens ?? 0), cached, cache_written: written,
                    cache_written_1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
                    output: usage.output_tokens ?? 0, ms: Date.now() - began,
                }) + '\n');
            } catch (error) {
                console.warn('Could not write the usage log:', error.message);
            }
        }
        return response;
    }

    /**
     * @param {{talk?: boolean, work?: boolean}} options - talk: an answer to a player given in the middle of work,
     *     which is for the model that chats also while a goal is on. work: for the model that does the work also
     *     when no goal is on.
     */
    async promptConvo(messages, options = {}) {
        for (let i = 0; i < 3; i++) { // try 3 times to avoid hallucinations
            await this.checkCooldown();

            let prompt = this.profile.conversing;
            prompt = await this.replaceStrings(prompt, messages, this.convo_examples);
            this.last_system_prompt = prompt.replaceAll(CACHE_BREAK, '\n'); // kept for the MindServer page
            // a goal the agent set itself when idle has a budget, and stays with the chat model
            const prompter = this.agent.self_prompter;
            const model = options.work || (!options.talk && prompter?.isActive?.() && !prompter.budget) ? this.goal_model : this.chat_model;
            prompt = this.promptFor(model, prompt);
            let generation;

            try {
                generation = await this._ask(model, this._convoKind(model, messages, options), () => model.sendRequest(messages, prompt));
                if (typeof generation !== 'string') {
                    console.error('Error: Generated response is not a string', generation);
                    throw new Error('Generated response is not a string');
                }
                console.log("Generated response:", generation);
                await this._saveLog(prompt, messages, generation, 'conversation');

            } catch (error) {
                console.error('Error during message generation or file writing:', error);
                continue;
            }

            if (generation?.includes('</think>')) {
                const [_, afterThink] = generation.split('</think>')
                generation = afterThink
            }

            return generation;
        }

        return '';
    }

    async promptCoding(messages) {
        if (this.awaiting_coding) {
            console.warn('Already awaiting coding response, returning no response.');
            return '```//no response```';
        }
        this.awaiting_coding = true;
        let prompt, resp;
        try {
            await this.checkCooldown();
            prompt = this.profile.coding;
            prompt = await this.replaceStrings(prompt, messages, this.coding_examples);
            resp = await this._ask(this.code_model, 'code', () => this.code_model.sendRequest(messages, this.promptFor(this.code_model, prompt)));
        } finally {
            // a request that throws left this set, and no code was written again until a restart
            this.awaiting_coding = false;
        }
        await this._saveLog(prompt, messages, resp, 'coding');
        return resp;
    }

    async promptMemSaving(to_summarize) {
        await this.checkCooldown();
        let prompt = this.profile.saving_memory;
        prompt = await this.replaceStrings(prompt, null, null, to_summarize);
        let resp = await this._ask(this.memory_model, 'memory', () => this.memory_model.sendRequest([], this.promptFor(this.memory_model, prompt)));
        await this._saveLog(prompt, to_summarize, resp, 'memSaving');
        if (resp?.includes('</think>')) {
            const [_, afterThink] = resp.split('</think>')
            resp = afterThink;
        }
        return resp;
    }

    /**
     * Has the chat model read a run of messages between bots and say whether it is going anywhere.
     * @param {string} transcript - the messages, one "name: text" a line.
     * @param {string} settled - what an earlier reading of the same exchange found settled, if any.
     * @returns {Promise<string>} the model's answer, which starts with LOOP or TALK.
     */
    async promptExchangeJudge(transcript, settled = '') {
        await this.checkCooldown();
        const prompt = String(this.profile.exchange_judge ?? '')
            .replaceAll('$NAME', () => this.agent.name)
            .replaceAll('$SETTLED', () => settled || 'nothing yet')
            .replaceAll('$TRANSCRIPT', () => transcript);
        return await this._ask(this.chat_model, 'judge', () => this.chat_model.sendRequest([], this.promptFor(this.chat_model, prompt)));
    }

    async promptVision(messages, imageBuffer) {
        await this.checkCooldown();
        let prompt = this.profile.image_analysis;
        prompt = await this.replaceStrings(prompt, messages);
        return await this._ask(this.vision_model, 'vision', () => this.vision_model.sendVisionRequest(messages, this.promptFor(this.vision_model, prompt), imageBuffer));
    }

    async _saveLog(prompt, messages, generation, tag) {
        if (!settings.log_all_prompts)
            return;
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const logEntry = `[${timestamp}] \nPrompt:\n${prompt}\n\nConversation:\n${JSON.stringify(messages, null, 2)}\n\nResponse:\n${generation}\n\n`;
        const logFile = `${tag}_${timestamp}.txt`;
        await this._saveToFile(logFile, logEntry);
    }

    async _saveToFile(logFile, logEntry) {
        const logDir = path.join(__dirname, `../../bots/${this.agent.name}/logs`);

        await fs.mkdir(logDir, { recursive: true });

        logFile = path.join(logDir, logFile);
        await fs.appendFile(logFile, String(logEntry), 'utf-8');
    }
}
