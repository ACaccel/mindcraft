# Mindcraft bots on a Minecraft server, run by Claude

Runs up to 10 Mindcraft bots in Docker. They join a Minecraft Java server and take their LLM requests from
Claude through the Claude Code CLI, billed to a Claude plan instead of an API key.

## Quick start

You need:

- Docker with its Compose plugin and a bash shell: Linux (as the user with UID 1000, as whom the containers
  write files), macOS with Docker Desktop, or Windows with Docker Desktop inside WSL 2.
- A Claude plan, and the Claude Code CLI on any machine to make a token with `claude setup-token`.
- A Minecraft Java world to join: a server on this computer, a server at a public address, or a singleplayer
  world opened to LAN. See [Which server](#which-server) for what each needs.

```sh
git clone -b chore/acserver-deploy https://github.com/ACaccel/mindcraft.git && cd mindcraft/deploy
$EDITOR bots.txt bots/         # which bots, and who they are; or keep the three that are there
./bot setup
```

`./bot setup` makes `.env`, asks where the server is and for the Claude token, builds the images, points the
proxy at the server, registers the bots on a server that needs it, and starts them. It can be run again at any
time and only does what is still missing. Its settings are in `.env`; change one there and run it again:

| Key | Default | Use |
| --- | --- | --- |
| `MC_SERVER_ADDRESS` | `host.docker.internal:25565` | The server the bots join, `host` or `host:port`. `host.docker.internal` is this computer |
| `ALLOW_INSECURE_CODING` | `false` | `true` lets a chat message make a bot write and run code (`!newAction`); see [Safety](#safety) |
| `ONLY_CHAT_WITH` | everyone | Player names, separated by commas, the bots listen to; they then whisper instead of using public chat |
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
| `make_profiles.mjs`, `supervise.mjs` | Run at the container's start: each bot's profile, and the wait for the server |
| `add_bot.mjs`, `usage.mjs` | Helpers of `bot add` and `bot usage` |
| `../bots/<name>/` | A bot's memory: `memory.json` (conversation and recent summary), `facts.json` (lasting facts), `histories/` (every past conversation, searched when something comes up again) |

## Which server

| World | `MC_SERVER_ADDRESS` | Also |
| --- | --- | --- |
| A server on this computer | `host.docker.internal:<port>` | |
| A server at a public address | its address, like `play.example.com` or `203.0.113.7:25565` | Anyone who can join can talk to the bots and so spend the Claude plan: set `ONLY_CHAT_WITH` and leave `ALLOW_INSECURE_CODING` off unless every player is trusted |
| A singleplayer world | `host.docker.internal:<port>` | In the game: Esc, Open to LAN, give a port number (for example 55916; without one the game picks another each time), Start LAN World. Do this each time the world is loaded; the bots join by themselves once it is open. `./bot down` when you are done |

The bots can join a world of any game version the proxy knows, older or newer than their own. They start once
the server answers and stop when it has gone for about 90 seconds, then wait for it again: a server that
restarts or a world that is closed and opened needs no `./bot restart`.

### How the bots get in

A bot joins without a Minecraft account, under a name that must not belong to a real one. What the server needs:

| Server | What to do |
| --- | --- |
| Singleplayer world opened to LAN, or `online-mode=false` without a login mod | Nothing |
| EasyAuth mod and a whitelist, in a Docker container on this computer | Set `MC_WHITELIST_FILE`. EasyAuth lets real accounts in as before and makes any other name log in with a password; `./bot setup` and `./bot add` register each bot, whitelist it and keep its password in `.env`, and the bot sends `/login <password>` when it joins |
| A login mod on a server you do not run | Have the bots registered (and whitelisted) by its admin, then put `MC_PASSWORD_<Name>=<password>` in `.env` for each; the bot sends `/login <password>`. For another command, set `MC_JOIN_COMMAND` |
| `online-mode=true` and nothing else | Only real accounts get in: `./bot account` adds a Microsoft account to the proxy. One account, so one bot, named as the account |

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
- With `ALLOW_INSECURE_CODING=true` a chat message from a player can make a bot write code and run it
  (`!newAction`). The code runs in a sandbox inside the bots' container, which also holds the Claude token and
  the bots' passwords, so turn it on only where the server admits only trusted players.
  `code_timeout_mins` stops code that runs longer than 10 minutes.
- Every request a player makes of a bot is billed to the Claude plan. `ONLY_CHAT_WITH` limits who can.
- The bots' control port (MindServer, 8080) has no login. It is not published by `compose.yml`; keep it so.
