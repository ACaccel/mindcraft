// Checks that the Claude Code CLI reads the part of a prompt before its cache break from cache when only the part
// after it changes. Not part of `npm test`: it sends two real requests, billed to the signed-in Claude plan.
//
//   node tests/claude_code_cache.js [model]     (default: haiku)

import process from 'process';
import { ClaudeCode } from '../src/models/claude_code.js';
import { CACHE_BREAK } from '../src/utils/text.js';

// long enough to be cached at all: short prompts are not. Unique per run, so the first request cannot hit
const run_id = Math.random().toString(36).slice(2);
const rules = `Run ${run_id}. Answer with the single word OK.\n` + Array.from({ length: 4000 }, (_, i) => `rule ${i}: keep going`).join('\n');

const model = new ClaudeCode(process.argv[2] || 'haiku');
const ask = async (state) => {
    const answer = await model.sendRequest([{ role: 'user', content: 'hi' }], rules + CACHE_BREAK + state);
    if (!model.last_usage) throw new Error(`The request failed: ${answer}`);
    return model.last_usage.cache_read_input_tokens ?? 0;
};

async function main() {
    model.last_usage = null;
    const first = await ask('Health: 20');
    model.last_usage = null;
    const second = await ask('Health: 3, and much else has changed');
    console.log(`Cached input tokens: ${first} on the first request, ${second} on the second.`);
    if (!(second > first && second > 1000)) {
        console.error('FAIL: the second request did not read the unchanged part of the prompt from cache.');
        process.exit(1);
    }
    console.log('PASS');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
