import { Server } from 'socket.io';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import * as mindcraft from './mindcraft.js';
import { readFileSync } from 'fs';
import { profileDefaults } from '../utils/profiles.js';
import { startFirehose, resumeFirehose, firehoseInfo, logEvent, firehosePage, savedFirehosePage } from './firehose.js';
import * as sessions from './sessions.js';
import { historyPage, historyLength } from './bot_history.js';
import { ChatRouter } from './router.js';
import { Board } from './board.js';
import { ExchangeGuard, readVerdict } from './exchange.js';
import { UsageWatch, fillUsageNotice } from './usage_watch.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Mindserver is:
// - central hub for communication between all agent processes
// - api to control from other languages and remote users 
// - host for webapp

let io;
let server;
const agent_connections = {};
const agent_listeners = [];

const settings_spec = JSON.parse(readFileSync(path.join(__dirname, 'public/settings_spec.json'), 'utf8'));

// What bots have sent each other with !messageBot, by group: '*' is the group of all bots, and two names joined
// with '|' in alphabetical order is what those two sent each other alone. In memory only.
const bot_messages = {};
// what each bot is doing and the jobs bots post for each other, sent to every agent when it changes
let board = new Board();
let board_timer = null;
function boardChanged() {
    // several changes in one moment, as when every bot reports at once, go out as one
    board_timer ??= setTimeout(() => {
        board_timer = null;
        const snapshot = board.snapshot();
        for (const agent of Object.values(agent_connections)) if (agent.socket && agent.in_game) agent.socket.emit('board', snapshot);
    }, 200);
}
/** Forgets what the bots that are gone were doing among themselves: for another session, or the end of the server. */
function resetBotsState() {
    clearTimeout(board_timer);
    board_timer = null;
    board = new Board();
    exchange_guard = new ExchangeGuard();
    event_claims.clear();
}
/** Tells a bot something as a bot message that waits for its next prompt. */
function tellBot(to, from, message) {
    const agent = agent_connections[to];
    if (agent?.socket && agent.in_game) agent.socket.emit('bot-message', from, message, false, () => {});
}

// bots that message each other without anything coming of it: see exchange.js
let exchange_guard = new ExchangeGuard();
/** Has the bot that sent the message read a suspicious exchange, and holds the two bots' messages if it is a loop. */
function judgeExchange(from, to, judge) {
    const sender = agent_connections[from];
    const guard = exchange_guard;
    const done = (answer) => {
        // the session these bots were of has ended meanwhile
        if (exchange_guard !== guard) return;
        const { loop, settled } = readVerdict(answer);
        // a run with several bots holds the sender's messages with each of them
        const ring = judge.ring ? exchange_guard.verdictRing(from, loop, judge.epoch) : null;
        const seconds = ring ? ring.seconds : exchange_guard.verdict(from, to, loop, settled, judge.epoch);
        const others = ring ? ring.others : [to];
        console.log(`Exchange between ${from} and ${(judge.ring ?? [to]).join(', ')} read as ${loop ? 'a loop' : 'talk'}${settled ? `: ${settled}` : ''}`);
        if (!seconds) return;
        for (const other of others) {
            for (const [name, partner] of [[from, other], [other, from]]) {
                const agent = agent_connections[name];
                if (agent?.socket && agent.in_game) agent.socket.emit('exchange-held', { with: partner, seconds });
            }
        }
        const notice = sender?.settings?.bot_exchange?.notice;
        if (notice && sender?.socket && sender.in_game) {
            sender.socket.emit('say', String(notice).replaceAll('$A', () => from).replaceAll('$B', () => others.join(', ')).replaceAll('$MINUTES', () => String(Math.round(seconds / 60))));
        }
    };
    // without an answer the exchange goes on: it is not stopped on a reading that did not happen
    if (!sender?.socket || !sender.in_game) return done('TALK');
    sender.socket.timeout(90000).emit('judge-exchange', { with: to, transcript: judge.transcript, settled: judge.settled }, (err, answer) => done(err ? 'TALK' : answer));
}
/** A bot did something or was spoken to by a player: the bots whose messages with it were held are told they no longer are. */
function exchangeProgress(name) {
    for (const other of exchange_guard.progress(name)) {
        for (const [a, b] of [[name, other], [other, name]]) {
            const agent = agent_connections[a];
            if (agent?.socket && agent.in_game) agent.socket.emit('exchange-held', { with: b, seconds: 0 });
        }
    }
}

const event_claims = new Map(); // what every bot saw at once -> when one of them claimed the reaction to it
const MAX_EVENT_CLAIMS = 200;

// who answers a line of open chat that several bots heard
const inGame = () => Object.keys(agent_connections).filter(name => agent_connections[name].in_game && agent_connections[name].socket);
const chat_router = new ChatRouter({
    expected: () => inGame().length,
    onRouted: (speaker, text, decided, heard_by) => console.log(`Chat from ${speaker} heard by ${heard_by.join(', ')}: ${decided.names.join(', ') || 'nobody'} answers (${decided.rule}).`),
});
const messageGroup = (from, target) => target === '*' ? '*' : [from, target].sort().join('|');

