// Pure functions (no browser UI). Used by the app and by tests/test.js.

// Where the sound really begins and ends, in seconds. MP3 files often carry a few
// milliseconds of silence at both ends. The cap protects intentional quiet parts.
function trimBounds(channels, sampleRate, maxTrim = 0.1, threshold = 0.01) {
  const length = channels[0].length;
  const cap = Math.min(length, Math.round(maxTrim * sampleRate));
  const silent = (i) => channels.every((c) => Math.abs(c[i]) < threshold);
  let start = 0;
  while (start < cap && silent(start)) start++;
  let end = length;
  while (length - end < cap && end > start && silent(end - 1)) end--;
  return [start / sampleRate, end / sampleRate];
}

// Whether a song is still loud at its very start and very end (above -25 dB).
// Loud into loud means the two were made to run together, like neighbouring album
// tracks. A normal ending fades or rings out. Works without any tags.
function loudEdges(channels, sampleRate, from, to, window = 0.25) {
  const loud = (start) => {
    const first = Math.max(0, Math.round(start * sampleRate));
    const last = Math.min(channels[0].length, first + Math.round(window * sampleRate));
    let sum = 0, count = 0;
    for (const c of channels) for (let i = first; i < last; i++, count++) sum += c[i] * c[i];
    return count > 0 && Math.sqrt(sum / count) > 0.056;
  };
  return { loudStart: loud(from), loudEnd: loud(to - window) };
}

// Volume multiplier that brings a song near a common loudness, without clipping.
function levelGain(channels, target = 0.12) {
  let sum = 0, count = 0, peak = 0;
  for (const c of channels) {
    for (let i = 0; i < c.length; i++) {
      const v = Math.abs(c[i]);
      if (v > peak) peak = v;
      sum += v * v;
      count++;
    }
  }
  const rms = Math.sqrt(sum / count);
  if (!rms) return 1;
  return Math.min(Math.max(target / rms, 0.4), 2, 1 / peak);
}

// Equal-power fade, so loudness does not dip in the middle of a crossfade.
function fadeCurve(fadeIn, points = 128) {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = ((i / (points - 1)) * Math.PI) / 2;
    curve[i] = fadeIn ? Math.sin(x) : Math.cos(x);
  }
  return curve;
}

// When the next song starts and how long the fade lasts. `current` is the playing
// song: {startAt, end, fadeIn, length}. A fade takes at most half of either song, never
// overlaps the current song's own fade-in, and shrinks if there is little time left.
function transition(current, now, wanted, nextLength) {
  const fade = Math.max(0, Math.min(wanted, current.length / 2, nextLength / 2));
  const startAt = Math.max(current.end - fade, now, current.startAt + current.fadeIn);
  return { startAt, fade: Math.max(0, Math.min(fade, current.end - startAt)) };
}

// Consecutive tracks of one album are meant to flow together, so they are not faded.
function isAlbumPair(a, b) {
  return Boolean(a.album) && a.album === b.album && a.track > 0 && b.track === a.track + 1;
}

// The picture inside an APIC frame: text encoding, MIME type, picture type,
// description, then the image bytes.
function readPicture(frame) {
  const mimeEnd = frame.indexOf(0, 1);
  if (mimeEnd < 0) return undefined;
  const type = String.fromCharCode(...frame.subarray(1, mimeEnd));
  const wide = frame[0] === 1 || frame[0] === 2; // UTF-16 ends with two zero bytes
  let at = mimeEnd + 2;
  while (at < frame.length && (frame[at] || (wide && frame[at + 1]))) at += wide ? 2 : 1;
  const data = frame.subarray(at + (wide ? 2 : 1));
  return data.length && type.startsWith('image/') ? { type, data } : undefined;
}

// Crossfade in seconds from song `a` into song `b`. A length the user saved for `a`
// always wins; otherwise songs that belong together join directly.
function fadeBetween(a, b, seamless, usual) {
  return a.fade ?? (seamless || isAlbumPair(a, b) ? 0 : usual);
}

