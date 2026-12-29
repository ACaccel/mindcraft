# Mindcraft bots for acserver

Runs up to 10 Mindcraft bots that join the Minecraft server on this host
(`/home/acaccel/minecraft-server`, port 25565) and take their LLM requests
from Claude through the Claude Code CLI, billed to the signed-in Claude plan.

| Path | Purpose |
| --- | --- |
| `bot` | Management command; run it without arguments for the list |
| `profile.json` | Models and prompts all bots share; `$PERSONA` stands for a bot's persona |
| `bots/<Name>.json` | One bot: `name`, `nicknames`, `persona`, and any profile key it sets differently |
| `bots.txt` | The bots that are online, one name per line, `#` comments |
| `make_profiles.mjs` | Makes each listed bot's profile when the container starts |
| `add_bot.mjs` | Helper of `bot add` |
| `settings.js` | Mindcraft settings, mounted over the upstream file |
| `compose.yml`, `Dockerfile` | The bot container and the ViaProxy container |
| `viaproxy/` | ViaProxy config |
| `.env` | Claude token written by `bot login`, and each bot's server password (`MC_PASSWORD_<Name>`) |
| `../bots/<name>/` | A bot's memory: `memory.json` (conversation and recent summary), `facts.json` (lasting facts), `histories/` (every past conversation, searched when something comes up again) |

## How the bots get in

The server keeps `online-mode=true`. Its EasyAuth mod lets real accounts in
as before and makes any other name log in with a password. A bot's name
must not belong to a real Minecraft account; it joins without an account and
sends `/login <password>` with its `MC_PASSWORD_<Name>`, or else sends
`MC_JOIN_COMMAND`. Both are in `.env`.

## The proxy

ViaProxy stands between the bot and the server and only translates the game
version. `viaproxy/` is created on the first start and is not in git. Two of
its settings in `viaproxy/viaproxy.yml` differ from the defaults:

| Setting | Value | Why |
| --- | --- | --- |
| `frontend.online-mode` | `false` | The bot has no Minecraft account to verify. Only the bot can reach the proxy: its port is not published. |
| `backend.address` | `host.docker.internal:25565` | The server on this host. |

The server's own `online-mode=true` and whitelist stay as they are: the
proxy does not weaken them.

## First start

1. `./bot build`
2. `./bot login` and paste a token from `claude setup-token`.
3. Add `MC_WHITELIST_FILE=<server>/data/whitelist.json` to `.env`.
4. For each bot in `bots.txt`: `./bot add <Name> --register-only`.
5. `./bot up`

## Adding a bot

1. `./bot add <Name> --dry-run` shows what will be done; leave `--dry-run` out to do it. It puts a password in
   `.env`, registers and whitelists the name on the server, writes `bots/<Name>.json` and lists it in `bots.txt`.
2. Edit `persona` and `nicknames` in `bots/<Name>.json`.
3. `./bot restart`

For a bot file that already exists, such as the commented-out examples: `./bot add <Name> --register-only`, then
list it in `bots.txt` and `./bot restart`. To take a bot offline, comment it out in `bots.txt` and restart.

Server settings in `.env`:

| Key | Default | Use |
| --- | --- | --- |
| `MC_SERVER_CONTAINER` | `minecraft` | Server commands go through `docker exec <container> rcon-cli` |
| `MC_WHITELIST_FILE` | none | The server's `whitelist.json`. `whitelist add` does not work for a name without an account, so the entry is written there |

Check the `Server:` line `bot add` prints: `rcon-cli` reports success even when the server refuses, for example
a name that is already registered. Its old password then stays valid and the new one in `.env` does not work.

## Changing the bots

`./bot test` runs the unit tests on the working copy. `./bot build` then
`./bot restart` puts changed code into the running bots; `profile.json`,
`bots/`, `bots.txt` and `settings.js` are mounted, so for those `./bot restart` is enough.

## Notes

- Model: `claude-code/sonnet` or `claude-code/haiku` in `profile.json`, or in a
  bot file for that bot only, then `./bot restart`.
- Talking while working: with `talk_while_working` on, a player who speaks
  while the bot works is answered by the chat model, and the work goes on
  unless the answer starts, stops or replaces it. Nearly the same line is not
  said twice within a minute.
- Goals: with `intent` on in `settings.js`, a goal is kept with its steps in
  `bots/<name>/intent.json`. The bot marks steps done, goes back to the step in
  hand after a player spoke to it, and still knows the goal after a restart.
  Delete the file to make it forget.
- Work: `code_model` writes the code of `!newAction`, and `goal_model` takes the
  turns of a goal a player set. Both are Sonnet here while chat stays on
  Haiku: work needs the judgment, chat needs the speed. Leave them out to use
  `model` for everything.
- Saved skills: with `saved_skills` on in `settings.js`, the bot can keep the code of a `!newAction` that ran
  to the end (`!saveSkill`), run it again without having it written anew (`!runSkill`) and delete it
  (`!forgetSkill`). A skill has no params. They are kept in `bots/<name>/skills/`, run in the same sandbox
  as fresh code, and are listed to the bot with every request.
- Memory: `memory_model` in `profile.json` is the model that stores memories,
  apart from the one that talks. It runs behind the conversation, so a slower
  and better model costs no waiting. Delete `facts.json` to make the bot
  forget what it knows; `!clearChat` only starts the conversation over.