// The session: the agents and all they have on disk, saved under a name (see sessions.js). `name` is the save the
// work in progress belongs to, null until it is saved or one is loaded.
const session = { name: null, saved: null, world: null, autosave: false, busy: false };
const WAKE_MESSAGE = 'Your session was loaded from a save. Carry on from where you left off.';
const LOADED_NOTE = 'Your session was loaded from a save. Time has passed since your last turn, and the world may have changed.';
let autosave_ms = 30000;
let autosave_timer = null;
let agent_control = mindcraft; // what starts and stops agent processes. A test puts a stand-in here
const worldOf = (settings) => ({ host: settings?.host, port: settings?.port, minecraft_version: settings?.minecraft_version, auth: settings?.auth });
const sessionStatus = () => ({ name: session.name, saved: session.saved, autosave: session.autosave, busy: session.busy });

/** Saves all the agents as the session of this name. `world` is where they are, the first agent's server if not given. */
function saveSessionNow(name, world = null) {
    // connected: not stopped by hand. Not whether it is in the game this moment, which a restart or the MindServer
    // closing would get wrong
    const agents = Object.keys(agent_connections).map(agent => ({ name: agent, settings: agent_connections[agent].settings, connected: !agent_connections[agent].stopped }));
    world ??= agents.length ? worldOf(agents[0].settings) : session.world;
    const firehose = firehoseInfo();
    // a session that was not the one in use autosaves from here on, unless it was saved with autosave off
    const taken_up = name !== session.name;
    const autosave = taken_up ? savedAutosave(name) : session.autosave;
    const saved = sessions.saveSession({ name, agents, world, conversations: bot_messages, firehose: { file: firehose.file, id: firehose.id }, meta: { autosave } });
    Object.assign(session, { name, saved: saved.saved, world });
    if (taken_up) runAutosave(autosave);
    io?.emit('session-status', sessionStatus());
    return saved;
}

/** Whether a session autosaves: as it was last saved, and on for one that does not say or is not there yet. */
function savedAutosave(name) {
    try { return sessions.readSession(name, false)?.autosave ?? true; } catch { return true; }
}

/**
 * Loads a session in place of the agents there are: they are stopped, the saved folders, firehose and conversations
 * take the place of the working ones, and the session's agents are started from their saved settings and memory.
 * `world` overrides where they connect. With `copy` the session is first copied under a new name, and that copy
 * is the one loaded and saved to from then on. An agent that was stopped when the session was saved comes back
 * stopped: on the page, with no process until it is connected there. `note` is the user's own words to the bots
 * that start, read with their next prompt after the note that they were loaded. With `wake` the others are prompted to carry
 * on once they are in the game, and without it they wait to be spoken to.
 */
async function loadSessionNow(name, world = {}, copy = false, wake = false, note = '') {
    note = String(note ?? '').trim().slice(0, 2000);
    const loaded_note = note ? `${LOADED_NOTE}
Note from the user: ${note}` : LOADED_NOTE;
    sessions.readSession(name); // fails here if there is none, before anything is stopped
    const loaded = copy ? sessions.copySession(name, sessions.nextCopyName(name)) : name;
    await Promise.all(Object.keys(agent_connections).map(agent => agent_control.destroyAgentAndWait(agent)));
    for (const agent of Object.keys(agent_connections)) delete agent_connections[agent];
    resetBotsState();
    const restored = sessions.restoreSession(loaded);
    for (const group of Object.keys(bot_messages)) delete bot_messages[group];
    Object.assign(bot_messages, restored.conversations);
    resumeFirehose(firehoseInfo().file, sessions.sessionFirehose(loaded), restored.session.firehose_id);
    io?.emit('firehose-reset');
    const where = { ...restored.session.world };
    for (const key of ['host', 'port', 'minecraft_version', 'auth']) {
        if (world?.[key] !== undefined && world[key] !== null && world[key] !== '') where[key] = world[key];
    }
    Object.assign(session, { name: loaded, saved: restored.session.saved, world: where });
    runAutosave(restored.session.autosave ?? true); // on, unless the session was saved with it off
    const failed = [];
    for (const agent of restored.session.agents) {
        // from the settings it was saved with, not from its profile file: what was changed on the page is in them
        // and with its memory, but without a prompt: it comes back as it was and waits to be spoken to. (One that
        // was following a goal of its own takes it up again.) That it was loaded is in its recent behaviors log,
        // which it reads with its next prompt. A restart after this prompts it as any restart does
        const settings = { ...agent.settings, ...where };
        const connected = agent.connected ?? true;
        const result = await agent_control.createAgent(settings, { load_memory: true, init_message: wake && connected ? WAKE_MESSAGE : null, note: loaded_note, start: connected });
        if (!result?.success) failed.push(`${agent.name}: ${result?.error ?? 'did not start'}`);
        else if (!connected && agent_connections[agent.name]) agent_connections[agent.name].stopped = true;
    }
    agentsStatusUpdate();
    io?.emit('session-status', sessionStatus());
    return { name: loaded, failed };
}

