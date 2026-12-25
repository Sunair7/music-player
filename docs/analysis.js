// Tempo, beat positions and key from raw audio. Pure functions: they run in worker.js
// and in tests/test.js.

const KEY_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
// Krumhansl-Kessler profiles: how strongly each of the 12 notes belongs to a key.
const PROFILES = {
  major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor: [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
};

// The DJ "Camelot" code: neighbouring numbers, or the same number, mix well.
function camelot({ tonic, mode }) {
  const major = mode === 'major' ? tonic : (tonic + 3) % 12;
  return `${((major * 7 + 7) % 12) + 1}${mode === 'major' ? 'B' : 'A'}`;
}
const keyName = (key) => `${KEY_NAMES[key.tonic]} ${key.mode} (${camelot(key)})`;

// Calls `use` with the magnitude spectrum of each window of `size` samples.
function spectra(samples, size, hop, use) {
  const re = new Float32Array(size), im = new Float32Array(size), mags = new Float32Array(size / 2);
  const hann = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const cos = Float32Array.from({ length: size / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / size));
  const sin = Float32Array.from({ length: size / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / size));
  const reversed = new Uint32Array(size);
  for (let i = 1; i < size; i++) reversed[i] = (reversed[i >> 1] >> 1) | (i & 1 ? size / 2 : 0);

  for (let start = 0, frame = 0; start + size <= samples.length; start += hop, frame++) {
    for (let i = 0; i < size; i++) re[reversed[i]] = samples[start + i] * hann[i];
    im.fill(0);
    for (let span = 2; span <= size; span *= 2) { // FFT
      const half = span / 2, step = size / span;
      for (let at = 0; at < size; at += span) {
        for (let k = 0; k < half; k++) {
          const a = at + k, b = a + half;
          const x = re[b] * cos[k * step] - im[b] * sin[k * step];
          const y = re[b] * sin[k * step] + im[b] * cos[k * step];
          re[b] = re[a] - x; im[b] = im[a] - y;
          re[a] += x; im[a] += y;
        }
      }
    }
    for (let i = 0; i < size / 2; i++) mags[i] = Math.hypot(re[i], im[i]);
    use(mags, frame);
  }
}

// How suddenly the sound changes in each short step: peaks at drum hits and notes.
function onsetEnvelope(samples, size, hop) {
  const raw = [];
  const last = new Float32Array(size / 2);
  spectra(samples, size, hop, (mags) => {
    let flux = 0;
    for (let i = 0; i < mags.length; i++) {
      const v = Math.log1p(10 * mags[i]);
      if (v > last[i]) flux += v - last[i];
      last[i] = v;
    }
    raw.push(flux);
  });
  if (raw.length) raw[0] = 0;
  // Keep only what stands out from the surrounding half second or so.
  const out = new Float32Array(raw.length);
  const reach = 20;
  let sum = 0, count = 0;
  for (let i = -reach; i < raw.length; i++) {
    if (i + reach < raw.length) { sum += raw[i + reach]; count++; }
    if (i - reach - 1 >= 0) { sum -= raw[i - reach - 1]; count--; }
    if (i >= 0) out[i] = Math.max(0, raw[i] - sum / count);
  }
  return out;
}

// The beat length (in envelope steps) at which the envelope best repeats itself.
function beatPeriod(envelope, framesPerSecond) {
  const shortest = Math.floor((60 / 200) * framesPerSecond);
  const longest = Math.ceil((60 / 60) * framesPerSecond);
  const repeat = new Float32Array(longest * 2 + 2);
  for (let lag = shortest - 1; lag < repeat.length; lag++) {
    let sum = 0;
    for (let i = lag; i < envelope.length; i++) sum += envelope[i] * envelope[i - lag];
    repeat[lag] = sum / Math.max(1, envelope.length - lag);
  }
  // A lag that is not a whole number of steps spreads over two neighbours.
  const near = (lag) => Math.max(repeat[lag - 1], repeat[lag], repeat[lag + 1]);
  let best = 0, bestScore = 0;
  for (let lag = shortest; lag <= longest; lag++) {
    if (repeat[lag] < repeat[lag - 1] || repeat[lag] < repeat[lag + 1]) continue;
    // Most music sits near 120 BPM, which settles "half or double speed?".
    const octaves = Math.log2((60 * framesPerSecond) / lag / 120);
    const score = (repeat[lag] + 0.5 * near(lag * 2)) * Math.exp(-0.5 * (octaves / 0.9) ** 2);
    if (score > bestScore) { bestScore = score; best = lag; }
  }
  return best;
}

// Picks one beat per period, preferring strong onsets and a steady pace (Ellis, 2007).
function trackBeats(envelope, period) {
  let mean = 0;
  for (const v of envelope) mean += v / envelope.length;
  const score = new Float32Array(envelope.length);
  const from = new Int32Array(envelope.length).fill(-1);
  for (let t = 0; t < envelope.length; t++) {
    let best = 0, at = -1;
    for (let p = Math.max(0, t - 2 * period); p <= t - Math.round(period / 2); p++) {
      const value = score[p] - 100 * Math.log((t - p) / period) ** 2;
      if (value > best) { best = value; at = p; }
    }
    score[t] = envelope[t] / (mean || 1) + best;
    from[t] = at;
  }
  let t = envelope.length - 1;
  for (let i = Math.max(0, envelope.length - period); i < envelope.length; i++) if (score[i] > score[t]) t = i;
  const beats = [];
  for (; t >= 0; t = from[t]) beats.push(t);
  return beats.reverse();
}

function findKey(samples, rate) {
  const size = 8192;
  const chroma = new Float64Array(12);
  spectra(samples, size, size / 2, (mags) => {
    for (let i = Math.ceil((55 * size) / rate); i < (2000 * size) / rate; i++) {
      // Only peaks count: they are notes, the rest is mostly noise and drums.
      if (mags[i] <= mags[i - 1] || mags[i] < mags[i + 1]) continue;
      const shift = (0.5 * (mags[i - 1] - mags[i + 1])) / (mags[i - 1] - 2 * mags[i] + mags[i + 1]);
      const note = Math.round(12 * Math.log2(((i + shift) * rate) / size / 440)) + 69;
      chroma[note % 12] += Math.sqrt(mags[i]);
    }
  });
  const centred = (v) => {
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    return Array.from(v, (x) => x - mean);
  };
  const heard = centred(chroma);
  if (heard.every((x) => x === 0)) return null;
  let best = null, bestScore = -Infinity;
  for (const [mode, profile] of Object.entries(PROFILES)) {
    const wanted = centred(profile);
    const length = Math.hypot(...wanted);
    for (let tonic = 0; tonic < 12; tonic++) {
      const score = wanted.reduce((sum, w, i) => sum + w * heard[(tonic + i) % 12], 0) / length;
      if (score > bestScore) { bestScore = score; best = { tonic, mode }; }
    }
  }
  return best;
}

// `samples` is mono audio at `rate` (11025 Hz in the app). Beats are seconds from
// the start of the file. shortcut: assumes one steady tempo per song.
function analyze(samples, rate) {
  const size = 512, hop = 128;
  const envelope = onsetEnvelope(samples, size, hop);
  const period = envelope.length && beatPeriod(envelope, rate / hop);
  let bpm = 0, beats = [];
  if (period) {
    // A hit shows up when it reaches about three quarters into the window.
    beats = trackBeats(envelope, period).map((f) => (f * hop + size * 0.75) / rate);
    if (beats.length > 3) {
      // The slope of a straight line through all beats is the average beat length.
      const n = beats.length, middle = (n - 1) / 2;
      let top = 0, bottom = 0;
      beats.forEach((time, i) => { top += (i - middle) * time; bottom += (i - middle) ** 2; });
      bpm = Math.round((600 * bottom) / top) / 10;
    }
  }
  return { bpm, beats, key: findKey(samples, rate) };
}

// What the app uses: the detected values with the user's corrections on top.
function tempoAndKey(song) {
  const found = song.analysis || {}, fixed = song.manual || {};
  return { bpm: fixed.bpm || found.bpm || 0, key: fixed.key || found.key || null };
}

// Beat times. A corrected tempo or beat position gives an evenly spaced grid.
function beatTimes(song, duration) {
  const found = (song.analysis && song.analysis.beats) || [];
  const fixed = song.manual || {};
  const { bpm } = tempoAndKey(song);
  if (!bpm || (!fixed.bpm && fixed.anchor === undefined)) return found;
  const step = 60 / bpm;
  const anchor = fixed.anchor ?? found[0] ?? 0;
  const times = [];
  for (let t = anchor % step; t < duration; t += step) times.push(t);
  return times;
}

if (typeof module !== 'undefined') module.exports = { analyze, camelot, keyName, tempoAndKey, beatTimes };
