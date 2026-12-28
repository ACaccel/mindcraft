# Mindcraft bot for acserver

Runs one Mindcraft bot that joins the Minecraft server on this host
(`/home/acaccel/minecraft-server`, port 25565) and takes its LLM requests
from Claude through the Claude Code CLI, billed to the signed-in Claude plan.

| Path | Purpose |
| --- | --- |
| `bot` | Management command; run it without arguments for the list |
| `profile.json` | Bot name and model |
| `settings.js` | Mindcraft settings, mounted over the upstream file |
| `compose.yml`, `Dockerfile` | The bot container and the ViaProxy container |
| `viaproxy/` | ViaProxy config |
| `.env` | Claude token written by `bot login`, and the bot's server password |
| `../bots/<name>/` | The bot's memory: `memory.json` (conversation and recent summary), `facts.json` (lasting facts), `histories/` (every past conversation, searched when something comes up again) |

## How the bot gets in

The server keeps `online-mode=true`. Its EasyAuth mod lets real accounts in
as before and makes any other name log in with a password. The bot's name
must not belong to a real Minecraft account; it joins without an account and
sends `/login <password>` (`MC_JOIN_COMMAND` in `.env`).

## First start

1. `./bot login` and paste a token from `claude setup-token`.
2. On the server: `mc cmd auth register <name> <password>`, and add the name
   with its offline UUID to `data/whitelist.json`, then `mc cmd whitelist reload`.
   `mc whitelist add` does not work for a name without an account.
3. Add `MC_JOIN_COMMAND=/login <password>` to `.env`, set `name` in
   `profile.json`, then `./bot up`.

## Notes

- Model: `claude-code/sonnet` or `claude-code/haiku` in `profile.json`, then
  `./bot restart`.
- Memory: `memory_model` in `profile.json` is the model that stores memories,
  apart from the one that talks. It runs behind the conversation, so a slower
  and better model costs no waiting. Delete `facts.json` to make the bot
  forget what it knows; `!clearChat` only starts the conversation over.
- Mindcraft supports Minecraft up to 1.21.11. ViaProxy translates between
  that and the server's version, so a server upgrade needs a ViaProxy release
  that knows the new version (`docker compose pull viaproxy`).
- `.env` holds the Claude token and the bot's password. Do not share it.
- The server whitelist must stay enforced: it is what stops a stranger from
  registering a new password account.
- `./bot account` is only for a bot with a real Minecraft account, on a
  server without EasyAuth.
- `allow_insecure_coding` stays `false`: with it on, chat messages from
  players can make the bot write and run code.
- The bot's persona is the `conversing` prompt in `profile.json`. Its skin
  and the name prefix shown in game are set on the server (see the server's
  README), not here.