/**
 * Ends the session: what is running is no longer tied to a save, and autosave goes off. With `save` it is saved a
 * last time first. With `remove` every agent is then stopped and taken off the page, and the firehose and the
 * conversations start again, so that what comes next begins with nothing. Without it the agents carry on as they
 * are, in the working folder, as an unsaved session.
 */
async function endSessionNow(save = true, remove = false) {
    const ended = session.name;
    if (!ended) throw new Error('There is no session to end.');
    if (save) saveSessionNow(ended, session.world);
    runAutosave(false); // stopped, not switched off: the session keeps the choice it was saved with
    if (remove) {
        await Promise.all(Object.keys(agent_connections).map(agent => agent_control.destroyAgentAndWait(agent)));
        for (const agent of Object.keys(agent_connections)) delete agent_connections[agent];
        resetBotsState();
        for (const group of Object.keys(bot_messages)) delete bot_messages[group];
        startFirehose(firehoseInfo().file);
        io?.emit('firehose-reset');
        agentsStatusUpdate();
    }
    Object.assign(session, { name: null, saved: null, world: null });
    io?.emit('session-status', sessionStatus());
    return { ended, saved: !!save, removed: !!remove };
}

/**
 * Switches autosave for the session in use, which keeps the choice: it is on for every session until it is
 * switched off for that one, and a session saved with it off loads with it off.
 */
function setAutosave(on) {
    runAutosave(on);
    if (!session.name || session.busy) return;
    try { saveSessionNow(session.name, session.world); }
    catch (err) { console.error(`Saving ${session.name} failed: ${err.message}`); }
}

/** While autosave is on, the session is saved over itself every half minute. This starts and stops that. */
function runAutosave(on) {
    session.autosave = !!on && !!session.name;
    clearInterval(autosave_timer);
    autosave_timer = null;
    if (session.autosave) {
        autosave_timer = setInterval(() => {
            if (session.busy || !session.name) return;
            try { saveSessionNow(session.name, session.world); }
            catch (err) { console.error(`Autosave of ${session.name} failed: ${err.message}`); }
        }, autosave_ms);
    }
    io?.emit('session-status', sessionStatus());
}

// The model requests of all agents in the last hour. In memory only: a restarted MindServer counts from nothing.
let usage_watch = new UsageWatch();

/** Counts a request of this agent, and has one agent in the game say so when a threshold of its settings is crossed. */
function noteModelRequest(name) {
    if (!agent_connections[name]) return;
    const notice = agent_connections[name].settings.usage_notice;
    const crossed = usage_watch.record(name, notice?.per_hour);
    if (!crossed) return;
    const text = fillUsageNotice(notice.text, crossed);
    console.log(`Usage notice (${crossed.threshold} requests an hour): ${text}`);
    const speaker = [agent_connections[name], ...Object.values(agent_connections)].find(agent => agent.in_game && agent.socket);
    speaker?.socket.emit('say', text);
}

class AgentConnection {
    constructor(settings) {
        this.socket = null;
        this.settings = settings;
        this.in_game = false;
        this.full_state = null;
        this.view_pending = false;
        // whether the page shows what it sees. starts as the setting says, and the page can switch it without a restart
        this.view_on = !!settings.render_bot_view;
    }
    setSettings(settings) {
        this.settings = settings;
        this.view_on = !!settings.render_bot_view;
    }
}

export function registerAgent(settings) {
    let agentConnection = new AgentConnection(settings);
    agent_connections[settings.profile.name] = agentConnection;
    if (io) agentsStatusUpdate();
}

export function logoutAgent(agentName) {
    if (agent_connections[agentName]) {
        agent_connections[agentName].in_game = false;
        agentsStatusUpdate();
    }
}

