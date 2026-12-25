// Run with: node tests/test.js
const assert = require('node:assert');
const { loudEdges, fadeCurve, transition, isAlbumPair, fadeBetween, trimBounds, levelGain, readTags, shuffled, setShuffle, enqueue, moveInQueue, removeFromQueue } = require('../docs/lib.js');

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

// Analysis: drum-like clicks at a known tempo, and chords in a known key.
const { analyze, camelot, tempoAndKey, beatTimes } = require('../docs/analysis.js');
const hz = 11025;
function clicks(bpm, first, seconds) {
  const out = new Float32Array(hz * seconds);
  let seed = 1;
  for (let t = first; t < seconds - 0.1; t += 60 / bpm) {
    for (let i = 0; i < 400; i++) {
      seed = (seed * 16807) % 2147483647;
      out[Math.round(t * hz) + i] = (seed / 2147483647 - 0.5) * Math.exp(-i / 80);
    }
  }
  return out;
}
for (const bpm of [75, 93.5, 120, 171]) {
  const found = analyze(clicks(bpm, 0.37, 40), hz);
  assert(Math.abs(found.bpm - bpm) < 0.6, `tempo ${found.bpm} for ${bpm}`);
  // Beats in the middle of the song land on the clicks.
  for (const t of found.beats.slice(5, -5)) {
    const off = (t - 0.37) / (60 / bpm);
    assert(Math.abs(off - Math.round(off)) * (60 / bpm) < 0.03, `beat at ${t} for ${bpm}`);
  }
}
function chords(list) {
  const out = new Float32Array(hz * 2 * list.length);
  list.forEach((notes, c) => {
    for (let i = 0; i < hz * 2; i++) {
      out[c * hz * 2 + i] = notes.reduce((sum, n) => sum + Math.sin((2 * Math.PI * 440 * 2 ** ((n - 69) / 12) * i) / hz), 0) / 6;
    }
  });
  return out;
}
const C = [60, 64, 67], F = [65, 69, 72], G = [67, 71, 74], Am = [57, 60, 64], Dm = [62, 65, 69], E = [64, 68, 71];
assert.deepStrictEqual(analyze(chords([C, F, G, C]), hz).key, { tonic: 0, mode: 'major' });
assert.deepStrictEqual(analyze(chords([Am, Dm, E, Am]), hz).key, { tonic: 9, mode: 'minor' });
assert.deepStrictEqual(analyze(new Float32Array(hz * 5), hz), { bpm: 0, beats: [], key: null });
assert.deepStrictEqual(analyze(new Float32Array(10), hz), { bpm: 0, beats: [], key: null });

assert.deepStrictEqual([[0, 'major'], [7, 'major'], [9, 'minor'], [4, 'minor']].map(([tonic, mode]) => camelot({ tonic, mode })),
  ['8B', '9B', '8A', '9A']);

// Corrections
const found = { analysis: { bpm: 100, beats: [0.5, 1.1], key: null } };
assert.strictEqual(beatTimes(found, 5), found.analysis.beats);
assert.strictEqual(tempoAndKey({ ...found, manual: { bpm: 50 } }).bpm, 50);
assert.deepStrictEqual(beatTimes({ ...found, manual: { bpm: 60 } }, 3), [0.5, 1.5, 2.5]);
assert.deepStrictEqual(beatTimes({ ...found, manual: { anchor: 1.5, bpm: 60 } }, 3), [0.5, 1.5, 2.5]);

// Songs that run into each other are loud at the edges; a faded ending is not.
const loudSong = new Float32Array(4000).fill(0.3);
assert.deepStrictEqual(loudEdges([loudSong], 1000, 0, 4), { loudStart: true, loudEnd: true });
const fadedOut = loudSong.map((v, i) => (i > 3000 ? v * Math.max(0, (3700 - i) / 700) : v));
assert.deepStrictEqual(loudEdges([fadedOut], 1000, 0, 4), { loudStart: true, loudEnd: false });

// Which crossfade applies
assert.strictEqual(fadeBetween({}, {}, false, 6), 6);
assert.strictEqual(fadeBetween({}, {}, true, 6), 0);
assert.strictEqual(fadeBetween(track('A', 1), track('A', 2), false, 6), 0);
assert.strictEqual(fadeBetween({ fade: 0.5 }, {}, true, 6), 0.5);
assert.strictEqual(fadeBetween({ fade: 0 }, {}, false, 6), 0);

console.log('all checks passed');
