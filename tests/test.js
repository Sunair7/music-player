// Run with: node tests/test.js
const assert = require('node:assert');
const { splitName, pairKey, listFade, linkedPairs, removeFromList, loudEdges, fadeCurve, transition, isAlbumPair, fadeBetween, trimBounds, levelGain, readTags, shuffled, setOrder, enqueue, moveInQueue, removeFromQueue } = require('../docs/lib.js');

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
const mixed = setOrder(queue, 'shuffle', (ids, first) => shuffled(ids, first, () => 0));
assert.strictEqual(mixed.ids[mixed.index], 2);
assert.deepStrictEqual([...mixed.ids].sort(), [1, 2, 3, 4]);
assert.deepStrictEqual(setOrder(mixed, null), queue);
// Switching from one order to another keeps the first order to return to.
assert.deepStrictEqual(setOrder(setOrder(mixed, 'smart', (ids) => [...ids].reverse()), null).ids, queue.ids);
assert.strictEqual(enqueue(mixed, 4, true).mode, 'shuffle');
assert.strictEqual(moveInQueue(mixed, 1, 2).mode, 'shuffle');
assert.strictEqual(removeFromQueue(mixed, 4).mode, 'shuffle');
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

// Smart order
const { mixInfo, clash, smartOrder } = require('../docs/analysis.js');
const made = (bpm, tonic, mode, extra) => ({ analysis: { bpm, beats: [], key: { tonic, mode } }, ...extra });
const values = mixInfo;
assert.strictEqual(clash(values(made(62, 7, 'minor')), values(made(124, 7, 'minor'))), 0); // half tempo
assert(clash(values(made(120, 0, 'major')), values(made(120, 7, 'major')))
  < clash(values(made(120, 0, 'major')), values(made(120, 6, 'major'))));

const library = new Map([
  [1, made(120, 0, 'major')], [2, made(80, 6, 'major')], [3, made(121, 7, 'major')], [4, made(81, 1, 'major')],
]);
const never = () => false;
assert.deepStrictEqual(smartOrder([1, 2, 3, 4], 1, (id) => library.get(id), never), [1, 3, 2, 4]);
// Linked songs stay together even if they clash, but the playing song stays first.
const linked = (a, b) => a === library.get(3) && b === library.get(4);
const together = smartOrder([1, 2, 3, 4], 1, (id) => library.get(id), linked);
assert.strictEqual(together.indexOf(4), together.indexOf(3) + 1);
assert.strictEqual(smartOrder([1, 2, 3, 4], 2, (id) => library.get(id), linked)[0], 2);
assert.deepStrictEqual(smartOrder([1, 2], 1, (id) => library.get(id), () => true), [1, 2]); // circle
assert.deepStrictEqual(smartOrder([], undefined, never, never), []);
assert.strictEqual(smartOrder([1, 5], 5, (id) => library.get(id) || {}, never)[0], 5); // not analysed

// 1000 songs: nothing lost, far better than the original order, and quick.
let dice = 7;
const roll = (n) => { dice = (dice * 16807) % 2147483647; return dice % n; };
const many = Array.from({ length: 1000 }, () => made(70 + roll(100), roll(12), roll(2) ? 'major' : 'minor'));
const everyId = many.map((_, i) => i);
const began = Date.now();
const sorted = smartOrder(everyId, 500, (id) => many[id], never);
const took = Date.now() - began;
const total = (ids) => ids.slice(1).reduce((sum, id, i) => sum + clash(values(many[ids[i]]), values(many[id])), 0);
assert.strictEqual(sorted[0], 500);
assert.deepStrictEqual([...sorted].sort((a, b) => a - b), everyId);
assert(total(sorted) < total(everyId) / 5, `${total(sorted)} against ${total(everyId)}`);
console.log(`smart order of 1000 songs: ${took} ms, clash ${Math.round(total(everyId))} -> ${Math.round(total(sorted))}`);

// Playlists: a crossfade belongs to a pair, and 0 (off) counts as saved.
const mixtape = { id: 1, name: 'x', ids: [1, 2, 11, 3], fades: { [pairKey(1, 2)]: 0.5, [pairKey(2, 11)]: 0, [pairKey(3, 1)]: 4 } };
assert.strictEqual(listFade(mixtape, 1, 2), 0.5);
assert.strictEqual(listFade(mixtape, 2, 11), 0);
assert.strictEqual(listFade(mixtape, 2, 1), undefined);
assert.strictEqual(listFade(undefined, 1, 2), undefined);
assert.deepStrictEqual([...linkedPairs(mixtape)], [[1, 2], [2, 11]]); // 3 and 1 are not neighbours
assert.deepStrictEqual(removeFromList(mixtape, 1), { id: 1, name: 'x', ids: [2, 11, 3], fades: { '2>11': 0 } });