// Initialize the server
export function createMindServer(host_public = false, port = 8080, options = {}) {
    const app = express();
    server = http.createServer(app);
    io = new Server(server);
    // options: bots_dir and sessions_dir put the working copy and the saves somewhere else, autosave_ms is how
    // often autosave saves, and agent_control stands in for what starts and stops agent processes
    sessions.setDirs({ bots: options.bots_dir, sessions: options.sessions_dir });
    agent_control = options.agent_control ?? mindcraft;
    usage_watch = new UsageWatch();
    autosave_ms = options.autosave_ms ?? 30000;
    // a MindServer on another port than the usual one keeps a firehose file of its own
    startFirehose(path.join(sessions.dirs.bots, port === 8080 ? 'firehose.jsonl' : `firehose_${port}.jsonl`));

    // Serve static files
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    app.use(express.static(path.join(__dirname, 'public')));

    // Texture proxy: resolve item/block textures using minecraft-assets with version fallback
    app.get('/assets/item/:agent/:name.png', async (req, res) => {
        try {
            const agentName = req.params.agent;
            const rawName = req.params.name;
            const itemName = String(rawName).toLowerCase();
            const conn = agent_connections[agentName];
            const preferred = conn?.settings?.minecraft_version;
            const candidates = [];
            if (preferred && preferred !== 'auto') candidates.push(preferred);
            candidates.push('1.21.8');

            // Lazy import to avoid ESM/CJS conflicts
            const mod = await import('minecraft-assets');
            const mcAssetsFactory = mod.default || mod;

            for (const ver of candidates) {
                try {
                    const assets = mcAssetsFactory(ver);
                    // Prefer items path first, then blocks
                    const item = assets.items[itemName];
                    const block = assets.blocks[itemName];
                    const tex = assets.textureContent?.[itemName]?.texture
                        || (item ? assets.textureContent?.[itemName]?.texture : null)
                        || (block ? assets.textureContent?.[itemName]?.texture : null);
                    if (tex) {
                        // textureContent already provides a data URL in many versions
                        if (tex.startsWith('data:image')) {
                            const base64 = tex.split(',')[1];
                            const img = globalThis.Buffer.from(base64, 'base64');
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(img);
                        }
                    }
                    // If textureContent missing, try static path resolution inside package
                    // Helps with some strange blocks like Leaf Litter
                    const guessPaths = [];
                    const base = assets.directory;
                    guessPaths.push(path.join(base, 'items', `${itemName}.png`));
                    guessPaths.push(path.join(base, 'blocks', `${itemName}.png`));
                    for (const p of guessPaths) {
                        try {
                            const fsMod = await import('fs');
                            const buf = fsMod.readFileSync(p);
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(buf);
                        } catch { /* ignore */ }
                    }
                } catch { /* ignore */ }
            }
            // Not found, fallback svg
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(404).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">?</text></svg>');
        } catch (e) {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(500).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">!</text></svg>');
        }
    });

    // The game's own heart and food sprites, for the health and food rows
    const hud_sprites = {
        heart_container: 'heart/container.png', heart_full: 'heart/full.png', heart_half: 'heart/half.png',
        food_empty: 'food_empty.png', food_full: 'food_full.png', food_half: 'food_half.png',
    };
    app.get('/assets/hud/:name.png', async (req, res) => {
        const sprite = hud_sprites[req.params.name];
        if (!sprite) return res.status(404).end();
        try {
            const mod = await import('minecraft-assets');
            const assets = (mod.default || mod)('1.21.8');
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'max-age=86400');
            res.sendFile(path.join(assets.directory, 'gui', 'sprites', 'hud', sprite));
        } catch {
            res.status(404).end();
        }
    });

    // Socket.io connection handling
    io.on('connection', (socket) => {
        let curAgentName = null;
        let processName = null; // the agent whose process this is, known before it is in the game
        console.log('Client connected');

        agentsStatusUpdate(socket);
        socket.emit('session-status', sessionStatus());

        // ---- sessions ----
        // the saves there are, and the one in use: {sessions: [{name, saved, world, agents}], current: {name, saved, autosave}}
        socket.on('get-sessions', (callback) => {
            try { callback?.({ sessions: sessions.listSessions(), current: sessionStatus() }); }
            catch (err) { callback?.({ error: err.message }); }
        });

        // saves all the agents as {name, world}. A save of that name that is not the one in use is only written
        // over with overwrite: true, and is answered {exists: true} without
        socket.on('save-session', (options, callback) => {
            const { name, world, overwrite } = options ?? {};
            try {
                if (session.busy) throw new Error('A session is being saved or loaded.');
                if (!sessions.validName(name)) throw new Error('A name is letters, digits, _ . and -');
                if (sessions.sessionExists(name) && name !== session.name && !overwrite) return callback?.({ success: false, exists: true, error: `${name} exists.` });
                const saved = saveSessionNow(name, world);
                callback?.({ success: true, name, saved: saved.saved });
            } catch (err) {
                callback?.({ success: false, error: err.message });
            }
        });

        // loads {name, world, copy, wake, note} in place of the agents there are: see loadSessionNow
        socket.on('load-session', async (options, callback) => {
            const { name, world, copy = false, wake = false, note = '' } = options ?? {};
            if (session.busy) return callback?.({ success: false, error: 'A session is being saved or loaded.' });
            session.busy = true;
            try {
                const loaded = await loadSessionNow(name, world, copy, wake, note);
                callback?.({ success: true, ...loaded });
            } catch (err) {
                console.error(`Loading session ${name} failed:`, err);
                callback?.({ success: false, error: err.message });
            } finally {
                session.busy = false;
                io.emit('session-status', sessionStatus());
            }
        });

        // ends the session in use, with {save, remove}: see endSessionNow
        socket.on('end-session', async (options, callback) => {
            const { save = true, remove = false } = options ?? {};
            if (session.busy) return callback?.({ success: false, error: 'A session is being saved or loaded.' });
            session.busy = true;
            try {
                callback?.({ success: true, ...await endSessionNow(save, remove) });
            } catch (err) {
                callback?.({ success: false, error: err.message });
            } finally {
                session.busy = false;
                io.emit('session-status', sessionStatus());
            }
        });

        // autosave needs a session to save to: it stays off until there is one
        socket.on('set-autosave', (on, callback) => {
            setAutosave(on);
            callback?.(sessionStatus());
        });

        socket.on('create-agent', async (settings, callback) => {
            console.log('API create agent...');
            for (let key in settings_spec) {
                if (!(key in settings)) {
                    if (settings_spec[key].required) {
                        callback({ success: false, error: `Setting ${key} is required` });
                        return;
                    }
                    else {
                        settings[key] = settings_spec[key].default;
                    }
                }
            }
            for (let key in settings) {
                if (!(key in settings_spec)) {
                    delete settings[key];
                }
            }
            if (settings.profile?.name) {
                if (settings.profile.name in agent_connections) {
                    callback({ success: false, error: 'Agent already exists' });
                    return;
                }
                let returned = await mindcraft.createAgent(settings);
                callback({ success: returned.success, error: returned.error });
                let name = settings.profile.name;
                if (!returned.success && agent_connections[name]) {
                    mindcraft.destroyAgent(name);
                    delete agent_connections[name];
                }
                agentsStatusUpdate();
            }
            else {
                console.error('Agent name is required in profile');
                callback({ success: false, error: 'Agent name is required in profile' });
            }
        });

        socket.on('get-settings', (agentName, callback) => {
            if (agent_connections[agentName]) {
                callback({ settings: agent_connections[agentName].settings });
            } else {
                callback({ error: `Agent '${agentName}' not found.` });
            }
        });

        socket.on('connect-agent-process', (agentName) => {
            if (agent_connections[agentName]) {
                processName = agentName;
                agent_connections[agentName].socket = socket;
                agentsStatusUpdate();
            }
        });

        socket.on('login-agent', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agent_connections[agentName].in_game = true;
                agent_connections[agentName].stopped = false;
                curAgentName = agentName;
                socket.emit('board', board.snapshot());
                agentsStatusUpdate();
            }
            else {
                console.warn(`Unregistered agent ${agentName} tried to login`);
            }
        });

        socket.on('disconnect', () => {
            if (agent_connections[curAgentName]) {
                console.log(`Agent ${curAgentName} disconnected`);
                if (board.remove(curAgentName)) boardChanged();
                exchange_guard.remove(curAgentName);
                agent_connections[curAgentName].in_game = false;
                agent_connections[curAgentName].socket = null;
                agentsStatusUpdate();
            }
            if (agent_listeners.includes(socket)) {
                removeListener(socket);
            }
        });

        // settings changed on the page. A connected agent restarts to read them. One that is not connected has no
        // socket (asking for it took the whole MindServer down): it keeps them for its next start, which is now
        // with {start: true}. A start that comes of this prompts the agent with its first message, if it has one,
        // in place of the word that it was restarted
        socket.on('set-agent-settings', (agentName, settings, options) => {
            const agent = agent_connections[agentName];
            if (!agent) return;
            agent.setSettings(settings);
            const first = typeof settings?.init_message === 'string' && settings.init_message.trim() ? settings.init_message : null;
            if (agent.socket) {
                mindcraft.setRestartMessage(agentName, first);
                agent.socket.emit('restart-agent');
            }
            else if (options?.start) {
                agent.stopped = false;
                mindcraft.setRestartMessage(agentName, first);
                mindcraft.startAgent(agentName);
            }
        });

        socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            // an agent that is not connected has no socket: asking for it took the whole MindServer down
            agent_connections[agentName]?.socket?.emit('restart-agent');
        });

        socket.on('stop-agent', (agentName) => {
            if (agent_connections[agentName]) agent_connections[agentName].stopped = true; // kept with the session
            mindcraft.stopAgent(agentName);
        });

        socket.on('start-agent', (agentName) => {
            if (agent_connections[agentName]) agent_connections[agentName].stopped = false;
            mindcraft.startAgent(agentName);
        });

        socket.on('destroy-agent', (agentName) => {
            if (agent_connections[agentName]) {
                mindcraft.destroyAgent(agentName);
                delete agent_connections[agentName];
            }
            agentsStatusUpdate();
        });

        socket.on('stop-all-agents', () => {
            console.log('Killing all agents');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
        });

        socket.on('shutdown', () => {
            console.log('Shutting down');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
            // wait 2 seconds
            setTimeout(() => {
                console.log('Exiting MindServer');
                globalThis.process.exit(0);
            }, 2000);
            
        });

		socket.on('send-message', (agentName, data) => {
			if (!agent_connections[agentName]) {
				console.warn(`Agent ${agentName} not in game, cannot send message via MindServer.`);
                return;
			}
			try {
                agent_connections[agentName].socket.emit('send-message', data);
			} catch (error) {
				console.error('Error: ', error);
			}
		});

        // shows or hides what an agent sees. its camera only runs while frames are asked for, so hiding it frees that
        socket.on('set-view', (agentName, on) => {
            const agent = agent_connections[agentName];
            if (!agent) return;
            agent.view_on = !!on;
            agentsStatusUpdate();
        });

        // the commands an agent has, as data, so the page can build a form for each without knowing them
        socket.on('get-commands', (agentName, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback({ error: `${agentName} is not in game.` });
            agent.socket.timeout(5000).emit('get-commands', (err, commands) => {
                callback(err ? { error: `${agentName} did not answer.` } : { commands });
            });
        });

        // an agent's conversation as the model sees it now: {turns: [{role, content}], memory}, and with the option
        // {system_prompt: true} also system_prompt, the one its last conversation request was sent with
        socket.on('get-history', (agentName, options, callback) => {
            if (typeof options === 'function') [options, callback] = [{}, options];
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback({ error: `${agentName} is not in game.` });
            agent.socket.timeout(5000).emit('get-history', options ?? {}, (err, res) => {
                callback(err ? { error: `${agentName} did not answer.` } : res);
            });
        });

        // runs a command as {name, params}. the callback gets what it reported once it has finished, which for an action can take minutes
        socket.on('run-command', (agentName, command, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: `${agentName} is not in game.` });
            const { from, ...rest } = command ?? {};
            agent.socket.emit('run-command', from || 'ADMIN', rest, (res) => callback?.(res));
        });

        // switches one of an agent's modes. it is kept in the agent's profile here too, so a restart does not undo it
        socket.on('set-mode', (agentName, mode_name, on, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: `${agentName} is not in game.` });
            agent.socket.timeout(5000).emit('set-mode', mode_name, !!on, (err, res) => {
                if (err) return callback?.({ error: `${agentName} did not answer.` });
                if (res?.modes) {
                    // every mode, not only this one: a profile that sets some modes no longer gets the base profile's for the rest
                    const profile = agent.settings.profile ??= {};
                    profile.modes = Object.fromEntries(res.modes.map(mode => [mode.name, mode.on]));
                }
                callback?.(res);
            });
        });

        // what a profile gets for the keys it leaves out, under a base profile: the page shows these where a profile sets nothing
        // an agent switched one of its own modes with the setMode command, and says how they all stand now. Kept
        // in its profile here as a switch on the page is, so that a restart or a loaded session does not undo it
        socket.on('modes-changed', (modes) => {
            const agent = agent_connections[curAgentName];
            if (!agent || !Array.isArray(modes)) return;
            const profile = agent.settings.profile ??= {};
            profile.modes = Object.fromEntries(modes.filter(mode => typeof mode?.name === 'string').map(mode => [mode.name, !!mode.on]));
        });

        socket.on('get-profile-defaults', (base_profile, callback) => {
            try {
                callback({ defaults: profileDefaults(base_profile) });
            } catch (error) {
                callback({ error: error.message });
            }
        });

        // a bot's !messageBot. target is one agent's name, or * for every other agent in the game. Each one that gets
        // it answers with what it is doing, and the sender is told: {recipients: [{name, status, action}]}, where
        // status is 'acting', 'thinking', 'idle', 'offline' or 'no answer'
        socket.on('bot-message', async (target, message, interrupt, callback) => {
            const from = curAgentName;
            if (!from) return callback?.({ error: 'Only an agent can send a bot message.' });
            let names;
            if (target === '*') {
                names = Object.keys(agent_connections).filter(name => name !== from && agent_connections[name].in_game);
            } else {
                if (target === from) return callback?.({ error: 'You cannot send a message to yourself.' });
                if (!agent_connections[target]) return callback?.({ error: `There is no bot named ${target}.` });
                names = [target];
            }
            const recipients = await Promise.all(names.map(name => new Promise(resolve => {
                const agent = agent_connections[name];
                if (!agent.socket || !agent.in_game) return resolve({ name, status: 'offline' });
                // an exchange that is held wakes nobody: the message waits for the bot's next prompt
                const watched = exchange_guard.message(from, name, message, agent_connections[from]?.settings?.bot_exchange ?? {});
                if (watched.judge) judgeExchange(from, name, watched.judge);
                // nor does one that is being read: until it is known to be going somewhere it costs no more requests
                const reading = !!interrupt && !watched.quiet && watched.judging;
                agent.socket.timeout(3000).emit('bot-message', from, message, !!interrupt && !watched.quiet && !watched.judging, (err, state) => {
                    if (err) return resolve({ name, status: 'no answer' });
                    // the sender is told its interrupt woke nobody, and why
                    resolve({ name, ...state, ...(watched.quiet ? { held: watched.quiet } : {}), ...(reading && !state?.refused ? { refused: 'judging' } : {}) });
                });
            })));
            const group = messageGroup(from, target);
            (bot_messages[group] ??= []).push({
                time: Date.now(), from, to: target, message, interrupt: !!interrupt,
                delivered: recipients.filter(r => r.status !== 'offline' && r.status !== 'no answer').map(r => r.name),
                // the bots that refused the interrupt and got it as a message without one
                refused: recipients.filter(r => r.refused).map(r => r.name),
            });
            console.log(`${from} to ${target}${interrupt ? ' (interrupt)' : ''}: ${message}`);
            callback?.({ recipients });
        });

        // an agent did something in the world or was spoken to by a player, which is what the watch on bots that
        // message each other without result goes by
        socket.on('progress', () => {
            if (curAgentName) exchangeProgress(curAgentName);
        });

        // something every bot saw at once, which one of them reacts to: the first to ask within the window
        socket.on('claim-event', (key, window_ms, callback) => {
            if (!curAgentName) return callback?.(false);
            const now = Date.now();
            for (const [known, at] of event_claims) if (now - at > 10 * 60 * 1000) event_claims.delete(known);
            const window = Math.min(Math.max(Number(window_ms) || 0, 1000), 10 * 60 * 1000);
            const claim = String(key).slice(0, 300);
            const won = !(now - (event_claims.get(claim) ?? -Infinity) < window);
            if (won) {
                // full of claims that still hold: the oldest gives way
                if (event_claims.size >= MAX_EVENT_CLAIMS && !event_claims.has(claim)) event_claims.delete(event_claims.keys().next().value);
                event_claims.set(claim, now);
            }
            callback?.(won);
        });

        // what an agent is doing, for the board: {goal, step, action, position, claims}
        socket.on('board-update', (state) => {
            if (!curAgentName) return;
            if (board.update(curAgentName, state)) boardChanged();
        });

        // a bot asks for the board, as when it has just joined
        socket.on('get-board', (callback) => callback?.(board.snapshot()));

        // jobs bots post for each other: {op: 'post'|'take'|'finish'|'drop', texts?, id?, result?}. The bot that
        // posted a job is told when it is taken, given back or done
        socket.on('board-job', (request, callback) => {
            if (!curAgentName) return callback?.({ error: 'Only an agent can use the board.' });
            const name = curAgentName;
            let res;
            if (request?.op === 'post') res = board.post(name, Array.isArray(request.texts) ? request.texts : []);
            else if (request?.op === 'take') res = board.take(name, request.id);
            else if (request?.op === 'finish') res = board.finish(name, request.id, request.result);
            else if (request?.op === 'drop') res = board.drop(name, request.id);
            else res = { error: 'Unknown board request.' };
            if (!res.error) {
                boardChanged();
                const task = res.task;
                if (task && task.by !== name) {
                    const what = request.op === 'take' ? 'has taken' : request.op === 'drop' ? 'has given back' : 'has finished';
                    tellBot(task.by, name, `(from the job board) ${name} ${what} your job ${task.id} "${task.text}"${request.op === 'finish' && task.result ? `: ${task.result}` : ''}.`);
                }
            }
            callback?.(res);
        });

        // a bot heard a line of open chat while other bots are in the game, and asks whether it is the one to answer.
        // report is what router.js's route() takes about the bot
        socket.on('chat-heard', async (speaker, text, report, callback) => {
            if (!curAgentName) return callback?.({ error: 'Only an agent can report chat.' });
            const answer = await chat_router.heard(String(speaker), String(text), { ...report, name: curAgentName });
            callback?.({ answer, after: answer ? chat_router.turnOf(String(speaker), String(text), curAgentName) : [] });
        });

        // the records of bot messages: {group: [{time, from, to, message, interrupt, delivered, refused}]}
        socket.on('get-bot-messages', (callback) => {
            callback?.(bot_messages);
        });

        // the Records pages can show a saved session without loading it: its conversations as {records}, and a
        // page of its firehose (see firehosePage), both read from the save
        socket.on('get-saved-bot-messages', (name, callback) => {
            if (typeof callback !== 'function') return;
            try { callback({ records: sessions.readConversations(name) }); }
            catch (err) { callback({ error: err.message }); }
        });
        socket.on('get-saved-firehose', (name, options, callback) => {
            if (typeof callback !== 'function') return;
            try {
                sessions.readSession(name);
                callback(savedFirehosePage(sessions.sessionFirehose(name), options ?? {}));
            } catch (err) { callback({ error: err.message }); }
        });

        // the bots' histories, read from their folders: those of the agents there are now (session ''), or of a
        // saved session without loading it. Answers {bots: [{name, total}], bot, turns, next, total}: every bot
        // with how many turns it has had, and a page of one bot's (see historyPage), the first bot's if none is named
        socket.on('get-bot-history', (session, options, callback) => {
            if (typeof callback !== 'function') return;
            try {
                const names = session ? sessions.readSession(session).agents.map(agent => agent.name) : Object.keys(agent_connections);
                const dir = session ? sessions.sessionBots(session) : sessions.dirs.bots;
                const bots = names.map(name => ({ name, total: historyLength(path.join(dir, name)) }));
                const bot = names.includes(options?.bot) ? options.bot : names[0] ?? null;
                callback({ bots, bot, ...(bot ? historyPage(path.join(dir, bot), options ?? {}) : { turns: [], next: 0, total: 0 }) });
            } catch (err) { callback({ error: err.message }); }
        });

        // what every agent in the game is doing now: [{name, status, action}]
        socket.on('get-agent-statuses', async (callback) => {
            const names = Object.keys(agent_connections).filter(name => agent_connections[name].in_game && agent_connections[name].socket);
            callback?.(await Promise.all(names.map(name => new Promise(resolve => {
                agent_connections[name].socket.timeout(2000).emit('get-status', (err, state) => {
                    resolve(err ? { name, status: 'no answer' } : { name, ...state });
                });
            }))));
        });

        // counted for the agent of this connection, whatever name the caller gives
        socket.on('model-request', () => {
            const name = curAgentName ?? processName;
            if (name) noteModelRequest(name);
        });

        socket.on('bot-output', (agentName, message) => {
            io.emit('bot-output', agentName, message);
            // and into the firehose: the log of all that the agents say, which its page follows as it grows
            io.emit('firehose', logEvent(agentName, message));
        });

        // a page of the firehose, going back from an event: see firehosePage
        socket.on('get-firehose', (options, callback) => {
            try { callback?.(firehosePage(options ?? {})); }
            catch (err) { callback?.({ error: err.message }); }
        });

        socket.on('listen-to-agents', () => {
            addListener(socket);
        });
    });

    if (host_public) {
        console.log('Public hosting not supported yet. Using localhost.');
    }
    const host = 'localhost';
    server.listen(port, host, () => {
        console.log(`MindServer running at http://localhost:${port}`);
    });

    return server;
}

