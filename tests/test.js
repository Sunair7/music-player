// Run with: node tests/test.js
const assert = require('node:assert');
const { fadeCurve, transition, isAlbumPair, trimBounds, levelGain, readTags, shuffled, setShuffle, enqueue, moveInQueue, removeFromQueue } = require('../docs/lib.js');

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

// Crossfade timing
const playingSong = { startAt: 100, end: 300, fadeIn: 6, length: 200 };
assert.deepStrictEqual(transition(playingSong, 110, 6, 200), { startAt: 294, fade: 6 });
assert.deepStrictEqual(transition(playingSong, 110, 0, 200), { startAt: 300, fade: 0 });
assert.deepStrictEqual(transition(playingSong, 297, 6, 200), { startAt: 297, fade: 3 }); // little time left
assert.deepStrictEqual(transition(playingSong, 305, 6, 200), { startAt: 305, fade: 0 }); // too late
assert.strictEqual(transition(playingSong, 110, 12, 10).fade, 5); // short next song
// After a seek, the fade keeps its length.
assert.deepStrictEqual(transition({ startAt: 500, end: 508, fadeIn: 0, length: 200 }, 500, 6, 200), { startAt: 502, fade: 6 });
assert.strictEqual(transition({ startAt: 0, end: 10, fadeIn: 5, length: 10 }, 0, 12, 100).startAt, 5);
const up = fadeCurve(true), down = fadeCurve(false);
up.forEach((v, i) => assert(Math.abs(v * v + down[i] * down[i] - 1) < 1e-6));

const track = (album, n) => ({ album, track: n });
assert(isAlbumPair(track('A', 1), track('A', 2)));
assert(!isAlbumPair(track('A', 2), track('A', 1)));
assert(!isAlbumPair(track('A', 1), track('B', 2)));
assert(!isAlbumPair(track('', 1), track('', 2)));
assert(!isAlbumPair(track('A', 0), track('A', 1)));

// Reordering keeps the playing song current.
assert.deepStrictEqual(moveInQueue(queue, 3, 0), { ids: [4, 1, 2, 3], index: 2, original: null });
assert.deepStrictEqual(moveInQueue(queue, 1, 3), { ids: [1, 3, 4, 2], index: 3, original: null });

// Cover art, with a Latin-1 and a UTF-16 description. Frame sizes here are below 128.
const picture = [...Buffer.from('image/png'), 0, 3];
for (const [encoding, description] of [[0, [65, 0]], [1, [0xff, 0xfe, 65, 0, 0, 0]]]) {
  const tags = readTags(tag(3, [['APIC', encoding, [...picture, ...description, 9, 8, 7]]]));
  assert.strictEqual(tags.cover.type, 'image/png');
  assert.deepStrictEqual([...tags.cover.data], [9, 8, 7]);
}

console.log('all checks passed');