// Names of files without tags
for (const [name, title, artist] of [
  ['The Weeknd - Open Hearts (Audio).mp3', 'Open Hearts', 'The Weeknd'],
  ['A - B (feat. C) [Official Music Video].mp3', 'B (feat. C)', 'A'],
  ['X - Y (Lyric Video).m4a', 'Y', 'X'],
  ['03 - Intro.mp3', 'Intro', ''],
  ['Self-Titled.mp3', 'Self-Titled', ''],
  ['(Audio).mp3', '(Audio)', ''],
]) assert.deepStrictEqual(splitName(name), { title, artist });

// Lyrics (invented words)
const { parseLyrics, lineAt, pickLyrics } = require('../docs/lib.js');
const timed = parseLyrics('[ar:Nobody]\n[00:10.50] first\n[00:05.00][01:00.00]again [x]\n[00:20.00]\nno time');
assert.deepStrictEqual(timed, [{ time: 5, text: 'again [x]' }, { time: 10.5, text: 'first' }, { time: 20, text: '' }, { time: 60, text: 'again [x]' }]);
assert.deepStrictEqual([0, 5, 12, 99].map((t) => lineAt(timed, t)), [-1, 0, 1, 3]);
const record = (duration, plainLyrics, syncedLyrics, instrumental = false) => ({ duration, plainLyrics, syncedLyrics, instrumental });
assert.deepStrictEqual(pickLyrics([record(100, 'a', null), record(102, 'b', '[00:01.00]b')], 100, true), { plain: 'b', synced: '[00:01.00]b' });
assert.deepStrictEqual(pickLyrics([record(140, 'other', '[00:01.00]other')], 100, true), { plain: 'other', synced: '' }); // another version
assert.strictEqual(pickLyrics([record(140, 'other', null)], 100, false), null); // maybe another song
assert.deepStrictEqual(pickLyrics([record(100, null, null, true), record(140, 'w', null)], 100, true), { plain: 'w', synced: '' });
assert.deepStrictEqual(pickLyrics([record(100, null, null, true)], 100, true), { instrumental: true });
assert.strictEqual(pickLyrics([], 100, true), null);

// Backup: found again by name and size although the ids differ; missing songs drop out.
const { makeBackup, readBackup, fromAndroid, mainColour, loudness } = require('../docs/lib.js');
const old = [{ id: 1, name: 'a.mp3', size: 5, title: 'A', artist: 'X', album: '', fade: 2, into: 2 },
  { id: 2, name: 'b.mp3', size: 6, title: 'B', artist: '', album: '', lyrics: { plain: 'w', synced: '' } },
  { id: 3, name: 'c.mp3', size: 7, title: 'C', artist: '', album: '' }];
const saved = JSON.parse(JSON.stringify(makeBackup(old, [{ id: 9, name: 'L', ids: [1, 3, 2], fades: { '1>2': 0.5, '3>2': 1, '2>1': 99 } }], {}, [])));
const back = readBackup(saved, [{ id: 20, name: 'b.mp3', size: 6, title: 'b', media: 8 }, { id: 10, name: 'a.mp3', size: 5, title: 'a' }]);
assert.deepStrictEqual(back.lists, [{ id: 9, name: 'L', ids: [10, 20], fades: { '10>20': 0.5, '20>10': 12 } }]);
assert.strictEqual(back.missing, 1);
assert.deepStrictEqual([back.changed[0].id, back.changed[0].into, back.changed[0].fade, back.changed[1].media, back.changed[1].lyrics.plain], [10, 20, 2, 8, 'w']);
assert.throws(() => readBackup({ songs: [] }, []));

// Android's made-up titles, artists and albums are not real tags.
const file = { name: 'The Weeknd - Open Hearts (Audio).mp3', title: 'The Weeknd - Open Hearts (Audio)', artist: '<unknown>', album: 'My music', folder: 'Music/My music/', size: 1, track: 0, length: 3 };
const plainSong = fromAndroid(file);
assert.deepStrictEqual([plainSong.title, plainSong.artist, plainSong.album], ['Open Hearts', 'The Weeknd', '']);
const tagged = fromAndroid({ ...file, title: 'T', artist: 'Y', album: 'Z', track: 1003 });
assert.deepStrictEqual([tagged.title, tagged.artist, tagged.album, tagged.track], ['T', 'Y', 'Z', 3]);

// Colours: red is about 29 degrees in OKLCH, grey has no colour.
const red = mainColour([255, 0, 0, 255, 128, 128, 128, 255]);
assert(Math.abs(red.hue - 29) < 2 && red.tint > 0.1);
assert(mainColour([128, 128, 128, 255]).tint < 0.001);
assert.deepStrictEqual(loudness(new Float32Array([9, 0.5, -0.5, 1, 1]), 1, 1, 4, 2), [0.5, 1]);

console.log('all checks passed');
