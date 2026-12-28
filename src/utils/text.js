// Splits a prompt into the part that is the same for every request and the part that changes with the game.
// Profiles write it as $CACHE_BREAK. A model that can cache the first part gets this marker in its place, and
// every other model gets the prompt without it.
/**
 * Whether two things said are nearly the same words, as when the same apology is given twice: one holds the
 * other, or most of their pairs of neighbouring characters are shared.
 */
export function nearlySame(a, b) {
    const plain = (text) => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    a = plain(a);
    b = plain(b);
    if (a.length < 6 || b.length < 6) return a === b;
    if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length) > 0.6;
    const pairs = (text) => {
        const set = new Set();
        for (let i = 0; i < text.length - 1; i++) set.add(text.substring(i, i + 2));
        return set;
    };
    const pa = pairs(a), pb = pairs(b);
    let shared = 0;
    for (const pair of pa) if (pb.has(pair)) shared++;
    return shared / (pa.size + pb.size - shared) >= 0.7;
}

export const CACHE_BREAK = '\n<<<cache-break>>>\n';

export function stringifyTurns(turns) {
    let res = '';
    for (let turn of turns) {
        if (turn.role === 'assistant') {
            res += `\nYour output:\n${turn.content}`;
        } else if (turn.role === 'system') {
            res += `\nSystem output: ${turn.content}`;
        } else {
            res += `\nUser input: ${turn.content}`;
        
        }
    }
    return res.trim();
}

export function toSinglePrompt(turns, system=null, stop_seq='***', model_nickname='assistant') {
    let prompt = system ? `${system}${stop_seq}` : '';
    let role = '';
    turns.forEach((message) => {
        role = message.role;
        if (role === 'assistant') role = model_nickname;
        prompt += `${role}: ${message.content}${stop_seq}`;
    });
    if (role !== model_nickname) // if the last message was from the user/system, add a prompt for the model. otherwise, pretend we are extending the model's own message
        prompt += model_nickname + ": ";
    return prompt;
}

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * The terms a text is found by: words and numbers in lower case, so a coordinate is found by its numbers, and for
 * Chinese and Japanese, which have no spaces, every two characters that stand next to each other.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
    const tokens = [];
    const runs = String(text).toLowerCase().match(/[a-z0-9_]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) || [];
    for (const run of runs) {
        if (!CJK.test(run)) {
            // a single letter says nothing. A single digit can be a coordinate
            if (run.length > 1 || /\d/.test(run)) tokens.push(run);
        } else if (run.length === 1) {
            tokens.push(run);
        } else {
            for (let i = 0; i < run.length - 1; i++) tokens.push(run.substring(i, i + 2));
        }
    }
    return tokens;
}

/** How often each token is in a text, each count scaled by the weight of its token. */
function weightedTerms(tokens, weight) {
    const terms = new Map();
    for (const token of tokens) terms.set(token, (terms.get(token) || 0) + weight(token));
    return terms;
}

function cosine(a, b) {
    let dot = 0, norm_a = 0, norm_b = 0;
    for (const [term, value] of a) {
        norm_a += value * value;
        dot += value * (b.get(term) || 0);
    }
    for (const value of b.values()) norm_b += value * value;
    return dot === 0 ? 0 : dot / Math.sqrt(norm_a * norm_b);
}

/** How alike two texts are in their words, from 0 to 1. */
export function wordOverlapScore(text1, text2) {
    const one = () => 1;
    return cosine(weightedTerms(tokenize(text1), one), weightedTerms(tokenize(text2), one));
}

/**
 * How much each of a set of texts has to do with a query, for when there is no embedding model. A token found in
 * few of the texts counts for more: phrases like "幫我" are in most requests and say little about which is meant.
 * @param {string} query
 * @param {string[]} documents
 * @returns {number[]} a score from 0 to 1 for each document, in the same order.
 */
export function similarityScores(query, documents) {
    const tokenized = documents.map(tokenize);
    const df = new Map();
    for (const tokens of tokenized)
        for (const token of new Set(tokens)) df.set(token, (df.get(token) || 0) + 1);
    const idf = (token) => Math.log((documents.length + 1) / ((df.get(token) || 0) + 1)) + 1;
    const asked = weightedTerms(tokenize(query), idf);
    return tokenized.map(tokens => cosine(asked, weightedTerms(tokens, idf)));
}

const embedding_errors = new Set();

/**
 * Says that word overlap stands in for the embedding model. Several parts of the agent find this out for
 * themselves, so each reason is only told once per process.
 * @param {Error} error
 */
export function warnNoEmbeddings(error) {
    const reason = error?.message ?? String(error);
    if (embedding_errors.has(reason)) return;
    embedding_errors.add(reason);
    console.warn(`Error with embedding model, using word-overlap instead: ${reason}`);
}

// ensures stricter turn order and roles:
// - system messages are treated as user messages and prefixed with SYSTEM:
// - combines repeated messages from users
// - separates repeat assistant messages with filler user messages
export function strictFormat(turns) {
    let prev_role = null;
    let messages = [];
    let filler = {role: 'user', content: '_'};
    for (let msg of turns) {
        if (typeof msg.content === 'string')  {
            msg.content = msg.content.trim();
        }
        if (msg.role === 'system') {
            msg.role = 'user';
            msg.content = 'SYSTEM: ' + msg.content;
        }
        if (msg.role === prev_role && msg.role === 'assistant') {
            // insert empty user message to separate assistant messages
            messages.push(filler);
            messages.push(msg);
        }
        else if (msg.role === prev_role) {
            // combine new message with previous message instead of adding a new one
            messages[messages.length-1].content += '\n' + msg.content;
        }
        else {
            messages.push(msg);
        }
        prev_role = msg.role;
        
    }
    if (messages.length > 0 && messages[0].role !== 'user') {
        messages.unshift(filler); // anthropic requires user message to start
    }
    if (messages.length === 0) {
        messages.push(filler);
    }
    return messages;
}