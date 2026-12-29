import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { listedBots, makeProfiles, mergeProfile } from '../../deploy/make_profiles.mjs';

const deploy = fileURLToPath(new URL('../../deploy', import.meta.url));

test('the bot file wins, the persona goes into the prompts with "$" as written', () => {
    const merged = mergeProfile(
        { model: 'a', conversing: 'You are $NAME.\n$PERSONA\n$PERSONA', modes: { x: true } },
        { name: 'Bot_a', nicknames: ['A'], persona: "costs $& and $' $1", model: 'b' });
    assert.equal(merged.conversing, "You are $NAME.\ncosts $& and $' $1\ncosts $& and $' $1");
    assert.equal(merged.model, 'b');
    assert.deepEqual(merged.nicknames, ['A']);
    assert.ok(!('persona' in merged));
    assert.throws(() => mergeProfile({ conversing: '$PERSONA' }, { name: 'Bot_a' }), /no "persona"/);
});

test('the list takes comments and refuses bad, repeated or too many names', () => {
    assert.deepEqual(listedBots('# online\nBot_a\n\n  Bot_b # new\n# Bot_c\n'), ['Bot_a', 'Bot_b']);
    assert.throws(() => listedBots('ab'), /not a Minecraft name/);
    assert.throws(() => listedBots('../etc'), /not a Minecraft name/);
    assert.throws(() => listedBots('Bot_a\nbot_A'), /listed twice/);
    assert.throws(() => listedBots('# none\n'), /No bot/);
    assert.throws(() => listedBots(Array.from({ length: 11 }, (_, i) => `bot_${i}`).join('\n')), /at most 10/);
});

test('a profile is written for each listed bot, and a listed bot without a file fails', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
    const out = path.join(dir, 'out');
    const list = path.join(dir, 'bots.txt');
    writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ conversing: '$PERSONA' }));
    for (const name of ['Bot_a', 'Bot_b'])
        writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ name, persona: name }));
    const make = () => makeProfiles(dir, list, path.join(dir, 'profile.json'), out);

    writeFileSync(list, 'Bot_a\nBot_b\n');
    make();
    writeFileSync(list, 'Bot_b\n');
    make();
    assert.deepEqual(readdirSync(out), ['Bot_b.json']);
    writeFileSync(list, 'Bot_c\n');
    assert.throws(make, /Bot_c\.json/);
});

test('every bot file of the deployment gives a complete profile', () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'profiles-'));
    const list = path.join(out, 'all.txt');
    const names = readdirSync(path.join(deploy, 'bots')).map(file => file.replace(/\.json$/, ''));
    writeFileSync(list, names.join('\n'));
    makeProfiles(path.join(deploy, 'bots'), list, path.join(deploy, 'profile.json'), path.join(out, 'out'));
    for (const name of names) {
        const profile = JSON.parse(readFileSync(path.join(out, 'out', `${name}.json`), 'utf8'));
        assert.equal(profile.name, name);
        assert.ok(profile.conversing.includes('【角色】\n') && !profile.conversing.includes('$PERSONA'));
    }
});
