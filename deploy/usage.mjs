// Sums bots/<name>/usage.jsonl: what the model requests of the last hours cost, by what they were for.
// Usage: node usage.mjs <usage.jsonl> [hours]
import { readFileSync } from 'fs';

const [file, hours = '24'] = process.argv.slice(2);
if (!file) {
    console.error('Usage: node usage.mjs <usage.jsonl> [hours]');
    process.exit(1);
}
const since = Date.now() - Number(hours) * 3600000;
const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(row => row && Date.parse(row.time) >= since);

const groups = new Map();
for (const row of rows) {
    for (const key of [`${row.kind} (${row.model})`, 'all']) {
        const sum = groups.get(key) ?? { requests: 0, input: 0, cached: 0, output: 0, ms: 0 };
        sum.requests++;
        sum.input += row.input;
        sum.cached += row.cached;
        sum.output += row.output;
        sum.ms += row.ms;
        groups.set(key, sum);
    }
}
console.log(`Requests in the last ${hours} hours: ${rows.length}`);
const pad = (value, width) => String(value).padStart(width);
console.log(`${'for'.padEnd(18)}${pad('requests', 9)}${pad('input', 11)}${pad('not cached', 12)}${pad('cached %', 9)}${pad('output', 9)}${pad('avg in', 8)}${pad('avg out', 8)}${pad('avg s', 7)}`);
for (const [key, sum] of [...groups].sort((a, b) => (a[0] === 'all') - (b[0] === 'all') || b[1].input - a[1].input)) {
    console.log(`${key.padEnd(18)}${pad(sum.requests, 9)}${pad(sum.input, 11)}${pad(sum.input - sum.cached, 12)}${pad(sum.input ? Math.round(100 * sum.cached / sum.input) : 0, 9)}${pad(sum.output, 9)}${pad(Math.round(sum.input / sum.requests), 8)}${pad(Math.round(sum.output / sum.requests), 8)}${pad((sum.ms / sum.requests / 1000).toFixed(1), 7)}`);
}
