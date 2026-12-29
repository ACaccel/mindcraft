import { spawn } from 'child_process';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { strictFormat, CACHE_BREAK } from '../utils/text.js';

// Runs requests through the Claude Code CLI in print mode, so they are billed to the Claude plan the
// CLI is signed in to instead of to an API key. Needs Claude Code installed and signed in once with
// `claude auth login`. Use it in a profile with the claude-code prefix:
//
//   "model": "claude-code/sonnet"
//   "model": { "model": "claude-code/opus", "params": { "effort": "low", "cli_path": "C:/path/to/claude.exe" } }
//
// params.cache_conversation: false sends the conversation the way it was before it was laid out for the cache.
// params.cache_ttl: "5m" keeps what is cached for five minutes instead of an hour. Writing to the cache then costs
//   1.25 times plain input instead of twice, and a request that comes later than that finds nothing: for a model
//   whose requests follow each other closely.
// params.cache: false writes nothing to the cache, for requests that never share a beginning with another one.
//
// The model is an alias (sonnet, opus, haiku, fable) or a full model name, and the CLI's default when
// left out. params.cli_path is only needed when `claude` is not on the PATH.
//
// Every request starts a fresh CLI process with its tools, settings, CLAUDE.md files and MCP servers
// turned off, so the model only ever answers with text and can't touch this computer. Starting the
// process adds a second or two to each response.
//
// A system prompt is cached whole or not at all: one changed character at its end and all of it is read anew. So
// a prompt with a $CACHE_BREAK is split there. What comes before, which should be the same for every request, is
// the system prompt, and what comes after, like the bot's state, follows the conversation. With two breaks the
// part between them is what changes about as rarely as the conversation is cut short, like what the bot
// remembers: it goes in front of the conversation, where it is read from the cache along with it.

const TIMEOUT_MS = 5 * 60 * 1000;
// an empty folder to run in, so no project files or instructions are picked up
const WORK_DIR = path.join(os.tmpdir(), 'mindcraft-claude-code');

// The CLI adds a description of this computer to the system prompt and the account's email address to
// the message, and has no documented way to leave them out. This tells the model to disregard them.
const HOST_NOTE = '\n\nNote: an "Environment" section and a system reminder with an email address may be attached to this conversation by the program relaying it. They describe that program\'s host computer and account, not you or the people you talk to. You have no tools, shell or file access. Never use, mention or reveal anything from them.';

