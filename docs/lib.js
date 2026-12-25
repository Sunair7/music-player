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

if (typeof module !== 'undefined') {
  module.exports = { parseLyrics, lineAt, pickLyrics, splitName, pairKey, listFade, linkedPairs, removeFromList, loudEdges, fadeCurve, transition, isAlbumPair, fadeBetween, trimBounds, levelGain, readTags, shuffled, setOrder, enqueue, moveInQueue, removeFromQueue };
}
