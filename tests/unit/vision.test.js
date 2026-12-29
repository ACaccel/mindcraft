import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { VisionInterpreter } from '../../src/agent/vision/vision_interpreter.js';

const MINUTE = 60000;

let made = 0;
class FakeCamera {
    constructor() { made++; }
    capture() { return Promise.resolve('shot'); }
    close() {}
}

function interpreter(allow_vision) {
    made = 0;
    const agent = { name: 'bot', bot: { lookAt: () => Promise.resolve() }, prompter: { vision_model: { sendVisionRequest: true } } };
    const vision = new VisionInterpreter(agent, allow_vision, FakeCamera);
    vision.analyzeImage = () => Promise.resolve('a wall');
    return vision;
}
const target = { block: { name: 'stone', position: new Vec3(1, 2, 3) } };

async function withClock(fn) {
    const log = console.log;
    console.log = () => {};
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000000 });
    try { await fn(); }
    finally { mock.timers.reset(); console.log = log; }
}

test('on demand, the camera starts with a look and stops after five minutes without one', () => withClock(async () => {
    const vision = interpreter('on_demand');
    assert.equal(made, 0);
    assert.match(await vision.lookAt(target), /a wall/);
    mock.timers.tick(4 * MINUTE);
    await vision.lookAt(target);
    mock.timers.tick(4 * MINUTE);
    assert.ok(vision.camera, 'a later look counts anew');
    assert.equal(made, 1);
    mock.timers.tick(2 * MINUTE);
    assert.equal(vision.camera, null);
    await vision.lookAt(target);
    assert.equal(made, 2);
    clearInterval(vision.idle_check);
}));

test('with vision always on, the camera starts at once and stays', () => withClock(() => {
    const vision = interpreter(true);
    mock.timers.tick(60 * MINUTE);
    assert.ok(vision.camera);
    clearInterval(vision.idle_check);
}));