function agentsStatusUpdate(socket) {
    if (!socket) {
        socket = io;
    }
    let agents = [];
    for (let agentName in agent_connections) {
        const conn = agent_connections[agentName];
        agents.push({
            name: agentName, 
            in_game: conn.in_game,
            socket_connected: !!conn.socket,
            view_on: conn.view_on,
            // the Minecraft server it is set to join
            host: conn.settings?.host,
            port: conn.settings?.port,
        });
    };
    socket.emit('agents-status', agents);
}


let listenerInterval = null;
let viewInterval = null;
function addListener(listener_socket) {
    agent_listeners.push(listener_socket);
    if (agent_listeners.length === 1) {
        viewInterval = setInterval(sendViewFrames, 500);
        listenerInterval = setInterval(async () => {
            const states = {};
            for (let agentName in agent_connections) {
                let agent = agent_connections[agentName];
                if (agent.in_game) {
                    try {
                        const state = await new Promise((resolve) => {
                            agent.socket.emit('get-full-state', (s) => resolve(s));
                        });
                        states[agentName] = state;
                    } catch (e) {
                        states[agentName] = { error: String(e) };
                    }
                }
            }
            for (let listener of agent_listeners) {
                listener.emit('state-update', states);
            }
        }, 1000);
    }
}

function removeListener(listener_socket) {
    agent_listeners.splice(agent_listeners.indexOf(listener_socket), 1);
    if (agent_listeners.length === 0) {
        clearInterval(listenerInterval);
        listenerInterval = null;
        clearInterval(viewInterval);
        viewInterval = null;
    }
}

