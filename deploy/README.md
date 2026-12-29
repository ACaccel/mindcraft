# Mindcraft bots on a Minecraft server, run by Claude

Runs up to 10 Mindcraft bots in Docker. They join a Minecraft Java server and take their LLM requests from
Claude through the Claude Code CLI, billed to a Claude plan instead of an API key.

## Quick start

You need:

- Linux with Docker and its Compose plugin, as the user with UID 1000 (the containers write files as that user).
- A Claude plan, and the Claude Code CLI on any machine to make a token with `claude setup-token`.
- A Minecraft Java server the host can reach. The bots join without a Minecraft account, so the server must
  admit such names: `online-mode=false`, or a login mod such as EasyAuth (see [How the bots get in](#how-the-bots-get-in)).

```sh
git clone -b chore/acserver-deploy https://github.com/ACaccel/mindcraft.git && cd mindcraft/deploy
$EDITOR bots.txt bots/         # which bots, and who they are; or keep the three that are there
./bot setup
```

`./bot setup` makes `.env`, builds the images, asks for the Claude token, points the proxy at the server,
registers the bots on a server that needs it, and starts them. It can be run again at any time and only does
what is still missing. It reads these from `.env`; when a default does not fit, edit `.env` (before the first
run: `cp .env.example .env`) and run it again:

| Key | Default | Use |
| --- | --- | --- |
| `MC_SERVER_ADDRESS` | `host.docker.internal:25565` (a server on this host) | The server the bots join |
| `MC_WHITELIST_FILE` | none | Set it for a server with EasyAuth and a whitelist: the server's `whitelist.json`. The bots are then registered with a password each |
| `MC_SERVER_CONTAINER` | `minecraft` | With `MC_WHITELIST_FILE`: server commands go through `docker exec <container> rcon-cli` |
| `MC_JOIN_COMMAND` | none | A chat command sent after joining by a bot that has no password of its own |
| `TZ` | `Asia/Taipei` | Time zone of the bots |

Then talk to a bot in the game chat by its name. `./bot logs` follows what the bots do, `./bot` lists every
command, and [REFERENCE.md](REFERENCE.md) says what the bots can do and which setting controls it.

## Files

| Path | Purpose |
| --- | --- |
| `bot` | Management command; run it without arguments for the list |
| `profile.json` | Models and prompts all bots share; `$PERSONA` stands for a bot's persona |
| `bots/<Name>.json` | One bot: `name`, `nicknames`, `persona`, and any profile key it sets differently |
| `bots.txt` | The bots that are online, one name per line, `#` comments |
| `settings.js` | Mindcraft settings, mounted over the upstream file |
| `.env` | Claude token, server settings and each bot's server password (`MC_PASSWORD_<Name>`); not in git |
| `.env.example` | What `.env` starts as |
| `compose.yml`, `Dockerfile` | The bot container and the ViaProxy container |
| `viaproxy/` | ViaProxy config, written at the first start; not in git |
| `make_profiles.mjs`, `add_bot.mjs`, `usage.mjs` | Helpers of the container start, `bot add` and `bot usage` |
| `../bots/<name>/` | A bot's memory: `memory.json` (conversation and recent summary), `facts.json` (lasting facts), `histories/` (every past conversation, searched when something comes up again) |

## How the bots get in

A bot's name must not belong to a real Minecraft account. What the server needs:

| Server | What to do |
| --- | --- |
| `online-mode=false`, no login mod | Nothing. Leave `MC_WHITELIST_FILE` unset |
| `online-mode=true` with the EasyAuth mod and a whitelist | Set `MC_WHITELIST_FILE`. EasyAuth lets real accounts in as before and makes any other name log in with a password; `./bot setup` and `./bot add` register each bot, whitelist it and keep its password in `.env`, and the bot sends `/login <password>` when it joins |
| Another login mod | Register the bots on the server yourself and set `MC_JOIN_COMMAND`, or a `MC_PASSWORD_<Name>` per bot when the command is `/login <password>` |
| Real Minecraft accounts only | `./bot account` adds a Microsoft account to the proxy; one account, so one bot |

With EasyAuth the whitelist must stay enforced: it is what stops a stranger from registering a new password
account.

## The proxy

ViaProxy stands between the bots and the server and only translates the game version: Mindcraft supports
Minecraft up to 1.21.11, the server may be newer. A server upgrade needs a ViaProxy release that knows the new
version (`docker compose pull viaproxy`). `./bot setup` sets two values in `viaproxy/viaproxy.yml`:

| Setting | Value | Why |
| --- | --- | --- |
| `frontend.online-mode` | `false` | The bot has no Minecraft account to verify. Only the bots can reach the proxy: its port is not published |
| `backend.address` | `MC_SERVER_ADDRESS` | The server |

The server's own `online-mode` and whitelist stay as they are: the proxy does not weaken them.

## Adding a bot

1. `./bot add <Name> --dry-run` shows what will be done; leave `--dry-run` out to do it. It puts a password in
   `.env`, registers and whitelists the name on the server, writes `bots/<Name>.json` and lists it in `bots.txt`.
   On a server that asks no password, `./bot add <Name> --file-only` writes only the two files.
2. Edit `persona` and `nicknames` in `bots/<Name>.json`.
3. `./bot restart`

For a bot file that already exists: `./bot add <Name> --register-only`, then list it in `bots.txt` and
`./bot restart`. To take a bot offline, comment it out in `bots.txt` and restart.

Check the `Server:` line `bot add` prints: `rcon-cli` reports success even when the server refuses, for example
a name that is already registered. Its old password then stays valid and the new one in `.env` does not work.

A bot's skin and the name prefix shown in game are set on the server, not here. With the SkinRestorer mod,
`skin set mojang <a Mojang account that wears the skin> <Name>` gives a bot that account's skin.

## Changing the bots

`profile.json`, `bots/`, `bots.txt` and `settings.js` are mounted: `./bot restart` applies a change to them.
Changed code needs `./bot build` and then `./bot restart`. `./bot test` runs the unit tests on the working copy.

## Safety

- `.env` holds the Claude token and the bots' passwords. Do not share it.
- `allow_insecure_coding` is on in `settings.js`: a chat message from a player can make a bot write code and
  run it (`!newAction`). The code runs in a sandbox inside the bots' container, which also holds the Claude
  token and the bots' passwords, so this relies on the server admitting only trusted players. Turn it off for
  a server that strangers can join. `code_timeout_mins` stops code that runs longer than 10 minutes.
- The bots' control port (MindServer, 8080) has no login. It is not published by `compose.yml`; keep it so.
