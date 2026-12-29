import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForServer, watchServer } from '../../deploy/supervise.mjs';

const answers = list => { let at = 0; return () => Promise.resolve(list[Math.min(at++, list.length - 1)]); };
const pause = () => Promise.resolve();

test('the start waits until the server answers, and says so while it waits', async () => {
    let notes = 0, pings = 0;
    const ping = answers([false, false, false, true]);
    await waitForServer(() => { pings++; return ping(); }, { pause, note: () => notes++ });
    assert.equal(pings, 4);
    assert.equal(notes, 1);
});

test('a server that answers at once is not waited for', async () => {
    let notes = 0;
    await waitForServer(answers([true]), { pause, note: () => notes++ });
    assert.equal(notes, 0);
});

test('the server is taken as gone only after misses in a row', async () => {
    let pings = 0;
    const ping = answers([true, false, false, true, false, false, false]);
    const gone = await watchServer(() => { pings++; return ping(); }, { pause, limit: 3 });
    assert.equal(gone, true);
    assert.equal(pings, 7);
});

test('the watch ends without a verdict once the bots have stopped by themselves', async () => {
    let pings = 0;
    const gone = await watchServer(() => { pings++; return Promise.resolve(true); }, { pause, stopped: () => pings >= 2 });
    assert.equal(gone, false);
});
