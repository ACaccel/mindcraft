import { test } from 'node:test';
/* global process */
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const script = fileURLToPath(new URL('../../deploy/usage.mjs', import.meta.url));

test('the logs of several bots are summed, with a line for each bot', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'usage-'));
    const row = JSON.stringify({ time: new Date().toISOString(), kind: 'chat', model: 'm', input: 10, cached: 0, output: 1, ms: 1000 });
    const logs = [['Bot_a', 1], ['Bot_b', 2]].map(([name, count]) => {
        mkdirSync(path.join(dir, name));
        const file = path.join(dir, name, 'usage.jsonl');
        writeFileSync(file, `${row}\n`.repeat(count));
        return file;
    });
    const all = execFileSync(process.execPath, [script, ...logs, '2'], { encoding: 'utf8' });
    assert.match(all, /last 2 hours: 3/);
    assert.match(all, /Bot_a +1 requests +15 weighed/);
    assert.match(all, /Bot_b +2 requests +30 weighed/);
    assert.match(all, /all +3 /);
    const one = execFileSync(process.execPath, [script, logs[0]], { encoding: 'utf8' });
    assert.match(one, /last 24 hours: 1/);
    assert.doesNotMatch(one, /weighed\n.*Bot_a/);
});
