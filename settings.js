const settings = {
    "minecraft_version": "auto", // or specific version like "1.21.6"
    "version_proxy": false, // the server is reached through a proxy that translates the game version: minecraft_version is used as it is
    "host": "127.0.0.1", // or "localhost", "your.ip.address.here"
    "port": 55916, // set to -1 to automatically scan for open ports
    "auth": "offline", // or "microsoft"

    // the mindserver manages all agents and hosts the UI
    "mindserver_port": 8080,
    
    "base_profile": "assistant", // survival, assistant, creative, or god_mode
    "profiles": [
        "./andy.json",
        // "./profiles/gpt.json",
        // "./profiles/claude.json",
        // "./profiles/claude_code.json",
        // "./profiles/gemini.json",
        // "./profiles/llama.json",
        // "./profiles/qwen.json",
        // "./profiles/grok.json",
        // "./profiles/mistral.json",
        // "./profiles/deepseek.json",
        // "./profiles/mercury.json",
        // "./profiles/andy-4.json", // Supports up to 75 messages!

        // using more than 1 profile requires you to /msg each bot indivually
        // individual profiles override values from the base profile
    ],
    "agent_start_gap_secs": 0, // seconds between the starts of several agents, so they do not all log in at once

    "load_memory": false, // load memory from previous session
    "init_message": "Respond with hello world and your name", // sends to all on spawn
    "only_chat_with": [], // users that the bots listen to and send general messages to. if empty it will chat publicly

    "speak": false,
    // allows all bots to speak through text-to-speech. 
    // specify speech model inside each profile with format: {provider}/{model}/{voice}.
    // if set to "system" it will use basic system text-to-speech. 
    // Works on windows and mac, but linux requires you to install the espeak package through your package manager eg: `apt install espeak` `pacman -S espeak`.

    "chat_ingame": true, // bot responses are shown in minecraft chat
    "language": "en", // translate to/from this language. Supports these language names: https://cloud.google.com/translate/docs/languages
    "max_ingame_chat_chars": 1000, // max number of characters allowed in a single in-game chat message (avoids being kicked for spam)
    "render_bot_view": true, // show what each bot sees on the mindserver page

    "allow_insecure_coding": false, // allows newAction command and model can write/run code on your computer. enable at own risk
    "allow_vision": true, // allows vision model to interpret screenshots as inputs. "on_demand" runs the camera only when the model looks
    "protect_builds": true, // moving, filling and digging down leave what players built standing, and the ground under it
    "blocked_actions" : [], // commands to disable and remove from docs. Ex: ["!setMode"]
    "code_timeout_mins": -1, // minutes code is allowed to run. -1 for no timeout
    "relevant_docs_count": 5, // number of relevant code function docs to select for prompting. -1 for all

    "max_messages": 30, // max number of messages to keep in context
    "max_memory_chars": 4000, // length the agent is asked to keep its memory summary under. it is cut off at 1.5 times this
    "max_fact_chars": 8000, // length the agent's lasting facts may have together. over it, the ones unchanged for longest are deleted
    "recall_count": 4, // passages from older conversations given to the model with each prompt, picked by what is being said. 0 for none
    "recall_max_chars": 2000, // the most text those passages may take together
    "num_examples": 2, // number of examples to give to the model
    "max_commands": -1, // max number of commands that can be used in consecutive responses. -1 for no limit
    "max_chained_commands": 5, // commands the model may give in one response, run one after another until one fails. 1 for one command per response
    "show_command_syntax": "full", // "full", "shortened", or "none"
    "narrate_behavior": true, // chat simple automatic actions ('Picking up item!')

    "listen_cooldown": 1000, // ms to wait after a player's message before answering, so messages sent in a row are answered together. 0 to answer each at once
    // prompt the bot on game events too. preset "off", "conservative" or "active"; overrides are documented in src/agent/proactive.js
    "proactive": { "preset": "conservative" },
    // answer players in the middle of work without dropping the work, and do not say the same thing twice in a row
    "talk_while_working": false,
    // pause a goal still worked on when no human player has been online for this many seconds, and take it up
    // again when one is back. 0 never pauses
    "pause_when_alone_secs": 0,
    // where the chat model's answer to a player would start work, ask the goal model for that answer instead
    "work_model_plans": false,
    // tell the model what its actions broke and placed, and have a goal with a condition looked at before it ends
    "verify_work": false,
    // keep the goal and its steps in a file of their own, apart from the conversation
    "intent": { "enabled": false },
    // let the bot keep code that worked under a name and run it again (!saveSkill, !runSkill, !forgetSkill), at
    // most max of them, in bots/<name>/skills. Running them needs allow_insecure_coding
    "saved_skills": { "enabled": false, "max": 30 },
    // tell the model what is around the bot with every request; see src/agent/situation.js. sight_only limits it to
    // what is in line of sight, max_chars is its length limit
    "situation": { "enabled": false, "sight_only": true, "max_chars": 1600 },
    "bot_view_distance": 8, // chunks around a bot that it asks the server for (the server's view-distance caps it). 0 for mineflayer's default, 12
    "spawn_timeout": 30, // num seconds allowed for the bot to spawn before throwing error. Increase when spawning takes a while.
    "throttle_position_packets": true, // space movement packets at least 50 ms apart, for Paper servers that kick for sending them faster. Turn off when a server kicks with "Invalid move player packet received", as seen on a vanilla 26.4 server behind ViaProxy
    "block_place_delay": 0, // delay between placing blocks (ms) if using newAction. helps avoid bot being kicked by anti-cheat mechanisms on servers.
  
    // say in the game chat when the model requests of all bots together in the last hour reach one of these numbers.
    // Nothing is limited. [] is off. $TOTAL is the number, $BY_BOT the count of each bot
    "usage_notice": { "per_hour": [], "text": "$TOTAL model requests in the last hour: $BY_BOT" },
    "shared_places": false, // with several bots: each is shown the facts about places the others wrote down (a file per bot in bots/shared/places)
    "bot_talk": "public", // "public": what bots tell each other with messageBot is also said in the game chat. "private": it is not
    // bots that message each other without anything coming of it: after idle_messages messages with no work done
    // and no player speaking, or the same thing said repeats times, a model reads the exchange, and if it is going
    // nowhere their messages wake nobody for quiet_secs. idle_messages 0 is off. notice is said in chat, "" for none
    "bot_exchange": { "idle_messages": 6, "repeats": 3, "quiet_secs": 300, "notice": "$A and $B were going round in circles: their messages are held for $MINUTES minutes." },

    "log_all_prompts": false, // log ALL prompts to file
};

export default settings;
