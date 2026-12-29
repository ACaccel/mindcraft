// Starts the bots only once the Minecraft server answers, and stops them when it has gone, so that the
// container is started again and waits anew. Without this a bot that finds no server gives up for good: a
// singleplayer world that is opened later, or a server that restarts, would leave the container running empty.
// Usage: node supervise.mjs <host> <port> -- <command> [args...]
/* global process */
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';

const WAIT_INTERVAL_MS = 5000;
const WATCH_INTERVAL_MS = 30000;
// one slow answer is a busy server; this many in a row is a server that has gone
const MISSES_BEFORE_STOP = 3;
const PING_TIMEOUT_MS = 10000;
const WAIT_NOTE_EVERY = 12;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Resolves once `ping` succeeds. `ping` resolves to true when the server answered. */
export async function waitForServer(ping, { interval = WAIT_INTERVAL_MS, pause = sleep, note = () => {} } = {}) {
    for (let tries = 0; !(await ping()); tries++) {
        if (tries % WAIT_NOTE_EVERY === 0) note();
        await pause(interval);
    }
}

/** Resolves once `ping` has failed `limit` times in a row, or `stopped()` says nobody needs to know any more. */
export async function watchServer(ping, { interval = WATCH_INTERVAL_MS, limit = MISSES_BEFORE_STOP, pause = sleep,
    stopped = () => false } = {}) {
    for (let misses = 0; misses < limit;) {
        await pause(interval);
        if (stopped()) return false;
        misses = (await ping()) ? 0 : misses + 1;
    }
    return true;
}

async function statusPing(host, port) {
    const { default: mc } = await import('minecraft-protocol');
    // The proxy answers for a server it cannot reach, with the error as the description and no version.
    const answer = mc.ping({ host, port, closeTimeout: PING_TIMEOUT_MS })
        .then(status => Boolean(status?.version?.protocol), () => false);
    return Promise.race([answer, sleep(PING_TIMEOUT_MS + 1000).then(() => false)]);
}

async function main() {
    const args = process.argv.slice(2);
    const split = args.indexOf('--');
    const [host, port] = args;
    const command = args.slice(split + 1);
    if (split !== 2 || !Number(port) || command.length === 0) {
        console.error('Usage: node supervise.mjs <host> <port> -- <command> [args...]');
        process.exit(2);
    }
    const ping = () => statusPing(host, Number(port));

    await waitForServer(ping, { note: () => console.log('Waiting for the Minecraft server to answer...') });
    console.log('The Minecraft server answers; starting the bots.');

    const child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
    let ended = false;
    child.on('error', error => {
        console.error(`Cannot start ${command[0]}: ${error.message}`);
        process.exit(1);
    });
    child.on('exit', (code, signal) => {
        ended = true;
        process.exit(code ?? (signal ? 1 : 0));
    });
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));

    if (await watchServer(ping, { stopped: () => ended })) {
        console.log('The Minecraft server no longer answers; stopping the bots until it is back.');
        child.kill('SIGTERM');
        // the exit handler above ends this process; this is for a child that ignores the signal
        setTimeout(() => process.exit(1), 10000).unref();
    }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
