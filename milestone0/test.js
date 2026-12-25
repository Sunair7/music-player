// Run with: node milestone0/test.js
const assert = require('node:assert');
const { trimBounds, fadeCurve, clampFade } = require('./lib.js');

const rate = 1000;
const song = new Float32Array(1000).fill(0.5);
song.fill(0, 0, 30);
song.fill(0, 950);
assert.deepStrictEqual(trimBounds([song], rate), [0.03, 0.95]);

// Long silence is only trimmed up to the cap, at both ends.
assert.deepStrictEqual(trimBounds([new Float32Array(1000)], rate), [0.1, 0.9]);

// Sound in either channel counts.
const left = new Float32Array(1000);
const right = new Float32Array(1000).fill(0.5);
assert.deepStrictEqual(trimBounds([left, right], rate), [0, 1]);

// Equal power: in² + out² = 1 at every point.
const up = fadeCurve(true);
const down = fadeCurve(false);
up.forEach((v, i) => assert(Math.abs(v * v + down[i] * down[i] - 1) < 1e-6));

assert.strictEqual(clampFade(12, 200, 200), 12);
assert.strictEqual(clampFade(12, 10, 200), 5);
assert.strictEqual(clampFade(0, 200, 200), 0);

console.log('all checks passed');
