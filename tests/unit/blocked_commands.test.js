// Commands taken away from the model with blocked_actions. In a file of its own: blocking changes the command
// list of the whole process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blacklistCommands, getCommand, getStateCommand, commandExists } from '../../src/agent/commands/index.js';

test('!stats and !inventory can be blocked, and the prompt is still filled in with what they answer', () => {
    const stats = getCommand('!stats');
    const inventory = getCommand('!inventory');
    assert.ok(stats && inventory);
    const warn = console.warn;
    console.warn = () => {};
    try {
        blacklistCommands(['!stats', 'inventory', '!stop', '!goal']);
    } finally {
        console.warn = warn;
    }
    assert.equal(commandExists('!stats'), false, 'the model can not call it');
    assert.equal(commandExists('!inventory'), false);
    assert.equal(getStateCommand('!stats'), stats, 'what $STATS is made of is kept');
    assert.equal(getStateCommand('!inventory'), inventory);
    // stopping and setting a goal stay, whatever the settings say
    assert.ok(commandExists('!stop') && commandExists('!goal'));
    // a command that is not blocked is found the same way
    assert.equal(getStateCommand('!entities'), getCommand('!entities'));
});