// Title, artist, album, track number and cover from an ID3v2.3/2.4 tag (the usual MP3 tag).
// shortcut: no ID3v1/v2.2, M4A or FLAC tags, the file name is shown instead.
function readTags(bytes) {
  const tags = {};
  if (String.fromCharCode(...bytes.subarray(0, 3)) !== 'ID3') return tags;
  const version = bytes[3];
  if (version !== 3 && version !== 4) return tags;
  const syncsafe = (at) => (bytes[at] << 21) | (bytes[at + 1] << 14) | (bytes[at + 2] << 7) | bytes[at + 3];
  const plain = (at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  const names = { TIT2: 'title', TPE1: 'artist', TALB: 'album', TRCK: 'track' };
  const encodings = ['windows-1252', 'utf-16', 'utf-16be', 'utf-8'];
  const end = Math.min(bytes.length, 10 + syncsafe(6));
  let at = 10;
  if (bytes[5] & 0x40) at += version === 4 ? syncsafe(at) : plain(at) + 4; // extended header
  while (at + 10 <= end) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = version === 4 ? syncsafe(at + 4) : plain(at + 4);
    if (!size || at + 10 + size > end) break;
    if (id === 'APIC' && !tags.cover) {
      const picture = readPicture(bytes.subarray(at + 10, at + 10 + size));
      if (picture) tags.cover = picture;
    }
    if (names[id]) {
      const decoder = new TextDecoder(encodings[bytes[at + 10]] || 'utf-8');
      const value = decoder.decode(bytes.subarray(at + 11, at + 10 + size)).split('\0')[0].trim();
      if (value) tags[names[id]] = value;
    }
    at += 10 + size;
  }
  if (tags.track) tags.track = parseInt(tags.track, 10) || 0;
  return tags;
}

// Keeps `first` at the front and shuffles the rest.
function shuffled(ids, first, random = Math.random) {
  const rest = ids.filter((id) => id !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return rest.length === ids.length ? rest : [first, ...rest];
}

// The queue is {ids, index, original, mode}. `original` is the order before Shuffle or
// Smart (`mode`), or null. `arrange(ids, current)` returns the new order, current first.
// Title and artist from a file name such as "Artist - Title (Official Audio).mp3".
function splitName(name) {
  const base = name.replace(/\.[^.]+$/, '');
  const clean = base.replace(/\s*[([](?:official\s+)?(?:music\s+|lyrics?\s+)?(?:audio|video|lyrics?|visuali[sz]er)\b[^)\]]*[)\]]/gi, '').trim() || base;
  const parts = /^(.+?)\s+[-–]\s+(.+)$/.exec(clean);
  if (!parts) return { title: clean, artist: '' };
  return /^\d+$/.test(parts[1]) ? { title: parts[2], artist: '' } : { title: parts[2], artist: parts[1] };
}

// Playlists: {id, name, ids, fades}. A crossfade belongs to a pair of songs, so one song
// can blend differently in each playlist and a pair keeps its value when it is moved.
const pairKey = (a, b) => `${a}>${b}`;
const listFade = (list, a, b) => (list ? list.fades[pairKey(a, b)] : undefined);

// Neighbours with a saved crossfade, as song -> next song.
function linkedPairs(list) {
  const links = new Map();
  if (list) list.ids.forEach((id, i) => { if (listFade(list, id, list.ids[i + 1]) !== undefined) links.set(id, list.ids[i + 1]); });
  return links;
}

function removeFromList(list, id) {
  const fades = Object.fromEntries(Object.entries(list.fades).filter(([key]) => !key.split('>').includes(String(id))));
  return { ...list, ids: list.ids.filter((x) => x !== id), fades };
}

function setOrder(queue, mode, arrange) {
  const current = queue.ids[queue.index];
  const base = queue.original || queue.ids;
  if (mode) return { ids: arrange(base, current), index: 0, original: base, mode };
  return { ids: base, index: Math.max(0, base.indexOf(current)), original: null };
}

