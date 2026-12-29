# Architecture

How this fork of `mindcraft-bots/mindcraft` is put together. Terms in bold are defined in the glossary of
[`AGENTS.md`](../AGENTS.md).

## Components

| Component | Where | What it does |
| --- | --- | --- |
| MindServer | `src/mindcraft/` | Starts one process per agent and hosts the web page. With several bots it is what they share: who answers a line of chat (`router.js`), the **board** (`board.js`), the watch on bots that message each other to no end (`exchange.js`), and the hourly usage notice (`usage_watch.js`) |
| Agent | `src/agent/agent.js` | Takes **turns**: builds a prompt, asks the model, runs the commands of the response |
| Memory | `src/agent/history.js`, `src/agent/memory/` | The **window**, and what **compaction** keeps: **facts**, a **summary**, the **archive** |
| Events and goals | `src/agent/proactive.js`, `self_prompter.js`, `intent.js` | Prompt the model when nobody spoke: game **events**, and the **goal** loop with its kept **intent** |
| Situation | `src/agent/situation.js` | The **situation**: the bot, the ground, players and mobs in sight, and what just happened |
| Ledger | `src/agent/ledger.js` | What the bot itself broke and placed, noted from its own digging and placing; added to action results and finished steps so that reports rest on a record (`verify_work`) |
| Commands | `src/agent/commands/` | What the model can ask for; each calls a skill |
| Skills | `src/agent/library/` | What happens in the game: moving, digging, placing, crafting, and the protection of **builds** |
| Modes and reflexes | `src/agent/modes.js`, `reflexes.js` | Behaviour that runs every tick without the model |
| Models | `src/models/` | One file per provider; `prompter.js` fills the prompts and picks the model for each kind of request |
| Deployment | `deploy/` | The live bots: Docker image, settings, profiles, and the proxy it joins the server through |

## Data flow

1. A chat message, a game event or the goal loop asks for a turn. Turns run one at a time, in the order asked.
2. The prompter fills the profile's prompt: commands, facts, summary, recalled archive passages, the bot's state,
   then the window. A player's message carries where the player stands and what they look at.
3. The model's response is sent to chat, and its command blocks run in order until one fails or a player speaks.
4. Each command's result is added to the window as a system message, and the next turn follows. A player who
   speaks meanwhile gets a talk turn of their own; the commands still to run are dropped only if that turn
   started, stopped or replaced work.
5. When the window is full, compaction moves the oldest turns to the archive behind the conversation, and the
   memory model rewrites the summary and updates facts.

With several bots, each is a process of its own with its own memory, and none is above another:

- Every bot hears a line of open chat and reports it to the MindServer, which picks who answers: the bot that
  is named, all of them for "everyone", else the one in conversation with the speaker, looked at, nearest or
  idle. Several that answer one line take turns, each reading what the one before it said. The others keep the
  line as overheard, at no request.
- Each bot reports its goal, its action and the box that action works in. The **board** goes to every bot's
  prompt, and an action in another bot's box says so in its result. Any bot can post jobs there for the others
  to take.
- Bots message each other with `!messageBot`, shown in chat unless `bot_talk` is `private`, and never while no
  player is online. A run of messages with nothing done in the world is read by a model: talk goes on, a loop
  is held for `bot_exchange.quiet_secs`.
- A bot's facts about places are written to `bots/shared/places/<name>.json` and shown to the others.

Generated code (`!newAction`) runs in a sandbox with the skills as its only reach into the game. Only its
output enters the window; the code is kept in `bots/<name>/action-code/`.

## Key Decisions

- **Three memory layers instead of one summary.** Facts are edited one at a time and never rewritten as a whole,
  the summary is short and replaced at each compaction, and the archive keeps every turn for keyword recall. One
  rewritten summary lost detail at every pass. Rejected: vector search, which needs an embedding service.
- **Prompts are split at a cache break, not reordered.** Claude Code caches the system prompt as one block, so
  the unchanging part is sent as the system prompt and the changing state with the conversation. Everything
  before `$CACHE_BREAK` must be identical from request to request.
- **The conversation leads the message and carries its own cache mark.** The CLI marks only the end of the one
  message it is given, so with the state in front every request wrote the whole conversation to the cache and
  read none of it. Each turn is a block of its own, the last one marked, the state after it. Rejected: a
  resident CLI session, which needs rebuilding at every compaction and restart.
- **Model requests start the Claude Code CLI once each.** A resident process would need its own crash and state
  handling, and the API is billed apart from the plan the CLI uses.
- **Builds are detected, not configured.** What players built is found from the kinds of block around the bot,
  so new buildings are protected without marking them out. The cost is that villages and mineshafts count as
  builds too. A player can lift the protection for one action in chat.
- **Different models for different work.** Chat uses a fast model; storing memories, writing code and the turns
  of a goal a player set can each name a better one in the profile. Memory errors are permanent and run behind
  the conversation, and work needs judgment more than speed.
- **Work in progress lives outside the conversation.** A goal, its steps and how far they are sit in a file of
  their own and are shown with every request. The window is compacted and forgets, so a goal that lived only
  there was lost half way through long work. Rejected: step templates for particular jobs, which cover only
  the jobs written down.
- **The program says what changed in the world, the model does not.** Blocks broken and placed are recorded
  where the game is called (the ledger) and told with every action result; a goal with a condition can not be
  ended without a look at the world. The model's own account of its work was wrong often enough to be trusted
  by players and then by itself.
- **An answer that starts work is asked again of the work model.** The chat model answers first; if its answer
  holds an action or a goal, the model for work writes the answer instead. Rejected: guessing from the
  player's words whether they hand out work, which fails on ordinary speech. The cost is one fast request for
  each job.
- **Behaviour is judged in a scenario arena against the real models.** Unit tests can not tell whether the bot
  does the right thing, and the live server is not a place to find out. Scenarios pass on what is in the world
  afterwards; prompt, model and effort changes are compared there (`deploy/bot eval`) before they go live.
- **Bots are peers that share a board, not a lead with workers.** Each talks to players directly and keeps its
  own memory; coordination is state they all see, kept by the MindServer, not talk between them. Rejected: one
  bot that relays everything, which doubles the requests of every exchange and stops all of them when it does.
- **Who answers is decided by rule, not by a model.** The MindServer chooses from what each bot reports
  (named, looked at, distance, idle) within 400 ms. Asking every bot's model whether a line is for it would cost
  a request per bot per line.
- **Bot talk has no message limit; a model judges runs that get nowhere.** A count stops a long planning talk
  as surely as a loop. Messages are counted only since either bot last did something in the world or was
  spoken to by a player, per pair and per bot, and a model reads the run before anything is held. An unreadable
  verdict holds nobody.
- **The MindServer trusts every connection that names an agent.** There is no login between an agent process
  and the MindServer, as upstream. Its port must stay unpublished: anything that reaches it can act as a bot.
- **Upstream is read-only.** Changes go to the fork only; the push address of `origin` is disabled. The memory,
  turn and event layers have no counterpart upstream, so merging upstream changes to them is manual.
