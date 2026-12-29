// Sums bots/<name>/usage.jsonl: what the model requests of the last hours cost, by what they were for. With the logs
// of several bots, each bot gets a line of its own above the table of all of them.
// Usage: node usage.mjs <usage.jsonl>... [hours]
/* global process */
import { readFileSync } from 'fs';
import path from 'path';

const files = process.argv.slice(2);
const hours = /^\d+(\.\d+)?$/.test(files.at(-1) ?? '') ? files.pop() : '24';
if (!files.length) {
    console.error('Usage: node usage.mjs <usage.jsonl>... [hours]');
    process.exit(1);
}
const since = Date.now() - Number(hours) * 3600000;
const logs = files.map(file => ({
    bot: path.basename(path.dirname(path.resolve(file))) || path.basename(file),
    rows: readFileSync(file, 'utf8').split('\n').filter(Boolean)
        .map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(row => row && Date.parse(row.time) >= since),
}));
const rows = logs.flatMap(log => log.rows);

const emptySum = () => ({ requests: 0, input: 0, cached: 0, written: 0, written_1h: 0, output: 0, ms: 0 });
const groups = new Map();
for (const row of rows) {
    for (const key of [`${row.kind} (${row.model})`, 'all']) {
        const sum = groups.get(key) ?? emptySum();
        add(sum, row);
        groups.set(key, sum);
    }
}
function add(sum, row) {
    sum.requests++;
    sum.input += row.input;
    sum.cached += row.cached;
    sum.written += row.cache_written ?? 0;
    // a row from before the lifetime was noted was written for an hour, as the CLI did then
    sum.written_1h += row.cache_written_1h ?? row.cache_written ?? 0;
    sum.output += row.output;
    sum.ms += row.ms;
}
console.log(`Requests in the last ${hours} hours: ${rows.length}`);
const pad = (value, width) => String(value).padStart(width);
// "weighed" is the input at what it costs next to plain input: read from the cache a tenth, written to the cache
// twice when kept for an hour and 1.25 times when kept for five minutes, and output five times. A rough measure
// for comparing before and after.
const weighed = (sum) => Math.round(0.1 * sum.cached + 2 * sum.written_1h + 1.25 * (sum.written - sum.written_1h) +
    (sum.input - sum.cached - sum.written) + 5 * sum.output);
if (logs.length > 1) {
    for (const log of logs) {
        const sum = emptySum();
        for (const row of log.rows) add(sum, row);
        console.log(`${log.bot.padEnd(18)}${pad(sum.requests, 9)} requests${pad(weighed(sum), 10)} weighed`);
    }
}
console.log(`${'for'.padEnd(18)}${pad('requests', 9)}${pad('input', 11)}${pad('cache read', 12)}${pad('cache write', 12)}${pad('output', 9)}${pad('weighed', 10)}${pad('per req', 9)}${pad('avg s', 7)}`);
for (const [key, sum] of [...groups].sort((a, b) => (a[0] === 'all') - (b[0] === 'all') || b[1].input - a[1].input)) {
    console.log(`${key.padEnd(18)}${pad(sum.requests, 9)}${pad(sum.input, 11)}${pad(sum.cached, 12)}${pad(sum.written, 12)}${pad(sum.output, 9)}${pad(weighed(sum), 10)}${pad(Math.round(weighed(sum) / sum.requests), 9)}${pad((sum.ms / sum.requests / 1000).toFixed(1), 7)}`);
}
