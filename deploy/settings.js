import { readdirSync } from 'fs';

// one profile for each bot in bots.txt, made by make_profiles.mjs before the start (compose.yml)
const PROFILES_DIR = '/tmp/profiles';

const settings = {
    "minecraft_version": "1.21.6", // the proxy translates this to the server's version // or specific version like "1.21.6"
    "version_proxy": true, // the server is reached through a proxy that translates the game version: minecraft_version is used as it is
    "host": "viaproxy", // the proxy service in compose.yml // or "localhost", "your.ip.address.here"
    "port": 25568, // set to -1 to automatically scan for open ports
    "auth": "offline", // or "microsoft"

    // the mindserver manages all agents and hosts the UI
    "mindserver_port": 8080,
    
    "base_profile": "assistant", // survival, assistant, creative, or god_mode
    "profiles": readdirSync(PROFILES_DIR).filter(file => file.endsWith('.json')).sort()
        .map(file => `${PROFILES_DIR}/${file}`),
    "agent_start_gap_secs": 5, // bots log in one after another, this far apart

    "load_memory": true, // load memory from previous session
    "init_message": "上線後和大家簡短的打聲招呼吧", // sends to all on spawn
    "only_chat_with": (process.env.ONLY_CHAT_WITH ?? '').split(',').map(name => name.trim()).filter(Boolean), // users that the bots listen to and send general messages to. if empty it will chat publicly

    "speak": false,
    // allows all bots to speak through text-to-speech. 
    // specify speech model inside each profile with format: {provider}/{model}/{voice}.
    // if set to "system" it will use basic system text-to-speech. 
    // Works on windows and mac, but linux requires you to install the espeak package through your package manager eg: `apt install espeak` `pacman -S espeak`.

    "chat_ingame": true, // bot responses are shown in minecraft chat
    "language": "en", // translate to/from this language. Supports these language names: https://cloud.google.com/translate/docs/languages
    "max_ingame_chat_chars": 1000, // max number of characters allowed in a single in-game chat message (avoids being kicked for spam)
    "render_bot_view": false, // show what each bot sees on the mindserver page

    "allow_insecure_coding": process.env.ALLOW_INSECURE_CODING === 'true', // allows newAction command and model can write/run code on your computer. enable at own risk
    "allow_vision": "on_demand", // the camera runs only around a !lookAt, one per bot would cost too much memory otherwise
    "protect_builds": true, // moving, filling and digging down leave what players built standing, and the ground under it
    // the state and the inventory are in every prompt already: asking for them costs a request and tells nothing new
    "blocked_actions" : ["!stats", "!inventory"], // commands to disable and remove from docs. Ex: ["!setMode"]
    "code_timeout_mins": 10, // minutes code is allowed to run. -1 for no timeout
    "relevant_docs_count": -1, // all code function docs: they are the same for every request, so they are cached

    "max_messages": 80, // max number of messages to keep in context
    "max_memory_chars": 4000, // length the agent is asked to keep its memory summary under. it is cut off at 1.5 times this
    "max_fact_chars": 12000, // length the agent's lasting facts may have together. over it, the ones unchanged for longest are deleted
    "recall_count": 4, // passages from older conversations given to the model with each prompt, picked by what is being said. 0 for none
    "recall_max_chars": 2000, // the most text those passages may take together
    "num_examples": 2, // number of examples to give to the model
    "max_commands": -1, // max number of commands that can be used in consecutive responses. -1 for no limit
    "max_chained_commands": 5, // commands the model may give in one response, run one after another until one fails. 1 for one command per response
    "show_command_syntax": "shortened", // "full", "shortened", or "none"
    "narrate_behavior": true, // chat simple automatic actions ('Picking up item!')

    // answer players in the middle of work without dropping the work, and do not say the same thing twice in a row
    "talk_while_working": true,
    // pause a goal still worked on when no human player has been online for this many seconds, and take it up
    // again when one is back. 0 never pauses
    "pause_when_alone_secs": 300,
    // where the chat model's answer to a player would start work, ask the goal model for that answer instead
    "work_model_plans": true,
    // tell the model what its actions broke and placed, and have a goal with a condition looked at before it ends
    "verify_work": true,
    // keep the goal and its steps in a file of their own, apart from the conversation
    "intent": { "enabled": true },
    // keep code that worked under a name, to be run again without writing it anew
    "saved_skills": { "enabled": true, "max": 30 },
    // prompt the bot on game events too, at a low rate; see src/agent/proactive.js
    "proactive": {
        "preset": "active",
        "min_interval_secs": 240,
        "event_cooldown_secs": 600,
        "max_per_hour": 12,
        "idle_after_secs": 600
    },
    // tell the model what is around the bot with every request; see src/agent/situation.js. sight_only limits it to
    // what is in line of sight, max_chars is its length limit
    "situation": { "enabled": true, "sight_only": true, "max_chars": 1600 },
    "listen_cooldown": 1000, // ms to wait after a player's message before answering, so messages sent in a row are answered together. 0 to answer each at once
    "bot_view_distance": 8, // chunks around a bot that it asks the server for (the server's view-distance caps it). 0 for mineflayer's default, 12
    "spawn_timeout": 30, // num seconds allowed for the bot to spawn before throwing error. Increase when spawning takes a while.
    "throttle_position_packets": false, // space movement packets at least 50 ms apart, for Paper servers that kick for sending them faster. Turn off when a server kicks with "Invalid move player packet received", as seen on a vanilla 26.4 server behind ViaProxy
    "block_place_delay": 0, // delay between placing blocks (ms) if using newAction. helps avoid bot being kicked by anti-cheat mechanisms on servers.
  
    // say in the game chat when the model requests of all bots together in the last hour reach one of these numbers.
    // Nothing is limited. [] is off
    "usage_notice": { "per_hour": [150, 300, 500], "text": "過去一小時 $TOTAL 次模型請求：$BY_BOT" },
    "shared_places": true, // each bot is shown the facts about places the others wrote down
    "bot_talk": "public", // "public": what bots tell each other is also said in the game chat. "private": it is not
    "bot_interrupt_cooldown_secs": 10, // how soon one bot may wake the same bot again with a message. A message sent sooner wakes it when this is over
    // bots that message each other without anything coming of it: see settings.js
    "bot_exchange": { "idle_messages": 6, "repeats": 3, "quiet_secs": 300, "notice": "$A 和 $B 的對話在空轉，暫停 $MINUTES 分鐘。" },

    "log_all_prompts": false, // log ALL prompts to file
};

export default settings;
