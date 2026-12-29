# Mindcraft (acserver fork)

A Minecraft bot driven by an LLM: mineflayer for the game, one model request per turn of the bot. This fork of
`mindcraft-bots/mindcraft` adds the deployment in `deploy/` and the memory, turn and event layers listed below.

## Rules

- Push only to the `fork` remote (`ACaccel/mindcraft`). Never push to `origin`, which is upstream, and never open
  a pull request against it. `gh pr create` targets the parent of a fork by default: pass `--repo ACaccel/mindcraft`.
- `deploy/profile.json`, `deploy/bots/`, `deploy/bots.txt` and `deploy/settings.js` configure the live bots. Their
  prompts are Traditional Chinese.
- `allow_insecure_coding` is `false` by default and `true` for the live bot (`ALLOW_INSECURE_CODING` in `deploy/.env`): chat from players can make the bot write and run code. Keep generated code inside the sandbox (`src/agent/library/sandbox.js`); do not add endowments that reach the file system, network or environment.
- A setting that is not in `src/mindcraft/public/settings_spec.json` is deleted before it reaches an agent. Add
  every new setting there as well as to `settings.js` and `deploy/settings.js`.
- `bots/<name>/` is the live bot's memory. Tests use their own names or a temporary folder; do not write there.

## Commands

Node 22 (the image's version). Without Node and dependencies on the host, use the image:

```sh
deploy/bot build      # once, and after changing dependencies
deploy/bot test       # unit tests on the working copy
deploy/bot eval       # behaviour scenarios against the real models; costs requests, see tests/eval/run.js.
                      # One run at a time: two share the server and the bot names
```

With them: `npm install`, then `npm test`. `npm run test:agent` needs a Minecraft world, see `tests/README.md`.
Changes to `src/agent/library/skills.js` need the in-world tests: a throwaway offline 1.21.6 server in Docker
with `skill_tester` made operator is enough (`node tests/agent/run.js --only skills --host <server> --port 25565`).

`npx eslint src tests` reports about 210 errors that predate this fork's work. Do not add to them: compare the
count for the files you touched before and after.

`node tests/claude_code_cache.js` checks prompt caching with two real requests, billed to the signed-in Claude plan.

## Map

| Path | What |
| --- | --- |
| `src/agent/agent.js` | The agent: `handleMessage` (the response loop), `takeTurn`, `runCommands` |
| `src/agent/history.js`, `src/agent/memory/` | Conversation window, compaction, facts, archive search |
| `src/agent/proactive.js` | Game events that prompt the model, and their rate limits |
| `src/agent/self_prompter.js`, `intent.js` | The goal loop; the goal's steps and progress, kept outside the conversation |
| `src/agent/situation.js` | What the bot has around it, worked out for every request |
| `src/agent/commands/` | Commands the model can use: `actions.js`, `queries.js` |
| `src/agent/library/skills.js`, `built.js` | What the commands do in the game; where builds are, which moving and filling leave standing |
| `src/agent/modes.js`, `reflexes.js`, `combat.js` | Behaviour that runs without the model |
| `src/models/` | One file per model provider; `prompter.js` builds the prompts |
| `profiles/defaults/` | Default prompts and examples; `deploy/profile.json` and `deploy/bots/` override them |
| `src/mindcraft/` | MindServer: starts agent processes, hosts the web page; for several bots `router.js` (who answers chat), `board.js`, `exchange.js` (bots messaging to no end), `usage_watch.js` |
| `tests/eval/` | Behaviour scenarios against the real models, one bot or several (`bots: n`) |
| `tests/unit/` | Unit tests, no game and no model |

## Glossary

- **Turn**: one model request and its response. Turns are taken one at a time, in the order they were asked for.
- **Window**: the turns the model is given, at most `max_messages`.
- **Compaction**: moving the oldest turns out of the window into memory. Runs behind the conversation.
- **Fact**: a lasting memory entry, changed one at a time (`facts.json`).
- **Summary**: the short account of recent events, rewritten at each compaction (`memory.json`).
- **Archive**: every turn that left the window (`histories/`), searched by keyword for recall.
- **Board**: what each bot is doing and where, and the jobs bots post for each other. Kept by the MindServer,
  shown in every bot's prompt (`$BOARD`).
- **Situation**: the program's account of the bot and what it sees around it, given with every request.
- **Cache break**: `$CACHE_BREAK` in a prompt. What precedes it must be the same for every request.
- **Chain**: several command blocks in one response, run in order until one fails.
- **Event**: something in the game that prompts the model without anyone speaking, sent as an `(EVENT)` message.
- **Talk turn**: a turn that answers a player while an action or a goal is in hand (`talk_while_working`). It goes
  to the chat model and does not end the work unless its commands change it.
- **Goal**: a self-prompting loop. A goal the bot starts on an idle event has a budget and ends on its own.
- **Ledger**: the program's own record of the blocks the bot broke and placed (`src/agent/ledger.js`), told with
  action results and finished steps when `verify_work` is on.
- **Intent**: the goal with its steps and their progress, kept in `bots/<name>/intent.json` apart from the
  conversation (`intent.enabled`). A goal put aside for a side job is taken up again when the side job ends.
- **Build**: blocks players placed, found from the kinds of block, with the ground under them. Skills break a
  block there only when it is asked for by position.
- **Saved skill**: code of a `!newAction` that worked, kept by name in `bots/<name>/skills/` and run again with
  `!runSkill` in the same sandbox (`saved_skills.enabled`).
- **Mode**: an automatic behaviour that reacts to the game every tick, without the model.

## More

- `docs/architecture.md`: components, data flow and key decisions.
- `deploy/README.md`: how the bots are set up and run and how they join the server (`deploy/bot setup`).
- `deploy/REFERENCE.md`: what each bot feature does and which setting controls it; update it with a feature.
- `tests/README.md`: the three kinds of tests.
- `tests/challenges/AGENTS.md`: rules for work on the challenge suite.
