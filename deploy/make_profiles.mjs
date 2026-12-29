// Builds the profile of every listed bot: profile.json, shared by all, with the bot's own file over it.
// Usage: node make_profiles.mjs <bots dir> <bots.txt> <profile.json> <out dir>
/* global process */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

export const NAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/;
export const MAX_BOTS = 10;

/**
 * @param {string} text - the content of bots.txt: a name per line, "#" starts a comment.
 * @returns {string[]} the listed names.
 */
export function listedBots(text) {
    const names = text.split('\n').map(line => line.replace(/#.*/, '').trim()).filter(Boolean);
    if (!names.length) throw new Error('No bot is listed.');
    if (names.length > MAX_BOTS) throw new Error(`${names.length} bots are listed, at most ${MAX_BOTS} can be.`);
    const seen = new Set();
    for (const name of names) {
        if (!NAME_PATTERN.test(name))
            throw new Error(`"${name}" is not a Minecraft name: 3 to 16 of A-Z, a-z, 0-9 and _.`);
        // the server does not tell names apart by case
        if (seen.has(name.toLowerCase())) throw new Error(`"${name}" is listed twice.`);
        seen.add(name.toLowerCase());
    }
    return names;
}

/**
 * @param {Object} profile - what all bots share. "$PERSONA" in a prompt stands for the bot's persona.
 * @param {Object} bot - the bot's own file: name, nicknames, persona and any profile keys it sets differently.
 * @returns {Object} the bot's profile. Its keys win over the shared ones.
 */
export function mergeProfile(profile, bot) {
    const { persona, ...own } = bot;
    const merged = { ...profile, ...own };
    for (const [key, value] of Object.entries(merged)) {
        if (typeof value !== 'string' || !value.includes('$PERSONA')) continue;
        if (typeof persona !== 'string' || !persona) throw new Error(`${bot.name} has no "persona".`);
        // a function, so that "$" in the persona stays as written
        merged[key] = value.replaceAll('$PERSONA', () => persona);
    }
    return merged;
}

function readJson(file) {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read ${file}: ${error.message}`);
    }
}

/** Writes <outDir>/<Name>.json for every listed bot, and removes the profiles of bots no longer listed. */
export function makeProfiles(botsDir, listFile, profileFile, outDir) {
    const profile = readJson(profileFile);
    // everything is read and checked before anything is written
    const profiles = listedBots(readFileSync(listFile, 'utf8')).map(name => {
        const bot = readJson(path.join(botsDir, `${name}.json`));
        if (bot.name !== name) throw new Error(`${name}.json has the name "${bot.name}", expected "${name}".`);
        return mergeProfile(profile, bot);
    });
    mkdirSync(outDir, { recursive: true });
    for (const file of readdirSync(outDir)) {
        if (file.endsWith('.json')) rmSync(path.join(outDir, file));
    }
    for (const merged of profiles)
        writeFileSync(path.join(outDir, `${merged.name}.json`), JSON.stringify(merged, null, 4) + '\n');
    return profiles.map(merged => merged.name);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const args = process.argv.slice(2);
    if (args.length !== 4) {
        console.error('Usage: node make_profiles.mjs <bots dir> <bots.txt> <profile.json> <out dir>');
        process.exit(1);
    }
    try {
        console.log(`Profiles made for: ${makeProfiles(...args).join(', ')}`);
    } catch (error) {
        console.error(`make_profiles: ${error.message}`);
        process.exit(1);
    }
}
