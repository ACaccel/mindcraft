import process from 'process';
import { History } from './history.js';
import { Coder } from './coder.js';
import { SavedSkills, SKILL_COMMANDS } from './saved_skills.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { watchAggro, isHostile } from './library/mobs.js';
import * as world from './library/world.js';
import { installReflexes } from './reflexes.js';
import { containsLegacyCommand, parseLegacyCommand, parseCommandBlocks, maxChainedCommands, formatCommand, commandExists, executeCommand, executeCommandChecked, isAction, blacklistCommands } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import { SelfPrompter } from './self_prompter.js';
import { IntentStore } from './intent.js';
import { Ledger } from './ledger.js';
import { AloneWatch } from './alone.js';
import { Situation } from './situation.js';
import { Proactive, resolveProactiveSettings } from './proactive.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { nearlySame } from '../utils/text.js';
import { mentions } from '../mindcraft/router.js';
import { claimsOf } from '../mindcraft/board.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { speak } from './speak.js';
import { joinCommand } from './join_command.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';

// how long a bot waits for each bot that answers a line before it does
const TURN_WAIT_MS = 10000;

export class Agent {
    /**
     * @param {boolean} load_mem - take up the memory and history saved on disk.
     * @param {string} init_message - a system message the agent is prompted with once it is in the game.
     * @param {string} note - something the agent should know without being prompted for it: it is put in the
     *     recent behaviors log, and reaches the agent with its next prompt, whenever that comes.
     */
    async start(load_mem=false, init_message=null, note=null) {
        // messages from other bots (!messageBot) that wait for this agent's next prompt, and the ones that wake it
        this.bot_messages = [];
        // what players said in open chat that another bot was chosen to answer, for this agent's next prompt
        this.heard = [];
        this.turn_waits = new Set(); // listeners of waitTurn(), told what other bots say
        // when each player last spoke to this agent, which the choice of who answers open chat goes by
        this.spoken_to_at = {};
        this.bot_interrupts = [];
        this.bot_interrupt_timer = null;
        this.prompting = 0;
        // limits on interrupts, by the bot that sent them: {at, after}. prompts are numbered as they start, and a
        // turn has been taken since an interrupt once a prompt that started after it was handed over has finished
        this.bot_interrupted_by = {};
        this.prompts_started = 0;
        this.prompts_finished = 0;
        // turns are taken one at a time, in the order they were asked for (takeTurn). Messages are numbered as they
        // enter the history, and answered_message is the last one that a turn had before it when it started
        this.turns = Promise.resolve();
        this.messages_added = 0;
        this.answered_message = 0;
        this.talk_note_at = 0; // the number of the last message that was told the agent is in the middle of something
        // how often a player has spoken to the agent or run a command on it
        this.player_inputs = 0;
        // what players said within settings.listen_cooldown of each other, waiting to be answered together
        this.player_messages = [];
        this.exchanges = 0; // answers to players that are under way
        this.work_changes = 0; // how often an answer to a player started, stopped or replaced work
        this.player_stops = 0; // how often a player typed !stop
        this.player_message_timer = null;
        // timers the agent set for itself with !setTimer: {seconds, message, at, handle}. Saved with the memory
        this.timers = [];
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        try {
            this.proactive_settings = resolveProactiveSettings(settings.proactive);
        } catch (error) {
            console.error(`Invalid "proactive" setting: ${error.message}`);
            process.exit(1);
        }

        this.history = new History(this);
        this.coder = new Coder(this);
        this.saved_skills = settings.saved_skills?.enabled ? new SavedSkills(this) : null;
        this.self_prompter = new SelfPrompter(this);
        this.intent = settings.intent?.enabled ? new IntentStore(this) : null;
        if (this.intent && load_mem) this.intent.load();
        this.situation = new Situation(this);
        this.ledger = new Ledger();
        await this.prompter.initExamples();

        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        this.blocked_actions = settings.blocked_actions;
        blacklistCommands(this.blocked_actions);
        if (!this.intent) blacklistCommands(['!nextStep', '!replan']); // they need the kept intent
        if (!this.saved_skills) blacklistCommands(SKILL_COMMANDS);

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        watchAggro(this.bot);
        installReflexes(this.bot);
        this.situation.attach(this.bot);
        this.ledger.attach(this.bot);
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { type } = handleDisconnection(this.name, reason);
     
            process.exit(1);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();

            // for servers with an auth plugin, e.g. "/login <password>". Sent here and not on spawn: such a
            // plugin can hold back what the spawn waits for until the bot has logged in. From the
            // environment, because it holds a password.
            const join_command = joinCommand(this.name, process.env);
            if (join_command)
                setTimeout(() => this.bot.chat(join_command), 1000);

            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            if (this.prompter.profile.skin)
                this.bot.chat(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
            else
                this.bot.chat(`/skin clear`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message, note);
                this.startEvents();
                this.proactive = new Proactive(this);
                this.alone = new AloneWatch(this);
              
                await new Promise((resolve) => setTimeout(resolve, 10000));

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    async _setupEventHandlers(save_data, init_message, note=null) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        this.ignore_messages = ignore_messages;
        const respondFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            // bots talk to each other with !messageBot only: what another bot says in chat is not for this one
            if (serverProxy.isOtherAgent(username)) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);
                this.spoken_to_at[username] = Date.now();
                serverProxy.reportProgress();

                let translation = await handleEnglishTranslation(message);
                this.gatherMessage(username, translation);
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = respondFunc;

        this.bot.on('whisper', respondFunc);
        
        this.bot.on('chat', (username, message, translate) => {
            // the output of another player's command, like "[steve: Set the time to 1000]", looks like chat from them
            if (translate === 'chat.type.admin') return;
            // with more agents in the game every one of them hears the line, and all answering would cost a request
            // each: the MindServer chooses who does. An agent that is not in the game does not count
            if (serverProxy.getNumOtherAgents() === 0) return respondFunc(username, message);
            this.routeOpenChat(username, message).catch(error => console.error('Error routing chat:', error));
        });

        // Set up auto-eat
        this.bot.autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        };