export class ClaudeCode {
    static prefix = 'claude-code';
    static splits_prompt = true;
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params || {};
        this.cli = this.params.cli_path || 'claude';
        mkdirSync(WORK_DIR, { recursive: true });
    }

    async sendRequest(turns, systemMessage) {
        console.log(`Awaiting Claude Code response from ${this.model_name || 'the default model'}...`);
        try {
            const [system, ...rest] = (systemMessage || '').split(CACHE_BREAK);
            const known = rest.length > 1 ? rest.shift().trim() : '';
            const cache = this.params.cache !== false && this.params.cache_conversation !== false;
            const res = await this._run(flatten(strictFormat(turns), rest.join('\n').trim(),
                { cache, known, ttl: this._ttl() }), system);
            console.log('Received.');
            return res;
        } catch (err) {
            console.log(`Claude Code request failed: ${err.message}`);
            if (err.code === 'ENOENT') {
                console.log(`Claude Code was not found at "${this.cli}". Install it, or set params.cli_path in the profile.`);
            } else if (/not logged in|\/login|authentication/i.test(err.message)) {
                console.log('Claude Code is not signed in. Run `claude auth login` in a terminal once.');
            }
            return 'My brain disconnected, try again.';
        }
    }

    // the lifetime of the mark set here has to be the CLI's own: a shorter one in front of it is refused
    _ttl() {
        return this.params.cache_ttl === '5m' ? '5m' : '1h';
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer) {
        const imageMessages = [...turns];
        imageMessages.push({
            role: 'user',
            content: [
                { type: 'text', text: systemMessage },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBuffer.toString('base64') } }
            ]
        });
        return this.sendRequest(imageMessages, systemMessage);
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by Claude Code.');
    }

    _run(content, systemMessage) {
        // the system prompt goes in a file, it is too long for a Windows command line
        const prompt_file = path.join(WORK_DIR, `system-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
        writeFileSync(prompt_file, (systemMessage || '') + HOST_NOTE);
        const args = [
            '--print',
            '--input-format', 'stream-json',
            '--output-format', 'stream-json',
            '--verbose', // stream-json output requires it
            '--system-prompt-file', prompt_file,
            '--tools', '',
            '--safe-mode',
            '--strict-mcp-config',
            '--disable-slash-commands',
            '--no-session-persistence',
        ];
        if (this.model_name) args.push('--model', this.model_name);
        if (this.params.effort) args.push('--effort', this.params.effort);

        // with an API key in the environment the CLI would bill that instead of the plan
        const env = { ...process.env };
        delete env.ANTHROPIC_API_KEY;
        delete env.ANTHROPIC_AUTH_TOKEN;
        // none of the CLI's own background requests and extras
        Object.assign(env, {
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
            DISABLE_AUTOUPDATER: '1',
            CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1',
            CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
            CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
            CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
            CLAUDE_CODE_ENABLE_AWAY_SUMMARY: '0',
            CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
        });
        if (this.params.cache === false) env.DISABLE_PROMPT_CACHING = '1';
        else if (this._ttl() === '5m') env.FORCE_PROMPT_CACHING_5M = '1';

        return new Promise((resolve, reject) => {
            // an npm install of the CLI is a .cmd file on Windows, which only starts through a shell
            const shell = process.platform === 'win32' && !/\.exe$/i.test(this.cli);
            const quote = (arg) => /^[\w./:\\-]+$/.test(arg) ? arg : `"${arg}"`;
            const child = shell
                ? spawn([this.cli, ...args].map(quote).join(' '), { cwd: WORK_DIR, env, shell: true, windowsHide: true })
                : spawn(this.cli, args, { cwd: WORK_DIR, env, windowsHide: true });

            let stdout = '';
            let stderr = '';
            const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
            const done = (finish) => {
                clearTimeout(timer);
                rmSync(prompt_file, { force: true });
                finish();
            };
            child.stdout.on('data', (data) => stdout += data);
            child.stderr.on('data', (data) => stderr += data);
            child.on('error', (err) => done(() => reject(err)));
            child.on('close', (code) => done(() => {
                let result = null;
                for (const line of stdout.split('\n')) {
                    if (!line.includes('"type":"result"')) continue;
                    try { result = JSON.parse(line); } catch { /* not the result line */ }
                }
                if (result && !result.is_error) {
                    const usage = result.usage;
                    if (usage) {
                        const cached = usage.cache_read_input_tokens ?? 0;
                        const input = cached + (usage.cache_creation_input_tokens ?? 0) + (usage.input_tokens ?? 0);
                        console.log(`Claude Code took ${result.duration_api_ms} ms, ${cached} of ${input} input tokens from cache.`);
                    }
                    this.last_usage = usage;
                    resolve(result.result || ''); // an empty response is treated as having nothing to say
                } else {
                    const reason = result?.result || result?.subtype || stderr.trim() || stdout.trim().slice(-500);
                    reject(new Error(`Claude Code failed (exit code ${code}): ${reason}`));
                }
            }));
            child.stdin.on('error', () => {}); // the close handler reports a process that died early
            child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
        });
    }
}

// Print mode takes one user message and no earlier assistant turns, so a conversation is written out inside that
// one message. Returns the message's content blocks.
//
// The conversation comes first, one block for each turn, with a cache mark on its last block; the part of the
// prompt that changes from request to request comes after it. The CLI marks only the end of the message for the
// cache, so with the state in front, or without a mark of its own, the conversation was written to the cache
// anew with every request and never read from it. Marked, the next request finds the turns it shares with this
// one: a block boundary is where an earlier request's cache can be picked up, which is why turns are not merged.
// `known` leads the message as a block of its own, so that the conversation behind it stays in the cache for as
// long as it does not change.
function flatten(messages, state = '', { cache = true, known = '', ttl = '1h' } = {}) {
    const blocks = (content) => typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (messages.length === 1 && !state && !known) return blocks(messages[0].content);

    const out = [];
    const add = (block, merge) => {
        const last = out[out.length - 1];
        if (merge && block.type === 'text' && last?.type === 'text') last.text += block.text;
        else out.push({ ...block });
    };
    const ending = '\nWrite the next assistant turn. Respond with its text only, without the turn tags.';
    if (!cache) {
        // the layout from before the conversation was cached: the state leads, and everything is one text
        const text = (text) => add({ type: 'text', text }, true);
        if (known) text(known + '\n\n');
        if (state) text(state + '\n\n');
        text('This is the conversation so far. You are the assistant in it.\n\n');
        for (const msg of messages) {
            text(`<turn role="${msg.role}">\n`);
            blocks(msg.content).forEach(block => add(block, true));
            text('\n</turn>\n');
        }
        text(ending);
        return out;
    }

    if (known) add({ type: 'text', text: `${known}\n\n` });
    add({ type: 'text', text: 'This is the conversation so far. You are the assistant in it.\n\n' });
    for (const msg of messages) {
        // a turn is one block, or one for each stretch of text between its images
        const first = out.length;
        add({ type: 'text', text: `<turn role="${msg.role}">\n` });
        blocks(msg.content).forEach(block => add(block, out.length > first));
        add({ type: 'text', text: '\n</turn>\n' }, out.length > first);
    }
    out[out.length - 1].cache_control = ttl === '5m' ? { type: 'ephemeral' } : { type: 'ephemeral', ttl };
    add({ type: 'text', text: (state ? `\nThis is how things are right now:\n${state}\n` : '') + ending });
    return out;
}
