// Runs scripted scenarios against the real agent with its real model, in a live Minecraft world: a scripted player
// speaks, stands and looks, the world is checked afterwards, and everything said and spent is kept.
// The unit and in-world tests say whether the program works; these say whether the bot understood and decided well.
// Every scenario costs model requests, and the model does not answer the same way twice: one run is a sample.
//
//   node tests/eval/run.js --host <host> --port <port> --profile <profile.json> --out <dir> [--filter text] [--repeat n]
//
// Needs a world where eval_player is an operator, and the model provider of the profile set up (for claude-code:
// the CLI installed and CLAUDE_CODE_OAUTH_TOKEN set). `deploy/bot eval` does all of that.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync } from 'fs';
import path from 'path';
import process from 'process';
import { connect, buildSite, removeSite, makeContext, sleep, waitFor, Vec3 } from '../agent/site.js';
import { startAgent } from '../agent/harness.js';
import { scenarios } from './scenarios.js';

const argv = yargs(hideBin(process.argv))
    .option('filter', { type: 'string', describe: 'Only run scenarios whose name contains this text' })
    .option('repeat', { type: 'number', default: 1, describe: 'Run each scenario this many times' })
    .option('host', { type: 'string' })
    .option('port', { type: 'number' })
    .option('profile', { type: 'string', demandOption: true, describe: 'The profile whose models and prompts are evaluated' })
    .option('out', { type: 'string', default: './results/eval', describe: 'Where transcripts and the report go' })
    .option('patch', { type: 'string', describe: 'JSON merged into the profile, to compare a setting: \'{"goal_model":{"model":"claude-code/sonnet","params":{"effort":"high"}}}\'' })
    .option('mindserver', { type: 'number', default: 8097 })
    .parse();

const AGENT = 'eval_bot';
const PLAYER = 'eval_player';
const HOME = [2, 0, 2];
const selected = scenarios.filter(scenario => !argv.filter || scenario.name.toLowerCase().includes(argv.filter.toLowerCase()));
const out_dir = path.join(argv.out, new Date().toISOString().replace(/[:.]/g, '-'));
mkdirSync(out_dir, { recursive: true });