        // (z1) not in a fight. A meal takes the sword out of the hand and stands the bot still for 1.6 s, and the
        // auto-eat started one at 14 food with a zombie in its face. It waits until nothing hostile is in reach
        // and no fight is on; a bot that is starving eats all the same
        const eat = this.bot.autoEat.eat;
        this.bot.autoEat.eat = async (...args) => {
            const bot = this.bot;
            if (bot.food > 6 && bot.entity) {
                if (bot.in_combat || this.actions.currentActionLabel === 'action:attack') return false;
                for (const id in bot.entities) {
                    const entity = bot.entities[id];
                    if (entity !== bot.entity && isHostile(entity) && entity.position.distanceTo(bot.entity.position) < 6) return false;
                }
            }
            return eat(...args);
        };

        if (save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            // the kept intent is written the moment a goal changes, the memory only at the end of the turn: after
            // a crash in between, the memory would bring back a goal that had ended or been replaced
            const kept = this.intent?.had_file ? this.intent.current?.goal ?? null : undefined;
            if (kept === undefined || kept === save_data.self_prompt)
                await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state, save_data.self_prompt_budgeted);
            else if (kept !== null && !save_data.self_prompt_budgeted)
                await this.self_prompter.handleLoad(kept, save_data.self_prompting_state);
        }
        if (save_data?.timers?.length) this.restoreTimers(save_data.timers);
        if (note) this.bot.modes.behavior_log += note + '\n';
        if (init_message && !await this._nobodyToGreet()) {
            await this.handleMessage('system', init_message, 2);
        }
        // with no message it says nothing, and waits to be spoken to
    }

    /**
     * Whether the message a start is greeted with would be said to an empty server. Where work is paused when
     * nobody is online (pause_when_alone_secs), a restart at night is not worth a model request either.
     */
    async _nobodyToGreet() {
        if (!(settings.pause_when_alone_secs > 0)) return false;
        const watch = new AloneWatch(this);
        if (watch.humans().length > 0) return false;
        await new Promise(resolve => setTimeout(resolve, 3000)); // the list of players is not complete right after the spawn
        return watch.humans().length === 0;
    }

    /** Whether a response has a command that does something in the world or sets a goal. */
    _startsWork(response) {
        return parseCommandBlocks(response ?? '').some(command =>
            !command.error && (isAction(command.commandName) || command.commandName === '!goal'));
    }

    requestInterrupt() {
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        this.bot.pvp.stop();
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    shutUp() {
        this.shut_up = true;
        // a timer would wake it again
        for (const timer of this.timers) clearTimeout(timer.handle);
        this.timers = [];
        this.history.save();
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
    }

    async handleMessage(source, message, max_responses=null) {
        const from_player = source !== 'system' && source !== this.name && !serverProxy.isOtherAgent(source);
        if (!from_player) return await this.respondTo(source, message, max_responses);
        this.exchanges++;
        try {
            return await this.respondTo(source, message, max_responses);
        } finally {
            this.exchanges--;
        }
    }

    /**
     * What the agent has in hand that an answer to a player should not end by accident: a running action that is
     * not a reflex, or the step of its goal. Null when it is free.
     */
    inHand() {
        const label = this.actions.executing ? this.actions.currentActionLabel || '' : '';
        const action = label && !label.startsWith('mode:') ? label.replace(/^action:/, '') : '';
        const goal = this.self_prompter.isActive() ? this.self_prompter.prompt : '';
        if (!action && !goal) return null;
        const step = goal ? this.intent?.stepInHand()?.step.text : '';
        return [action && `the action ${action}`, goal && `your goal '${goal}'${step ? `, at the step: ${step}` : ''}`].filter(Boolean).join(', for ');
    }

    /** Waits until the players who spoke have their answers. @returns {Promise<boolean>} false if that took too long. */
    async playersAnswered(own = 0, timeout = 60000) {
        const start = Date.now();
        while (this.exchanges > own || this.player_messages.length > 0) {
            if (Date.now() - start > timeout) return false;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return true;
    }

    async respondTo(source, message, max_responses=null) {
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = serverProxy.isOtherAgent(source);

        if (!self_prompt && !from_other_bot) { // from a player, who can type commands the old way, like !stop
            this.player_inputs++;
            const user_command_name = containsLegacyCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                await this.runUserCommand(source, parseLegacyCommand(message), message);
                return true;
            }
        }

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up;
        let in_hand = null;
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // a player's "here" and "this" mean where they stand and what they look at, which the words do not carry
        if (!self_prompt && !from_other_bot) {
            this.last_speaker = source;
            // the goal goes on after this exchange, and its next round says so
            if (this.intent && this.self_prompter.isActive()) this.intent.interrupted_by = source;
            const view = world.describePlayerView(this.bot, source);
            if (view) message += `\n(${view})`;
            // people answer while they work and go on working. Without being told, the model takes any message
            // for a reason to stop and start over
            in_hand = settings.talk_while_working ? this.inHand() : null;
            if (in_hand) this.talk_note_at = this.messages_added + 1;
            if (in_hand)
                message += `\n(You are in the middle of ${in_hand}. Answering does not stop it. Answer in words. Use a command only if what they said changes what you should be doing: stop, goal for new work (one line, its steps are planned afterwards; aside true if it is a side job), endGoal, or a command that looks something up. Do not start again what is already running.)`;
        }

        // Handle other user messages
        await this.history.add(source, message);
        const message_number = ++this.messages_added;
        this.history.save();

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        let seen = message_number;
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            // a player spoke while a command of this exchange ran, and was told to answer in words because the
            // agent was in the middle of it. If it ended while that answer was written, the next turn here read
            // "answer in words" as still standing: it answered again, said what it would do next, and did not
            if (i > 0 && this.talk_note_at > seen) {
                await this.turns.catch(() => {});
                if (!this.actions.executing)
                    await this.history.add('system', 'What you were in the middle of when that player spoke has ended since, with the result above. The job it was part of is not done by answering them: if a step of it is left, do it now, with a command.');
            }
            seen = this.messages_added;
            // a message that came in while another turn was being written was in front of the turn after that one,
            // which answered it: asking again would get the answer twice
            const turn = await this.takeTurn(() => i === 0 && this.answered_message >= message_number, { talk: !!in_hand });
            if (turn === null) break;
            let res = turn.response;
            // a player who types !stop while the answer is being written, which with a second model for work
            // takes a while, has stopped what that answer was about to start as well. Words alone start nothing
            if (turn.stopped && parseCommandBlocks(res).length > 0) {
                console.log('A player typed !stop while this was being written, it is dropped.');
                break;
            }

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            if (res.trim().length === 0) {
                console.warn('no response');
                break; // empty response ends loop
            }

            const commands = parseCommandBlocks(res);

            if (commands.length > 0) { // ends with one or more command blocks
                res = res.substring(0, commands[commands.length - 1].end); // everything after the last command is ignored
                await this.history.add(this.name, res);
                const pre_message = res.substring(0, commands[0].start).trim();

                if (commands[0].error) {
                    // a hallucinated command, bad JSON or wrong params: the model gets the error and tries again
                    console.warn('Agent wrote a bad command:', commands[0].error);
                    if (pre_message.length > 0)
                        this.routeResponse(source, pre_message);
                    await this.history.add('system', commands.length > 1 ? `${commands[0].error}\nNone of the ${commands.length} commands in your response were run.` : commands[0].error);
                    continue;
                }

                if (checkInterrupt()) break;

                const ran = await this.runCommands(source, commands, pre_message, { self_prompt, checkInterrupt, player_inputs: turn.player_inputs, from_player: !self_prompt && !from_other_bot });
                used_command = true;

                if (ran.report)
                    await this.history.add('system', ran.report);
                if (ran.ended)
                    break;
            }
            else { // conversation response
                this.routeResponse(source, res);
                await this.history.add(this.name, res);
                break;
            }
            
            this.history.save();
        }
        this.history.save();

        return used_command;
    }

    /**
     * Asks the model for the agent's next turn, once the turns asked for before it are done. Several things prompt
     * the agent on their own: players, timers, events, a goal, other bots. Taken at once, two turns were written
     * from the same conversation without knowing of each other, and the older one was thrown away when it was
     * done. In order, each is written with the one before it in the conversation, and all of them are used.
     * @param {() => boolean} answered - asked when the turn comes up: true if it is not needed any more.
     * @returns {Promise<{response: string, player_inputs: number, stopped: boolean} | null>} null if it was not
     *   needed. player_inputs is how often players had spoken when the model was asked, to tell later whether one
     *   spoke since. stopped if a player typed !stop while the model was writing.
     */
    takeTurn(answered = () => false, options = {}) {
        const turn = this.turns.then(async () => {
            if (answered()) return null;
            this.flushBotMessages();
            const history = this.history.getHistory();
            const player_inputs = this.player_inputs;
            const player_stops = this.player_stops;
            this.answered_message = this.messages_added;
            this.prompting++;
            const prompt_number = ++this.prompts_started;
            try {
                let response = await this.prompter.promptConvo(history, options);
                // The chat model answers what is only talk. Where its answer would start work, that work is
                // planned by the model that does the work instead: which block, which way round, how many, is
                // where the smaller model goes wrong, and a wrong start is paid for through the whole job
                if (settings.work_model_plans && !options.talk && this.prompter.splitsWork?.() && this._startsWork(response)) {
                    console.log('The answer starts work: asking the work model for it.');
                    response = await this.prompter.promptConvo(history, { ...options, work: true });
                }
                this.prompts_finished = Math.max(this.prompts_finished, prompt_number);
                return { response, player_inputs, stopped: this.player_stops !== player_stops };
            } finally {
                this.prompting--;
            }
        });
        // the next turn waits for this one whether it failed or not
        this.turns = turn.catch(() => {});
        return turn;
    }

    /**
     * Runs the commands of one response in order, until one does not do what it was for, something interrupts the
     * agent or a player speaks: the commands after that were written for a state of things that no longer holds.
     * @param {string} source - who the response answers.
     * @param {Object[]} commands - from parseCommandBlocks, the first without an error.
     * @param {string} pre_message - what the agent said before the commands.
     * @param {{self_prompt: boolean, checkInterrupt: () => boolean, player_inputs: number}} state - of the turn.
     * @returns {Promise<{report: string, ended: boolean}>} report is what the model is told: one command's output
     *   as it is, several numbered, with the ones that were not run and why. ended when the commands were
     *   interrupted, and whatever interrupted them goes on from here.
     */
    async runCommands(source, commands, pre_message, { self_prompt, checkInterrupt, player_inputs, from_player = false }) {
        let work_changes = this.work_changes;
        const max = maxChainedCommands();
        const label = (i) => `[${i + 1}/${commands.length}] ${commands[i].commandName ? commands[i].commandName.substring(1) : 'unreadable command'}`;
        const outputs = [];
        let stopped = null; // why the commands after the last one run were not
        let ended = false;
        let i = 0;
        for (; i < commands.length; i++) {
            const command = commands[i];
            if (i >= max) {
                stopped = `at most ${max} commands are run from one response`;
                break;
            }
            if (command.error) {
                outputs.push(`${label(i)}: ${command.error}`);
                stopped = 'the command before could not be read';
                i++;
                break;
            }
            if (i > 0 && (this.player_inputs !== player_inputs || this.player_messages.length > 0)) {
                // the rest still holds if the player only wanted a word: it is dropped when their answer
                // started, stopped or replaced work, or when chat is not kept apart from work
                const answered = settings.talk_while_working && await this.playersAnswered(from_player ? 1 : 0);
                if (!answered || this.work_changes !== work_changes) {
                    stopped = answered ? 'a player spoke in the meantime and what you are doing changed' : 'a player spoke in the meantime';
                    break;
                }
                player_inputs = this.player_inputs;
            }
            if (i > 0 && checkInterrupt()) {
                ended = true;
                break;
            }
            // the action manager takes actions that start within a few milliseconds of each other for a loop that
            // got out of hand. Commands that are done at once, like equipping an item, would look like one
            if (i > 0) await new Promise(resolve => setTimeout(resolve, 50));

            // a look at the world, which the end of a goal with a condition wants to have had
            if (!isAction(command.commandName) && !['!goal', '!endGoal', '!nextStep', '!replan', '!stop', '!saveSkill', '!forgetSkill', '!postJobs', '!takeJob', '!finishJob', '!dropJob', '!messageBot'].includes(command.commandName))
                this.intent?.noteLook();
            if (from_player && (isAction(command.commandName) || ['!goal', '!endGoal', '!stop'].includes(command.commandName))) {
                this.work_changes++;
                work_changes = this.work_changes; // its own commands are not what stops this response
            }
            this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command.commandName));
            this.routeResponse(source, i === 0 ? pre_message : '', command);

            const { output, ok } = await executeCommandChecked(this, command);
            console.log('Agent executed:', command.commandName, 'and got:', output);

            if (!output) {
                // an action that reports nothing was interrupted, and what interrupted it prompts the agent itself
                ended = true;
                break;
            }
            outputs.push(commands.length > 1 ? `${label(i)}: ${output.trim()}` : output);
            if (!ok && i < commands.length - 1) {
                stopped = 'the command before did not succeed';
                i++;
                break;
            }
        }

        let report = outputs.join('\n');
        if (i < commands.length && outputs.length > 0) {
            const rest = commands.slice(i).map((_, j) => label(i + j)).join(', ');
            report += `\nNot run: ${rest}, because ${ended ? 'you were interrupted' : stopped}. Decide again what to do from how things stand now.`;
        }
        return { report, ended };
    }

    /**
     * Runs a command a player gave directly, typed in chat or picked in the MindServer page, without asking the model.
     * @param {string} source - who gave it.
     * @param {Object} command - from parseLegacyCommand or buildCommand.
     * @param {string} message - what they wrote, if they typed it. Defaults to a newAction's prompt.
     * @returns {Promise<string | undefined>} what the command reported.
     */
    async runUserCommand(source, command, message = null) {
        this.player_inputs++;
        if (command.error) {
            this.routeResponse(source, command.error);
            return command.error;
        }
        this.routeResponse(source, `*${source} used ${command.commandName.substring(1)}*`);
        // the model does not see a command someone else runs on it. It is told with its next prompt, in the recent
        // behaviors log, or it would not know why it is standing still or has stopped talking
        this.bot.modes.behavior_log += `${source} ran the command ${formatCommand(command)} on you.\n`;
        // a chain of commands that is running must not go on over what the player just ordered
        if (isAction(command.commandName) || ['!goal', '!endGoal', '!stop'].includes(command.commandName))
            this.work_changes++;
        if (command.commandName === '!stop')
            this.player_stops++;
        if (command.commandName === '!newAction') {
            // the model only sees this one of the commands a player gives, since it writes the code from it
            await this.history.add(source, message ?? command.params.prompt);
        }
        const result = await executeCommand(this, command);
        if (result)
            this.routeResponse(source, result);
        return result;
    }

    /**
     * Says what the bot answered in the game chat.
     * @param {string} to_player - who it answers. Not used: every answer goes to open chat.
     * @param {string} message - what the bot said.
     * @param {Object} command - the command it used, if any, shown after the message as settings.show_command_syntax says.
     */
    async routeResponse(to_player, message, command=null) {
        if (this.shut_up) return;
        let command_text = '';
        if (command && settings.show_command_syntax === 'full')
            command_text = `*${formatCommand(command)}*`;
        else if (command && settings.show_command_syntax === 'shortened')
            command_text = `*used ${command.commandName.substring(1)}*`;

        // the same thing said again within a minute, as an apology given after each command, is said once
        if (message && settings.talk_while_working) {
            const now = Date.now();
            this.said_lately = (this.said_lately ?? []).filter(said => now - said.at < 60000);
            if (this.said_lately.some(said => nearlySame(said.text, message))) message = '';
            else this.said_lately.push({ at: now, text: message });
        }
        if (message || command_text)
            this.openChat(message, command_text);
    }

    /**
     * Says something in the game chat.
     * @param {string} message - translated to the chat language.
     * @param {string} untranslated - added after the message as it is, like the command used.
     */
    async openChat(message, untranslated='') {
        let to_translate = message;
        message = [(await handleTranslation(to_translate)).trim(), untranslated].filter(s => s).join(' ');
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
            sendOutputToServer(this.name, message);
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {
                const limit = settings.max_ingame_chat_chars;
                this.bot.chat(message.length > limit && limit > 0 ? message.substring(0, limit - 3) + '...' : message);
            }
                sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.actions.cancelResume();
            this.actions.stop();
        });
        // what the bot was doing in the seconds before it died, written to the log with its name: where it
        // was, what was running, what its controls were set to and what its modes last said. The log's other
        // lines carry no name, so a death could not be laid at any mode's door
        const box = [];
        const boxed = setInterval(() => {
            const bot = this.bot;
            if (!bot?.entity) return;
            const p = bot.entity.position, v = bot.entity.velocity;
            const keys = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].filter(key => bot.controlState?.[key]).map(key => key[0] === 's' ? key.substring(0, 2) : key[0]).join('');
            const feet = bot.blockAt(p)?.name ?? '?', under = bot.blockAt(p.offset(0, -1, 0))?.name ?? '?';
            box.push(`${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} v${v.x.toFixed(1)},${v.y.toFixed(1)},${v.z.toFixed(1)} ${bot.entity.onGround ? 'G' : 'a'} hp${Math.round(bot.health)} [${this.actions.currentActionLabel || 'idle'}] keys:${keys || '-'} ${bot.pathfinder?.isMoving?.() ? 'pf' : ''}${bot.targetDigBlock ? ' dig:' + bot.targetDigBlock.name : ''} on:${under} in:${feet} next:${bot.pathfinder?.nextStep?.() ?? ''}${bot._last_say ? ' say:' + bot._last_say : ''}`);
            bot._last_say = null;
            if (box.length > 40) box.shift();
        }, 250);
        this.bot.once('end', () => clearInterval(boxed));
        this.bot.on('death', () => {
            console.log(`DEATHBOX ${this.name}\n  ` + box.join('\n  '));
            box.length = 0;
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                let dimention = this.bot.game.dimension;
                this.handleMessage('system', `You died at position ${death_pos_text || "unknown"} in the ${dimention} dimension with the final message: '${message}'. Previous actions were stopped and you have respawned.`);
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                // one error in a mode or the self prompter ended this loop for good, and with it every mode
                try {
                    await this.update(start - last);
                } catch (err) {
                    console.error('Error in the agent update loop:', err);
                }
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        this.proactive?.update(delta);
        await this.alone?.update();
        this.reportBoard();
    }

    /**
     * Takes what a player said. The model is asked settings.listen_cooldown milliseconds after the first message,
     * with everything said in that time before it as one prompt, so that several messages in a row cost one
     * answer and not one each. A command a player typed (like !stop) is not held back, and with a cooldown of 0
     * nothing is.
     */
    gatherMessage(source, message) {
        const cooldown = settings.listen_cooldown ?? 1000;
        if (!(cooldown > 0) || containsLegacyCommand(message)) return this.handleMessage(source, message);
        this.player_messages.push({ source, message });
        this.player_message_timer ??= setTimeout(async () => {
            this.player_message_timer = null;
            const messages = this.player_messages.splice(0);
            const last = messages.pop();
            if (!last) return;
            try {
                // the earlier ones go into the history as they were said, and the last one is what gets answered
                for (const m of messages) await this.history.add(m.source, m.message);
                await this.handleMessage(last.source, last.message);
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }, cooldown);
    }

    /**
     * What this agent is doing, as other bots are told: 'acting' with the action's name, 'thinking' while the model
     * is writing its next turn, or 'idle', when nothing will prompt it again until something wakes it.
     * @returns {{status: string, action?: string}}
     */
    getStatus() {
        if (!this.isIdle()) return { status: 'acting', action: (this.actions.currentActionLabel || 'an action').replace(/^(action|mode):/, '') };
        if (this.prompting > 0) return { status: 'thinking' };
        if (this.self_prompter.isActive()) return { status: 'acting', action: 'its goal' };
        return { status: 'idle' };
    }

    /**
     * Takes a message another bot sent with !messageBot. Without interrupt it waits for this agent's next prompt and
     * wakes nothing. With interrupt the agent is prompted with it, after a short wait in which more of them are
     * gathered into the one prompt. Whatever the agent is doing goes on until it decides otherwise.
     *
     * One bot can not keep waking another: its interrupt is refused, and the message waits like any other, until
     * this agent has taken a turn since that bot's last interrupt, and until the cooldown since it has passed
     * (settings.bot_interrupt_cooldown_secs, 30 by default). The cooldown is what slows two bots that answer each
     * other's interrupts with interrupts. An interrupt refused for the cooldown is not lost: the agent is woken
     * with the message when the cooldown is over, if it has not read it by then. Without that an idle bot never
     * saw the "go ahead" its partner sent right after a first message.
     * An agent that was told to be quiet (stfu) takes no interrupt at all, until a player speaks to it again.
     * @returns {{status: string, action?: string, refused?: string, wait?: number}} what the agent was doing, for
     *   the sender, and for an interrupt that was refused why: 'quiet', 'turn' or 'cooldown', with the seconds
     *   left of the cooldown, after which the agent is woken with the message.
     */
    receiveBotMessage(from, message, interrupt) {
        const state = this.getStatus();
        if (interrupt && this.shut_up) {
            state.refused = 'quiet';
        } else if (interrupt) {
            const last = this.bot_interrupted_by[from];
            const cooldown = (settings.bot_interrupt_cooldown_secs ?? 30) * 1000;
            if (last && !(last.after !== null && this.prompts_finished > last.after)) {
                state.refused = 'turn';
            } else if (last && Date.now() - last.at < cooldown) {
                state.refused = 'cooldown';
                state.wait = Math.ceil((cooldown - (Date.now() - last.at)) / 1000);
            }
        }
        if (!interrupt || state.refused) {
            const waiting = { from, message };
            this.bot_messages.push(waiting);
            if (state.refused === 'cooldown') {
                const timer = setTimeout(() => {
                    // still unread: nothing prompted the agent meanwhile
                    const at = this.bot_messages.indexOf(waiting);
                    if (at < 0 || this.shut_up) return;
                    this.bot_messages.splice(at, 1);
                    this.receiveBotMessage(from, message, true);
                }, state.wait * 1000);
                timer.unref?.();
            }
            return state;
        }
        this.bot_interrupted_by[from] = { at: Date.now(), after: null };
        this.bot_interrupts.push({ from, message });
        this.bot_interrupt_timer ??= setTimeout(() => {
            this.bot_interrupt_timer = null;
            const interrupts = this.bot_interrupts.splice(0);
            // from here on a prompt that starts has these in it
            for (const m of interrupts) if (this.bot_interrupted_by[m.from]) this.bot_interrupted_by[m.from].after = this.prompts_started;
            if (interrupts.length === 0) return;
            if (this.shut_up) {
                // told to be quiet while these were being gathered: they wait like any other message
                this.bot_messages.push(...interrupts);
                return;
            }
            // what was waiting for the next prompt came first, so it is given first, in the same message
            const waiting = this.waitingBotMessages();
            const lines = interrupts.map(m => `Interrupting message from bot ${m.from}: "${m.message}"`);
            if (waiting) lines.unshift(waiting);
            lines.push('Your reply text is not sent to a bot. To answer one, use the messageBot command.');
            this.handleMessage('system', lines.join('\n'));
        }, 2000);
        return state;
    }

    /**
     * Starts a timer that prompts the agent with its message when it runs out. At most three run at once.
     * @returns {{error?: string, running: {message: string, left: number}[]}} the timers that are running, with the
     *   seconds each has left, and why this one was not started if it was not.
     */
    setTimer(seconds, message) {
        const running = () => this.timers.map(t => ({ message: t.message, left: Math.max(0, Math.ceil((t.at + t.seconds * 1000 - Date.now()) / 1000)) }));
        if (this.timers.length >= 3) return { error: 'Three timers are running already, which is the most there can be.', running: running() };
        this.startTimer({ seconds, message, at: Date.now() });
        this.history.save();
        return { running: running() };
    }

    /**
     * Runs a timer from the time it was set at, which may be before a restart. One whose time ran out while the
     * agent was down goes off a few seconds after it is back, and says how late it is.
     * @param {{seconds: number, message: string, at: number}} timer
     */
    startTimer(timer) {
        const left = timer.at + timer.seconds * 1000 - Date.now();
        timer.handle = setTimeout(() => {
            this.timers = this.timers.filter(t => t !== timer);
            if (this.shut_up) {
                this.history.save();
                return;
            }
            const late = left < 0 ? ` (it ran out ${Math.round(-left / 1000)} seconds ago, while you were restarting)` : '';
            this.handleMessage('system', `Timer completed after ${timer.seconds} seconds${late} with message: "${timer.message}"`);
        }, left < 0 ? 5000 : left);
        this.timers.push(timer);
    }

    /** Starts the timers that were running when the agent's memory was last saved. */
    restoreTimers(saved) {
        for (const { seconds, message, at } of saved.slice(0, 3)) {
            if (Number.isFinite(seconds) && Number.isFinite(at) && typeof message === 'string')
                this.startTimer({ seconds, message, at });
        }
        console.log(`Restored ${this.timers.length} timer(s) from memory.`);
    }

    /**
     * The program holds the messages between this agent and another bot, or has stopped holding them. The model is
     * told with its next prompt, and nothing is prompted for it: a prompt is what the hold is there to save.
     */
    noteExchangeHeld(other, seconds) {
        const text = seconds > 0
            ? `You and ${other} have been messaging back and forth without anything coming of it. For the next ${Math.round(seconds / 60)} minutes messages between the two of you wake nobody. Get on with your own work. This ends early when a player speaks to either of you or either of you gets something done.`
            : `Messages between you and ${other} are let through again.`;
        this.bot.modes.behavior_log += text + '\n';
    }

    /**
     * What this agent is doing, for the board the other bots are shown: its goal and step, the action that runs
     * with the places its params name, and where it stands.
     */
    boardState() {
        const intent = this.intent?.current;
        const hand = this.intent?.stepInHand?.();
        const active = this.self_prompter?.isActive();
        const command = this.current_command;
        const position = this.bot?.entity?.position;
        return {
            goal: active ? (intent?.goal ?? this.self_prompter.prompt ?? '') : '',
            step: active && hand ? hand.step.text ?? '' : '',
            action: command ? command.name : '',
            position: position ? [Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)] : null,
            claims: command ? claimsOf(command.params) : [],
        };
    }

    /** Sends the board state to the MindServer when it is not what was sent last. Walking a few blocks is no change. */
    reportBoard() {
        if (!this.bot?.entity) return;
        const state = this.boardState();
        const last = this.board_sent;
        const moved = !last?.position || !state.position || state.position.some((value, i) => Math.abs(value - last.position[i]) >= 8);
        const same = last && !moved && JSON.stringify({ ...state, position: null }) === JSON.stringify({ ...last, position: null });
        if (same) return;
        this.board_sent = state;
        serverProxy.reportBoard(state);
    }

    /**
     * A line of open chat with other bots in the game: answered if the MindServer chooses this agent, else kept as
     * something overheard, which costs no request.
     */
    async routeOpenChat(username, message) {
        if (!message || username === this.name) return;
        if (serverProxy.isOtherAgent(username)) {
            // what another bot says is not for this one, unless this one waits its turn behind it
            for (const said of this.turn_waits) said(username, message);
            return;
        }
        if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
        if (this.ignore_messages?.some(m => message.startsWith(m))) return;
        const nicknames = this.prompter?.profile?.nicknames ?? [];
        const routed = await serverProxy.routeChat(username, message, { nicknames, ...this.chatReport(username) });
        // without the MindServer's word only a line that names this agent is surely for it
        const answer = routed ? routed.answer : mentions(message, [this.name, ...nicknames]);
        if (answer) {
            if (routed?.after.length > 0) await this.waitTurn(routed.after);
            return this.respondFunc(username, message);
        }
        this.heard.push({ from: username, message });
        if (this.heard.length > 20) this.heard.splice(0, this.heard.length - 20);
    }

    /**
     * A line meant for several bots is answered by one after the other, as people asked together do: answering at
     * the same moment, two bots took the same half of a job. Waits until the bots before this one have spoken, and
     * keeps what they said for the prompt. A bot that says nothing is not waited for longer than ten seconds.
     * @param {string[]} before - the bots that answer before this one.
     */
    async waitTurn(before) {
        const spoken = new Set();
        const said = (name, message) => {
            // what a third bot says meanwhile is not the answer waited for, nor is a message to a bot shown in
            // chat: that one arrives by itself
            if (!before.includes(name) || message.startsWith('@')) return;
            spoken.add(name);
            this.heard.push({ from: name, message });
        };
        this.turn_waits.add(said);
        const until = Date.now() + Math.min(before.length, 3) * TURN_WAIT_MS;
        while (spoken.size < before.length && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 200));
        // what it sent with its answer, a message to this bot among it, is given a moment to arrive
        if (spoken.size) await new Promise(resolve => setTimeout(resolve, 1000));
        this.turn_waits.delete(said);
    }

    /** What this agent knows about a speaker that the choice of who answers goes by: see route() in mindcraft/router.js. */
    chatReport(username) {
        const spoken = this.spoken_to_at[username];
        const report = { distance: null, looked_at: false, idle: this.getStatus().status === 'idle', spoke_ago_ms: spoken ? Date.now() - spoken : null };
        const entity = this.bot.players?.[username]?.entity;
        const self = this.bot.entity?.position;
        if (!entity?.position || !self) return report;
        const eye = entity.position.offset(0, entity.eyeHeight ?? 1.62, 0);
        const to = self.offset(0, 1, 0).minus(eye);
        report.distance = Math.round(to.norm() * 10) / 10;
        // yaw 0 is north and grows to the west; pitch is up when positive
        const yaw = entity.yaw ?? 0, pitch = entity.pitch ?? 0;
        const look = { x: -Math.sin(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: -Math.cos(yaw) * Math.cos(pitch) };
        const cos = (to.x * look.x + to.y * look.y + to.z * look.z) / (to.norm() || 1);
        // within about fifteen degrees of where the player looks, and close enough to be what they look at
        report.looked_at = report.distance <= 32 && cos > 0.966;
        return report;
    }

    /** Takes the messages that waited for the next prompt, as one line of text. Empty if there are none. */
    waitingBotMessages() {
        if (this.bot_messages.length === 0) return '';
        // a long backlog is cut to its newest ten
        const all = this.bot_messages.splice(0);
        const messages = all.slice(-10);
        const earlier = all.length - messages.length;
        return 'Messages from other bots since your last turn' + (earlier ? ` (the newest ${messages.length}, ${earlier} earlier not shown)` : '') + ': '
            + messages.map(m => `${m.from}: "${m.message}"`).join(', ');
    }

    /** Puts the messages that waited for the next prompt into the history, as one system message. */
    flushBotMessages() {
        const waiting = this.waitingBotMessages();
        if (waiting) this.history.add('system', waiting);
        if (this.heard?.length > 0) {
            const lines = this.heard.splice(0).slice(-10);
            this.history.add('system', 'Said in open chat since your last turn, to others and not to you (no answer is owed): '
                + lines.map(line => `${line.from}: "${line.message}"`).join(', '));
        }
    }

    isIdle() {
        // an action that is waiting for another to stop is about to run: the gap between the two is not idleness
        return !this.actions.executing && !this.actions.waiting;
    }
    

    cleanKill(msg='Killing agent process...', code=1) {
        this.history.add('system', msg);
        this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
        this.history.save();
        process.exit(code);
    }
}
