import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offlineUuid, withWhitelisted } from '../../deploy/add_bot.mjs';
import { joinCommand } from '../../src/agent/join_command.js';

test('the offline UUID is the one Java makes of OfflinePlayer:<name>', () => {
    assert.equal(offlineUuid('Notch'), 'b50ad385-829d-3141-a216-7e7d7539ba7f');
});

test('a name is added to the whitelist once, and never over an account', () => {
    const added = withWhitelisted([], 'Notch');
    assert.deepEqual(added, [{ uuid: offlineUuid('Notch'), name: 'Notch' }]);
    assert.deepEqual(withWhitelisted(added, 'Notch'), added);
    assert.throws(() => withWhitelisted([{ uuid: 'other', name: 'Notch' }], 'notch'), /another UUID/);
});

test('a bot logs in with its own password, and else with the shared join command', () => {
    const env = { MC_PASSWORD_Bot_a: 'secret', MC_JOIN_COMMAND: '/login shared' };
    assert.equal(joinCommand('Bot_a', env), '/login secret');
    assert.equal(joinCommand('Bot_b', env), '/login shared');
    assert.equal(joinCommand('Bot_b', {}), undefined);
});
