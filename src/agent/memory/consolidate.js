/**
 * Reads what the model answered when asked to store a part of the conversation.
 *
 * The answer is a JSON object, {"facts": [operations], "summary": "..."}, alone or in a code block. A profile
 * written before there were facts asks for the summary as plain text, and gets it taken as that.
 * @param {string} reply - the model's answer.
 * @returns {{summary: string, facts: Object[]} | null} null if the model answered nothing.
 * @throws {Error} if the answer set out to be the JSON object and is not one. Nothing should be stored then: a
 *     half-read answer would put its JSON in the summary, or drop the facts it meant to keep.
 */
export function parseConsolidation(reply) {
    if (typeof reply !== 'string' || reply.trim().length === 0) return null;
    let text = reply.trim();
    const fenced = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
    if (fenced) text = fenced[1].trim();
    if (!text.startsWith('{')) return { summary: reply.trim(), facts: [] };

    let data;
    try {
        data = JSON.parse(text.substring(0, text.lastIndexOf('}') + 1));
    } catch (err) {
        throw new Error(`The memory answer is not valid JSON: ${err.message}`);
    }
    if (typeof data.summary !== 'string') throw new Error('The memory answer has no "summary" text.');
    if (data.facts !== undefined && !Array.isArray(data.facts)) throw new Error('The "facts" of the memory answer are not a list.');
    return { summary: data.summary.trim(), facts: data.facts || [] };
}
