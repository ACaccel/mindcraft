// Stops a goal that is still worked on when every human player has been off the server for a while, and takes it
// up again when one is back. Work nobody is there to see costs model requests for as long as it lasts.

import settings from './settings.js';
import { serverProxy } from './mindserver_proxy.js';

const JOIN_GRACE_MS = 10000; // the list of players is not complete right after the spawn

/** The players on the server that are people: not this agent and not another bot. */
export function humansOnline(agent) {
    const bot = agent.bot;
    return Object.keys(bot?.players ?? {})
        .filter(name => name !== bot.username && name !== agent.name && !serverProxy.isOtherAgent(name));
}

export class AloneWatch {
    constructor(agent, now = () => Date.now()) {
        this.agent = agent;
        this.now = now;
        this.limit_ms = Math.max(0, Number(settings.pause_when_alone_secs) || 0) * 1000; // 0 never pauses
        this.started_at = now();
        this.alone_since = null;
        this.working = false; // an update that is still stopping or starting the goal
    }

    humans() {
        return humansOnline(this.agent);
    }

    /** Whether a goal waits for a player. Kept with the intent where there is one, so that it outlives a restart. */
    get waiting() {
        return this.agent.intent ? !!this.agent.intent.waiting_for_players : !!this._waiting;
    }

    set waiting(value) {
        if (this.agent.intent) {
            this.agent.intent.waiting_for_players = value;
            this.agent.intent.save();
        }
        else this._waiting = value;
    }

    async update() {
        if (this.limit_ms === 0 || this.working || this.now() - this.started_at < JOIN_GRACE_MS) return;
        const agent = this.agent;
        const humans = this.humans();
        this.working = true;
        try {
            if (humans.length > 0) {
                this.alone_since = null;
                if (!this.waiting) return;
                this.waiting = false;
                // a goal that was ended or replaced in the meantime is not brought back
                if (!agent.self_prompter.isStopped() || !(agent.intent ? agent.intent.current : agent.self_prompter.prompt)) return;
                console.log(`${humans[0]} is online, taking up the goal that was paused.`);
                await agent.history.add('system', `${humans.join(', ')} is online again. The goal that was paused while nobody was there goes on.`);
                agent.self_prompter.start('');
                return;
            }
            this.alone_since ??= this.now();
            if (this.now() - this.alone_since < this.limit_ms || !agent.self_prompter.isActive()) return;
            const minutes = Math.round(this.limit_ms / 60000);
            console.log(`No player has been online for ${minutes} minute(s), pausing the goal.`);
            // a goal the agent gave itself when idle is not worth keeping for later
            const own = !!agent.self_prompter.budget;
            await agent.self_prompter.stop();
            if (own) agent.intent?.finish();
            else this.waiting = true;
            await agent.history.add('system', own
                ? `Every player has been offline for ${minutes} minute(s), and the goal you gave yourself has ended.`
                : `Every player has been offline for ${minutes} minute(s). Your goal '${agent.self_prompter.prompt}' is paused and goes on by itself when a player is online again.`);
            await agent.history.save();
        } finally {
            this.working = false;
        }
    }
}
