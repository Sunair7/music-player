// Run with: node tests/test.js
const assert = require('node:assert');
const { trimBounds, levelGain, readTags, shuffled, setShuffle, enqueue, removeFromQueue } = require('../docs/lib.js');

// Trimming
const song = new Float32Array(1000).fill(0.5);
song.fill(0, 0, 30);
song.fill(0, 950);
assert.deepStrictEqual(trimBounds([song], 1000), [0.03, 0.95]);

// Volume: silence unchanged, quiet boosted at most 2x, loud turned down, no clipping.
assert.strictEqual(levelGain([new Float32Array(10)]), 1);
assert.strictEqual(levelGain([new Float32Array(10).fill(0.01)]), 2);
assert(Math.abs(levelGain([new Float32Array(10).fill(0.24)]) - 0.5) < 1e-6);
const spiky = new Float32Array(1000).fill(0.01);
spiky[0] = 0.8;
assert(levelGain([spiky]) <= 1.25 + 1e-6);

// Tags: UTF-8, UTF-16 (Hindi), "3/12" track numbers, v2.3 and v2.4.
function tag(version, frames) {
  const body = [];
  for (const [id, encoding, bytes] of frames) {
    const size = bytes.length + 1;
    body.push(...Buffer.from(id), 0, 0, 0, size, 0, 0, encoding, ...bytes);
  }
  return Uint8Array.from([...Buffer.from('ID3'), version, 0, 0, 0, 0, 0, body.length, ...body]);
}
for (const version of [3, 4]) {
  const tags = readTags(tag(version, [
    ['TIT2', 3, Buffer.from('Blinding Lights')],
    ['TPE1', 1, Buffer.from('\ufeffगीत', 'utf16le')],
    ['TRCK', 0, Buffer.from('3/12')],
  ]));
  assert.deepStrictEqual(tags, { title: 'Blinding Lights', artist: 'गीत', track: 3 });
}
assert.deepStrictEqual(readTags(Uint8Array.from(Buffer.from('not a tag'))), {});
assert.deepStrictEqual(readTags(new Uint8Array(0)), {});

// Queue
assert.deepStrictEqual(shuffled([1, 2, 3, 4], 3, () => 0)[0], 3);
assert.deepStrictEqual(shuffled([1, 2], undefined, () => 0.99), [1, 2]);
const queue = { ids: [1, 2, 3, 4], index: 1, original: null };
const mixed = setShuffle(queue, true, () => 0);
assert.strictEqual(mixed.ids[mixed.index], 2);
assert.deepStrictEqual([...mixed.ids].sort(), [1, 2, 3, 4]);
assert.deepStrictEqual(setShuffle(mixed, false), queue);
assert.deepStrictEqual(enqueue(queue, 4, true).ids, [1, 2, 4, 3]);
assert.deepStrictEqual(enqueue(queue, 1, false), { ids: [2, 3, 4, 1], index: 0, original: null });
assert.strictEqual(enqueue(queue, 2, true), queue);
assert.deepStrictEqual(removeFromQueue(queue, 1), { ids: [2, 3, 4], index: 0, original: null });
assert.deepStrictEqual(removeFromQueue({ ids: [1], index: 0, original: null }, 1), { ids: [], index: 0, original: null });

console.log('all checks passed');
