const STOPPED = 0
const ACTIVE = 1
export class SelfPrompter {
    constructor(agent) {
        this.agent = agent;
        this.state = STOPPED;
        this.loop_active = false;
        this.interrupt = false;
        this.prompt = '';
        this.idle_time = 0;
        this.cooldown = 2000;
        this.budget = null; // {max_minutes, max_prompts} of a goal the agent set itself unasked
    }

    /**
     * @param {string} prompt - the goal. Empty takes up the last one.
     * @param {{max_minutes: number, max_prompts: number} | null} budget - ends the goal when either runs out.
     */
    start(prompt, budget = null, details = {}) {
        console.log('Self-prompting started.');
        const intent = this.agent.intent;
        if (!prompt) {
            // no goal named: the one that was stopped is taken up where it is
            prompt = intent?.current?.goal || this.prompt;
            if (!prompt)
                return 'No prompt specified. Ignoring request.';
        }
        // a budgeted goal that rewords itself keeps its budget, or it could go on for ever. Once a player has said
        // something the new goal may be theirs, and has none
        const carried = !budget && this.state === ACTIVE && this.budget && this.budget_inputs === this.agent.player_inputs;
        if (!carried) {
            this.budget = budget;
            this.budget_started = Date.now();
            this.budget_prompts = 0;
            this.budget_inputs = this.agent.player_inputs;
        }
        this.state = ACTIVE;
        this.prompt = prompt;
        if (intent) intent.begin({ goal: prompt, ...details, budgeted: !!this.budget });
        this.startLoop();
    }

    /** What the loop tells the model each round: the goal, and with a kept intent the step in hand. */
    roundMessage() {
        const intent = this.agent.intent;
        if (!intent?.current)
            return `You are self-prompting with the goal: '${this.prompt}'. Your next response MUST end with a command block. Respond:`;
        let msg = '';
        if (intent.interrupted_by) {
            // people say when they turn back to their work, and then do
            msg += `${intent.interrupted_by} spoke to you while you were working. If what they said is not answered yet, answer it first, in a line. Then say in a few words that you are going back to your work, and go on where you were. `;
            intent.interrupted_by = null;
        }
        msg += intent.repeatWarning();
        const hand = intent.stepInHand();
        msg += `You are working on your goal: '${this.prompt}'. `;
        if (hand)
            msg += `The step in hand is ${hand.index + 1}: ${hand.step.text}. Work on that step only. When it is done, use nextStep; when the plan no longer fits what you found, use replan. `;
        else if (intent.current.steps.length > 0)
            msg += `Every step is done. Check that the goal is reached${intent.current.done_when ? ` (${intent.current.done_when})` : ''}: end it with endGoal, or use replan if more is needed. `;
        else
            msg += `It has no steps yet. If it takes more than two or three actions, use replan to write its steps first. `;
        return msg + 'Your next response MUST end with a command block. Respond:';
    }

    budgetSpent() {
        if (!this.budget) return false;
        return this.budget_prompts >= this.budget.max_prompts
            || Date.now() - this.budget_started >= this.budget.max_minutes * 60000;
    }

    async endOnBudget() {
        console.log('The time for this goal is up, stopping self-prompting.');
        this.state = STOPPED;
        this.agent.intent?.finish();
        await this.agent.history.add('system', `The time you gave yourself for the goal '${this.prompt}' is up, and the goal has ended.`);
        await this.agent.history.save();
    }

    isActive() {
        return this.state === ACTIVE;
    }

    isStopped() {
        return this.state === STOPPED;
    }

    async handleLoad(prompt, state, budgeted = false) {
        // a budgeted goal was the agent's own idea, and what was left of its budget is not saved
        if (budgeted) {
            state = STOPPED;
            prompt = '';
        }
        // anything but active is stopped: a memory saved by an older version may hold a paused state, which is gone
        if (state !== ACTIVE)
            state = STOPPED;
        this.state = state;
        this.prompt = prompt;
        if (state === ACTIVE && !prompt)
            throw new Error('No prompt loaded when self-prompting is active');
        if (state === ACTIVE) {
            await this.start(prompt);
        }
    }

    async startLoop() {
        if (this.loop_active) {
            console.warn('Self-prompt loop is already active. Ignoring request.');
            return;
        }
        console.log('starting self-prompt loop')
        this.loop_active = true;
        let no_command_count = 0;
        const MAX_NO_COMMAND = 3;
        while (!this.interrupt) {
            if (this.state === ACTIVE && this.budgetSpent()) {
                await this.endOnBudget();
                break;
            }
            const msg = this.roundMessage();

            const prompts_before = this.agent.prompts_started;
            const max_responses = this.budget ? this.budget.max_prompts - this.budget_prompts : -1;
            let used_command = await this.agent.handleMessage('system', msg, max_responses);
            if (this.budget) {
                // one message can take many prompts, one for each command it leads to
                this.budget_prompts += this.agent.prompts_started - prompts_before;
                if (this.state === ACTIVE && this.budgetSpent()) {
                    await this.endOnBudget();
                    break;
                }
            }
            if (!used_command) {
                no_command_count++;
                if (no_command_count >= MAX_NO_COMMAND) {
                    let out = `Agent did not use command in the last ${MAX_NO_COMMAND} auto-prompts. Stopping auto-prompting.`;
                    this.agent.openChat(out);
                    console.warn(out);
                    this.state = STOPPED;
                    break;
                }
            }
            else {
                no_command_count = 0;
                await new Promise(r => setTimeout(r, this.cooldown));
            }
        }
        console.log('self prompt loop stopped')
        this.loop_active = false;
        this.interrupt = false;
    }

    update(delta) {
        // automatically restarts loop
        if (this.state === ACTIVE && !this.loop_active && !this.interrupt) {
            if (this.agent.isIdle())
                this.idle_time += delta;
            else
                this.idle_time = 0;

            if (this.idle_time >= this.cooldown) {
                console.log('Restarting self-prompting...');
                this.startLoop();
                this.idle_time = 0;
            }
        }
        else {
            this.idle_time = 0;
        }
    }

    async stopLoop() {
        // you can call this without await if you don't need to wait for it to finish
        if (this.interrupt)
            return;
        console.log('stopping self-prompt loop')
        this.interrupt = true;
        while (this.loop_active) {
            await new Promise(r => setTimeout(r, 500));
        }
        this.interrupt = false;
    }

    async stop(stop_action=true) {
        this.interrupt = true;
        if (stop_action)
            await this.agent.actions.stop();
        this.stopLoop();
        this.state = STOPPED;
    }

    shouldInterrupt(is_self_prompt) { // to be called from handleMessage
        return is_self_prompt && this.state === ACTIVE && (this.interrupt || this.budgetSpent());
    }

    handleUserPromptedCmd(is_self_prompt, is_action) {
        // if a user messages and the bot responds with an action, stop the self-prompt loop
        if (!is_self_prompt && is_action) {
            this.stopLoop();
            // this stops it from responding from the handlemessage loop and the self-prompt loop at the same time
        }
    }
}