// A song appears in the queue only once, so adding it again moves it.
function enqueue(queue, id, next) {
  const current = queue.ids[queue.index];
  if (id === current) return queue;
  const ids = queue.ids.filter((x) => x !== id);
  ids.splice(next ? ids.indexOf(current) + 1 : ids.length, 0, id);
  const original = queue.original && [...queue.original.filter((x) => x !== id), id];
  return { ...queue, ids, index: Math.max(0, ids.indexOf(current)), original };
}

function moveInQueue(queue, from, to) {
  const current = queue.ids[queue.index];
  const ids = [...queue.ids];
  ids.splice(to, 0, ...ids.splice(from, 1));
  return { ...queue, ids, index: Math.max(0, ids.indexOf(current)) };
}

function removeFromQueue(queue, id) {
  const at = queue.ids.indexOf(id);
  if (at < 0) return queue;
  const ids = queue.ids.filter((x) => x !== id);
  const index = Math.max(0, Math.min(at < queue.index ? queue.index - 1 : queue.index, ids.length - 1));
  return { ...queue, ids, index, original: queue.original && queue.original.filter((x) => x !== id) };
}

// Timed lyrics (LRC: "[01:23.45] words") -> [{time, text}] in order.
function parseLyrics(text) {
  const lines = [];
  for (const row of (text || '').split(/\r?\n/)) {
    const [stamps] = /^(?:\s*\[\d+:\d+(?:[.:]\d+)?\])*/.exec(row);
    for (const [, minutes, seconds] of stamps.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)) {
      lines.push({ time: minutes * 60 + Number(seconds.replace(':', '.')), text: row.slice(stamps.length).trim() });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

// The line being sung, -1 before the first one.
const lineAt = (lines, time) => lines.findLastIndex((x) => x.time <= time);

// The best of the records found. Another length means another version of the song: then the
// times would be wrong, so only the words are used. sure = the artist is known; without that
// the length has to match, or it may be a different song with the same name.
function pickLyrics(records, length, sure) {
  const off = (r) => Math.abs(r.duration - length);
  const close = (r) => off(r) <= 3;
  const words = (r) => r.plainLyrics || r.syncedLyrics;
  const rank = (r) => (!words(r) ? 3 : !close(r) ? 2 : r.syncedLyrics ? 0 : 1);
  const [best] = records
    .filter((r) => (words(r) ? sure || close(r) : r.instrumental && close(r)))
    .sort((a, b) => rank(a) - rank(b) || off(a) - off(b));
  if (!best) return null;
  if (!words(best)) return { instrumental: true };
  return {
    plain: best.plainLyrics || parseLyrics(best.syncedLyrics).map((x) => x.text).join('\n'),
    synced: (close(best) && best.syncedLyrics) || '',
  };
}

// Loudest sample in each of `bars` equal parts, from 0 to 1. Looks at a few hundred
// samples per bar, which is plenty for a picture.
function loudness(samples, rate, from, length, bars) {
  const first = Math.floor(from * rate), size = (length * rate) / bars;
  const stride = Math.max(1, Math.floor(size / 400));
  const shape = Array.from({ length: bars }, (_, bar) => {
    let top = 0;
    const end = Math.min(samples.length, first + Math.floor((bar + 1) * size));
    for (let i = first + Math.floor(bar * size); i < end; i += stride) top = Math.max(top, Math.abs(samples[i]));
    return top;
  });
  const most = Math.max(...shape) || 1;
  return shape.map((x) => x / most);
}

// The main colour of a picture as {hue, tint} in OKLCH, from its RGBA pixels. Counts how
// much colour there is per direction, so a small bright area beats a large grey one.
function mainColour(pixels) {
  const linear = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const bins = Array.from({ length: 12 }, () => ({ a: 0, b: 0, sum: 0 }));
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = [linear(pixels[i]), linear(pixels[i + 1]), linear(pixels[i + 2])];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const x = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const y = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    const colour = Math.hypot(x, y);
    const bin = bins[Math.floor(((Math.atan2(y, x) / Math.PI + 1) / 2) * 12) % 12];
    bin.a += x * colour; bin.b += y * colour; bin.sum += colour;
  }
  const best = bins.reduce((one, other) => (other.sum > one.sum ? other : one));
  const share = best.sum / (pixels.length / 4); // mean colourfulness; a grey picture has about 0
  return { hue: (Math.atan2(best.b, best.a) * 180 / Math.PI + 360) % 360, tint: Math.min(0.11, share * 4) };
}

// --- Backup ------------------------------------------------------------------------------
// Everything the user made, without the music. Songs are recognised by file name and size,
// so a backup fits any copy of the app that has the same files.
const songKey = (song) => `${song.name}|${song.size}`;

function makeBackup(songs, lists, settings, removed) {
  return {
    app: 'mix', version: 1, settings, removed,
    songs: songs.map(({ id, name, size, title, artist, album, fade, into, manual, analysis, lyrics }) => (
      { id, name, size, title, artist, album, fade, into, manual, analysis, lyrics })),
    lists,
  };
}

// Fits a backup to the songs that are here. Returns {changed: songs with their restored
// details, lists, missing: number of songs that are not here}. Throws if it is no backup.
function readBackup(data, songs) {
  if (!data || data.app !== 'mix' || !Array.isArray(data.songs) || !Array.isArray(data.lists)) throw new Error('this is not a backup of this app');
  if (data.version !== 1) throw new Error('it was made by a newer version of the app');
  const here = new Map(songs.map((s) => [songKey(s), s]));
  const ids = new Map(); // id in the backup -> id here
  for (const old of data.songs) if (here.has(songKey(old))) ids.set(old.id, here.get(songKey(old)).id);
  const length = (x) => (Number.isFinite(x) ? Math.min(12, Math.max(0, x)) : undefined);
  const changed = [];
  for (const old of data.songs) {
    const song = here.get(songKey(old));
    if (!song) continue;
    const next = { ...song };
    for (const name of ['title', 'artist', 'album']) if (typeof old[name] === 'string') next[name] = old[name];
    for (const name of ['manual', 'analysis', 'lyrics']) if (old[name] && typeof old[name] === 'object') next[name] = old[name];
    if (length(old.fade) !== undefined) next.fade = length(old.fade);
    if (ids.has(old.into)) next.into = ids.get(old.into);
    changed.push(next);
  }
  const lists = data.lists.map((list) => {
    const fades = {};
    for (const [pair, fade] of Object.entries(list.fades || {})) {
      const [a, b] = pair.split('>').map((id) => ids.get(Number(id)));
      if (a !== undefined && b !== undefined && length(fade) !== undefined) fades[pairKey(a, b)] = length(fade);
    }
    return { id: Number(list.id), name: String(list.name), ids: (list.ids || []).filter((id) => ids.has(id)).map((id) => ids.get(id)), fades };
  });
  return { changed, lists, missing: data.songs.length - ids.size };
}

// What Android knows about a file, in the app's own form. For files without tags Android
// makes up a title (the file name) and an album (the folder).
function fromAndroid({ name, title, artist, album, folder, size, track, length }) {
  const plain = !title || title === name.replace(/\.[^.]+$/, '');
  const known = artist && artist !== '<unknown>' ? artist : '';
  const named = splitName(name);
  const path = folder.split('/').filter(Boolean);
  return {
    name, size, length, track: track % 1000 || 0, linked: true,
    title: plain ? named.title : title,
    artist: known || (plain ? named.artist : ''),
    album: album && album !== '<unknown>' && album !== path[path.length - 1] ? album : '',
  };
}

if (typeof module !== 'undefined') {
  module.exports = { songKey, makeBackup, readBackup, fromAndroid, mainColour, loudness, parseLyrics, lineAt, pickLyrics, splitName, pairKey, listFade, linkedPairs, removeFromList, loudEdges, fadeCurve, transition, isAlbumPair, fadeBetween, trimBounds, levelGain, readTags, shuffled, setOrder, enqueue, moveInQueue, removeFromQueue };
}