- Personality: two kinds of fact grow out of what happens in the world,
  `impression` (what the bot thinks of a player) and `self` (what it likes,
  dislikes or wants). It goes by them when it finds something to do on its own.
- Game events: `proactive` in `settings.js` sets which events the bot reacts
  to and how often (`preset`: `off`, `conservative` or `active`, with the
  overrides listed in `src/agent/proactive.js`). It never prompts itself
  while no player is online.
- Builds: with `protect_builds` on, moving, filling a box and digging down
  never break what players built or the ground under it. Builds are found
  from their blocks (planks, cobblestone, doors, chests and so on),
  so nothing is marked out by hand. A way down that has to be dug is dug as
  stairs. Clearing blocks by position (`!fillBlocks` with `air`) still works.
  When a player says in chat that a build may be dug into, the bot uses
  `!allowBuildBreaking`, which lifts this for its next action only.
  Stairs and ladders alone do not make a build, so the bot can keep digging
  a mine passage it laid steps in, but a path never breaks them. What the
  bot placed itself since it started (a crafting table, a misplaced step)
  it can still collect inside a build.
- Placing: a block type can say which way it faces and which half it is,
  like `cobblestone_stairs[facing=south,half=bottom]`, in `!fillBlocks` and
  in `skills.placeBlock`. The bot places it, checks the result and turns it
  if needed. A top half needs a block above or beside the spot.
- Code docs: `relevant_docs_count` is `-1`, so generated code is written with
  the docs of every skill; they sit in the cached part of the prompt.
- Behaviour scenarios: `./bot eval` starts a throwaway server and runs `tests/eval/scenarios.js` against the
  real models of `profile.json`: a scripted player speaks and points, the world is checked, and transcripts
  and token use go to `results/eval/`. It costs model requests, and one run is a sample, not a verdict:
  `--repeat n` runs each scenario n times, `--filter text` picks some, `./bot eval stop` removes the server.
- Models: chat is answered by `model`, a goal is worked on by `goal_model`, code is written by `code_model`.
  With `work_model_plans` on, an answer of the chat model that would start work is asked of `goal_model`
  instead, so that the cheaper model only ever talks.
- Usage: every model request is noted in `bots/<name>/usage.jsonl` with what it was for and its tokens;
  `./bot usage [hours]` sums it,
  with a line for each bot.
- Nobody online: when no human player has been on the server for `pause_when_alone_secs` (300 here, `0`
  never), a goal still worked on is paused, and goes on by itself when a player is back, also after a restart.
- Checked work: with `verify_work` on in `settings.js`, each action result ends with the blocks the bot broke
  and placed during it (also those a walk dug or left behind), a finished step is told the same, and a goal
  that has a condition is sent back once when the bot ends it without having looked at the world.
  Steps too long to check, and a player's goal with no condition, are sent back once. What was tried in the
  step in hand is kept, and a method that failed twice in a row is pointed out in the next goal round.
  `!checkPath` tells whether a place can be walked to without breaking or placing a block.
- Situation: with `situation` on in `settings.js`, every request tells the
  model where the bot is, the ground around it, who and what it can see, and
  what happened in the last two minutes. With `sight_only` it holds only what is
  in line of sight; `false` adds everything in range. `max_chars` limits it.
- Pointing: each message from a player the bot can see carries the block the
  player stands in and the block they look at, so "here" and "this" can be
  told.
- Vision: the bot sees only when it uses `!lookAt`, which takes one picture
  and has the model describe it. Everything else it knows comes from text
  commands such as `!scanBlocks`. With `allow_vision` `"on_demand"` the camera
  starts at a look and stops after 5 minutes without one, so the first look
  takes longer; `true` keeps it running (about 700 MB of memory per bot).
- Several bots: they start `agent_start_gap_secs` apart. Every listed bot hears public chat and one answers:
  the one named, all of them for "大家" or "everyone" (one after the other), else the one you are talking
  with, look at or stand nearest to. Each sees what the others are doing and where, and any of them can hand
  out jobs to the rest.
- Bots talking to each other: shown in chat as `@Name message` unless `bot_talk` is `"private"`. They do not
  message each other while no player is online. Messages that go back and forth with nothing done are read by
  a model, and a loop is held for `bot_exchange.quiet_secs` with a line in chat. `bot_interrupt_cooldown_secs`
  is how soon one bot may wake the same bot again.
- Usage notice: `usage_notice.per_hour` lists request counts of the last hour, all bots together, at which a
  line is said in chat. Nothing is paused.
- Mindcraft supports Minecraft up to 1.21.11. ViaProxy translates between
  that and the server's version, so a server upgrade needs a ViaProxy release
  that knows the new version (`docker compose pull viaproxy`).
- `.env` holds the Claude token and the bots' passwords. Do not share it.
- The server whitelist must stay enforced: it is what stops a stranger from
  registering a new password account.
- `./bot account` is only for a bot with a real Minecraft account, on a
  server without EasyAuth.
- `allow_insecure_coding` is on: a chat message from a player can make the
  bot write code and run it (`!newAction`). The code runs in a sandbox
  inside the bots' container, which also holds the Claude token and the
  bots' passwords, so this relies on the whitelist admitting only trusted
  players. `code_timeout_mins` stops code that runs longer than 10 minutes.
- A bot's persona is `persona` in its file, placed in the `conversing` prompt of `profile.json`. Its skin
  and the name prefix shown in game are set on the server (see the server's
  README), not here.
