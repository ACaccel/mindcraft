// The parts of "bot add" that need more than a shell. It prints to stdout and writes no file.
// Usage: node add_bot.mjs uuid <name> | template <name> | whitelist <name> < whitelist.json
/* global process */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';

/**
 * The UUID a server in offline mode, or an auth mod, gives a name without an account: what Java's
 * UUID.nameUUIDFromBytes makes of "OfflinePlayer:<name>".
 */
export function offlineUuid(name) {
    const bytes = createHash('md5').update(`OfflinePlayer:${name}`).digest();
    bytes[6] = (bytes[6] & 0x0f) | 0x30; // version 3
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // IETF variant
    return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/** @returns {Object[]} the whitelist with the name in it, as it was when the name already is. */
export function withWhitelisted(entries, name) {
    if (!Array.isArray(entries)) throw new Error('The whitelist is not a JSON list.');
    const uuid = offlineUuid(name);
    const found = entries.find(entry => entry.name?.toLowerCase() === name.toLowerCase());
    if (!found) return [...entries, { uuid, name }];
    if (found.uuid !== uuid)
        throw new Error(`${found.name} is whitelisted with another UUID, as an account is. Choose another name.`);
    return entries;
}

export function botTemplate(name) {
    return {
        name,
        nicknames: [],
        persona: '（請把這段改成角色設定：扮演誰、有人問名字時怎麼回答、個性和喜好。）遊戲 ID 是 $NAME。',
    };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const [command, name] = process.argv.slice(2);
    const commands = {
        uuid: () => offlineUuid(name),
        template: () => JSON.stringify(botTemplate(name), null, 4),
        whitelist: () => JSON.stringify(withWhitelisted(JSON.parse(readFileSync(0, 'utf8')), name), null, 2),
    };
    if (!Object.hasOwn(commands, command) || !name) {
        console.error('Usage: node add_bot.mjs uuid|template|whitelist <name>');
        process.exit(1);
    }
    try {
        console.log(commands[command]());
    } catch (error) {
        console.error(`add_bot: ${error.message}`);
        process.exit(1);
    }
}