const usage_path = `./bots/${AGENT}/usage.jsonl`;
const readUsage = () => existsSync(usage_path)
    ? readFileSync(usage_path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
function sumUsage(rows) {
    const sum = { requests: rows.length, input: 0, uncached: 0, written: 0, output: 0, weighed: 0, by_kind: {} };
    for (const row of rows) {
        const written = row.cache_written ?? 0;
        sum.input += row.input;
        sum.uncached += row.input - row.cached;
        sum.written += written;
        sum.output += row.output;
        // what the request costs next to plain input tokens: a cache read a tenth, a cache write (an hour) twice,
        // output five times. The measure to compare runs by
        sum.weighed += Math.round(0.1 * row.cached + 2 * written + (row.input - row.cached - written) + 5 * row.output);
        sum.by_kind[row.kind] = (sum.by_kind[row.kind] ?? 0) + 1;
    }
    return sum;
}

/** What a scenario works with: the test world's helpers, and a player that speaks, looks and listens. */
function makeEvalContext(world, session, transcript) {
    const { bot } = world;
    const began = Date.now();
    const note = (who, text) => transcript.push({ at: ((Date.now() - began) / 1000).toFixed(1), who, text });
    const heard = [];
    const onChat = (username, message) => {
        if (username !== AGENT) return;
        heard.push(message);
        note(AGENT, message);
    };
    bot.on('chat', onChat);
    return {
        ...world,
        agent_name: AGENT,
        heard,
        note,
        dispose: () => bot.removeListener('chat', onChat),
        /** The player says something in chat, as a person would. */
        say: async (text) => {
            note(PLAYER, text);
            bot.chat(text);
            await sleep(200);
        },
        /** The player looks at the middle of a block, given in site coordinates. */
        lookAtBlock: async (x, y, z) => {
            await bot.lookAt(world.at(x, y, z).offset(0.5, 0.5, 0.5), true);
            await sleep(400); // the look reaches the server, and from there the agent
        },
        /** Where the agent stands, as the player sees it. */
        agentPosition: () => bot.players[AGENT]?.entity?.position ?? null,
        /** Waits until the agent has said something matching the pattern. */
        untilSaid: (pattern, timeout, from = 0) =>
            waitFor(() => heard.slice(from).find(line => pattern.test(line)), timeout, `the bot to say something matching ${pattern}`),
        /** Waits until the agent is doing nothing and no goal is on, for long enough that it is not between two steps. */
        untilSettled: async (timeout, quiet_ms = 8000) => {
            let quiet_since = null;
            await waitFor(() => {
                const state = session.agent.state;
                const idle = state?.action?.isIdle && !/Awaiting Claude Code response[^\n]*\n?$/.test(session.readLog().slice(-200));
                if (!idle) quiet_since = null;
                else quiet_since ??= Date.now();
                return quiet_since && Date.now() - quiet_since >= quiet_ms;
            }, timeout, 'the bot to finish what it was doing');
        },
        agentInventory: () => session.agent.inventory,
        /** What the agent has written to its log so far. */
        readLog: () => session.readLog(),
        until: waitFor,
        sleep,
        Vec3,
    };
}

async function main() {
    const bot = await connect({ host: argv.host, port: argv.port, name: PLAYER });
    const site = await buildSite(bot, {});
    const world = makeContext(bot, site);
    const profile = { ...JSON.parse(readFileSync(argv.profile, 'utf8')), ...(argv.patch ? JSON.parse(argv.patch) : {}) };
    const report = [];
    console.log(`Evaluating ${argv.profile} on ${selected.length} scenario(s), ${argv.repeat} time(s) each. Results in ${out_dir}`);

    try {
        for (const scenario of selected) {
            for (let round = 1; round <= argv.repeat; round++) {
                const label = argv.repeat > 1 ? `${scenario.name} #${round}` : scenario.name;
                await world.reset();
                await world.teleport(...(scenario.player_at ?? [12, 0, 12]));
                // a fresh agent for each scenario: nothing remembered from the one before, unless the scenario
                // brings a conversation that is said to have gone before it
                const history = scenario.history?.(world);
                mkdirSync(`./bots/${AGENT}`, { recursive: true });
                // everything the agent keeps is cleared but the usage log: facts and the archive too, which are read
                // whether or not the memory is, and would carry one scenario's errands into the next
                for (const entry of readdirSync(`./bots/${AGENT}`)) {
                    if (entry !== 'usage.jsonl') rmSync(`./bots/${AGENT}/${entry}`, { recursive: true, force: true });
                }
                if (history) writeFileSync(`./bots/${AGENT}/memory.json`, JSON.stringify({ memory: '', turns: history, self_prompting_state: 0, self_prompt: '' }));
                const session = await startAgent({
                    name: AGENT, profile, port: argv.mindserver, host: argv.host, mc_port: argv.port,
                    settings: {
                        auth: 'offline', load_memory: !!history, chat_ingame: true, only_chat_with: [], narrate_behavior: false,
                        base_profile: 'assistant', code_timeout_mins: 5, protect_builds: true, language: 'en', // 'en' translates nothing, as on the live bot
                        show_command_syntax: 'full', listen_cooldown: 1000,
                        // what the live bot runs with. Events are off: what the game throws in would differ between runs
                        intent: { enabled: true }, situation: { enabled: true, sight_only: true, max_chars: 1600 },
                        talk_while_working: true, verify_work: true, saved_skills: { enabled: true, max: 30 },
                        relevant_docs_count: -1, pause_when_alone_secs: 0, proactive: { preset: 'off' },
                        blocked_actions: ['!stats', '!inventory'], num_examples: 2, work_model_plans: true,
                        ...(scenario.settings ?? {}),
                    },
                });
                const transcript = [];
                const context = makeEvalContext(world, session, transcript);
                const usage_before = readUsage().length;
                const started = Date.now();
                let error = null, notes = '';
                try {
                    await world.command(`/gamemode ${scenario.gamemode ?? 'survival'} ${AGENT}`);
                    await world.command(`/clear ${AGENT}`);
                    await world.teleport(...HOME, AGENT);
                    await sleep(1500);
                    await scenario.setup?.(context);
                    let timer;
                    notes = await Promise.race([
                        scenario.run(context),
                        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${scenario.timeout / 1000}s`)), scenario.timeout); }),
                    ]).finally(() => clearTimeout(timer)) ?? '';
                } catch (err) {
                    error = err;
                }
                context.dispose();
                const usage = sumUsage(readUsage().slice(usage_before));
                const log = session.readLog();
                await session.stop().catch(() => {});
                await world.command(`/kick ${AGENT}`).catch(() => {});

                const seconds = Math.round((Date.now() - started) / 1000);
                const result = { scenario: label, passed: !error, error: error?.message ?? null, notes, seconds, usage };
                report.push(result);
                const file = label.replace(/[^\w#-]+/g, '_');
                writeFileSync(path.join(out_dir, `${file}.transcript.txt`),
                    `${label}\n${result.passed ? 'PASS' : 'FAIL: ' + result.error}\n${notes ? 'notes: ' + notes + '\n' : ''}\n` +
                    transcript.map(line => `[${line.at}s] ${line.who}: ${line.text}`).join('\n') + '\n');
                writeFileSync(path.join(out_dir, `${file}.log`), log);
                console.log(`  ${result.passed ? 'pass' : 'FAIL'}  ${label} (${seconds}s, ${usage.requests} requests, weighed ${usage.weighed}: ${usage.uncached} input not cached, ${usage.output} output)`);
                if (error) console.log(`        ${error.message.split('\n').join('\n        ')}`);
                await sleep(1500);
            }
        }
    } finally {
        await removeSite(bot, site).catch(() => {});
        const total = sumUsage([]);
        for (const result of report) {
            total.requests += result.usage.requests;
            total.input += result.usage.input;
            total.uncached += result.usage.uncached;
            total.written += result.usage.written;
            total.weighed += result.usage.weighed;
            total.output += result.usage.output;
        }
        const passed = report.filter(result => result.passed).length;
        writeFileSync(path.join(out_dir, 'report.json'), JSON.stringify({ profile: argv.profile, passed, of: report.length, total, results: report }, null, 4));
        console.log(`\n${passed} of ${report.length} passed. ${total.requests} requests, weighed ${total.weighed}: ${total.input} input tokens (${total.uncached} not cached, ${total.written} written to the cache), ${total.output} output.`);
        bot.quit();
    }
    process.exit(report.every(result => result.passed) ? 0 : 1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
