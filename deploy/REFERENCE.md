# What the bots do and which setting controls it

Settings are in `settings.js`, models and prompts in `profile.json`; `./bot restart` applies a change to
either. Running the deployment is described in [README.md](README.md).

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
- Tools: a bot digs with the best tool it carries. An action that dug four or more blocks without the tool for
  them says so in its result, with the tool the inventory is enough to craft; whether to craft it is the bot's call.
- Cache: `params` of a model in `profile.json` take `cache_ttl: "5m"` (cheaper to write, for a model whose
  requests follow each other within five minutes; the default is an hour) and `cache: false` (for requests that
  share nothing with each other, as the memory model's). In a prompt, what stands between two `$CACHE_BREAK`s
  goes in front of the conversation: put there only what changes as rarely as the memory does.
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