// Asks each agent that shows its view for a picture of it, while a page is open to see it.
// Agents render on their own main thread, so only one request per agent is out at a time.
function sendViewFrames() {
    for (let agentName in agent_connections) {
        const agent = agent_connections[agentName];
        if (!agent.in_game || !agent.socket || !agent.view_on || agent.view_pending) continue;
        agent.view_pending = true;
        agent.socket.timeout(5000).emit('get-view-frame', (err, view) => {
            agent.view_pending = false;
            if (err) view = { status: 'view not responding' };
            for (let listener of agent_listeners) {
                listener.emit('bot-view', agentName, view);
            }
        });
    }
}

/** Stops the server and its timers. For tests: a MindServer otherwise runs until its process ends. */
export function closeMindServer() {
    setAutosave(false);
    clearInterval(listenerInterval);
    clearInterval(viewInterval);
    for (const agent of Object.keys(agent_connections)) delete agent_connections[agent];
    resetBotsState();
    for (const group of Object.keys(bot_messages)) delete bot_messages[group];
    Object.assign(session, { name: null, saved: null, world: null, autosave: false, busy: false });
    return new Promise(resolve => io.close(() => resolve()));
}

// Optional: export these if you need access to them from other files
export const getIO = () => io;
export const getServer = () => server;
export const numStateListeners = () => agent_listeners.length;