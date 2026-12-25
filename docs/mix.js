// Beat-matched transitions: where to start the next song, and changing its speed
// without changing its pitch. Pure functions: used by the engine, worker.js and tests.

const MAX_STRETCH = 0.08; // a bigger speed change starts to sound wrong
const GLIDE = 8; // seconds in which the new song returns to its own speed
const SHORTEST_MIX = 2; // shorter crossfades are not worth matching

// A straight line through the beats between `lo` and `hi` seconds: {period, origin}.
// Null when the beats are too few or too irregular to rely on.
function beatGrid(beats, lo, hi) {
  let points = [];
  const near = beats.filter((t) => t >= lo && t <= hi);
  if (near.length < 16) return null;
  const gaps = near.slice(1).map((t, i) => t - near[i]).sort((a, b) => a - b);
  const typical = gaps[gaps.length >> 1];
  near.forEach((t, i) => points.push([i ? points[i - 1][0] + Math.max(1, Math.round((t - near[i - 1]) / typical)) : 0, t]));
  const fit = (list) => {
    const mx = list.reduce((s, p) => s + p[0], 0) / list.length;
    const my = list.reduce((s, p) => s + p[1], 0) / list.length;
    const period = list.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / list.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
    return { period, origin: my - period * mx };
  };
  const close = (grid) => points.filter(([n, t]) => Math.abs(t - grid.origin - n * grid.period) < 0.12 * grid.period);
  let good = close(fit(points));
  if (good.length < 0.7 * points.length) return null;
  good = close(fit(good)); // once more without the stray beats
  return good.length < 0.7 * points.length ? null : fit(good);
}

// The grid near one edge of a song. The whole song gives a more exact tempo than half a
// minute does; the edge only decides where the beats fall.
function edgeGrid(beats, lo, hi) {
  const edge = beatGrid(beats, lo, hi);
  const whole = beatGrid(beats, 0, Infinity);
  if (!edge || !whole || Math.abs(whole.period / edge.period - 1) > 0.02) return edge;
  const { period } = whole;
  const middle = edge.origin + Math.round(((lo + Math.min(hi, beats[beats.length - 1])) / 2 - edge.origin) / edge.period) * edge.period;
  const late = beats.filter((t) => t >= lo && t <= hi)
    .map((t) => t - middle - Math.round((t - middle) / period) * period).sort((a, b) => a - b);
  return { period, origin: middle + late[late.length >> 1] };
}

// Plans a beat-matched transition, or returns null for a plain crossfade.
// a: {beats, fileEnd, end}: beats in file time, where the song ends in the file and on the clock
// b: {beats, from, length}: beats in file time, where the song starts, how long it is
// plain: {startAt, fade} of the ordinary crossfade; earliest: no start before this time
function planMix(a, b, plain, earliest) {
  if (plain.fade < SHORTEST_MIX) return null;
  const gridA = edgeGrid(a.beats, a.fileEnd - 45, a.fileEnd);
  const gridB = edgeGrid(b.beats, b.from, b.from + 45);
  if (!gridA || !gridB) return null;
  // One song may count twice as fast as the other; that still lines up.
  const octave = Math.round(Math.log2(gridA.period / gridB.period));
  const ratio = gridA.period / (gridB.period * 2 ** octave);
  if (Math.abs(ratio - 1) > MAX_STRETCH || Math.abs(octave) > 1) return null;

  const firstBeat = gridB.origin + Math.ceil((b.from - gridB.origin) / gridB.period) * gridB.period;
  const lead = (firstBeat - b.from) * ratio; // from the start of b to its first beat
  const beat0 = a.end - (a.fileEnd - gridA.origin); // a's grid on the clock
  const onGrid = (time) => beat0 + Math.round((time - beat0) / gridA.period) * gridA.period;
  let startAt = onGrid(plain.startAt + lead) - lead;
  while (startAt < earliest) startAt += gridA.period;
  const fade = a.end - startAt;
  if (fade < SHORTEST_MIX / 2 || b.length < fade + GLIDE + 2) return null;
  return { startAt, fade, ratio, swapAt: onGrid(startAt + fade / 2) };
}

// Plays `channels` `ratio` times as long for `hold` seconds, then glides back to normal
// speed, keeping the pitch (WSOLA: overlapping snippets, each placed where it fits the
// previous one best). Returns the new audio and how many input samples it used up; the
// original continues from there without a seam.
function stretchHead(channels, rate, ratio, hold, glide) {
  const hop = Math.round(rate * 0.023), size = hop * 2, reach = Math.round(rate * 0.012);
  const frames = Math.ceil(((hold + glide) * rate) / hop) + 2;
  const out = channels.map(() => new Float32Array(frames * hop + size));
  const length = channels[0].length;
  const mono = new Float32Array(length);
  for (const c of channels) for (let i = 0; i < length; i++) mono[i] += c[i];
  const speedAt = (sample) => {
    const past = Math.min(1, Math.max(0, (sample / rate - hold) / glide));
    return 1 / ratio + (1 - 1 / ratio) * past;
  };
  // How well the snippet at `at` continues the one that would naturally follow.
  const likeness = (at, natural, step) => {
    let cross = 0, power = 1e-9;
    for (let i = 0; i < size; i += step) { cross += mono[at + i] * mono[natural + i]; power += mono[at + i] ** 2; }
    return cross / Math.sqrt(power);
  };

  let target = 0, chosen = 0, used = 0, made = 0;
  for (let k = 0; k < frames; k++) {
    if (k) {
      const natural = chosen + hop;
      target += hop * speedAt((k - 1) * hop);
      const middle = Math.round(target);
      if (natural + size > length || middle + reach + size > length) return null; // not enough audio
      let best = natural, bestScore = -Infinity;
      if (k * hop < (hold + glide) * rate) {
        const look = (from, to, step, stride) => {
          for (let at = Math.max(0, from); at <= to; at += step) {
            const score = likeness(at, natural, stride);
            if (score > bestScore) { bestScore = score; best = at; }
          }
        };
        look(middle - reach, middle + reach, 8, 8);
        const rough = best;
        bestScore = -Infinity;
        look(rough - 8, rough + 8, 1, 3);
      }
      chosen = best;
    }
    channels.forEach((c, n) => {
      for (let i = 0; i < size; i++) {
        const weight = k === 0 && i < hop ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * i) / hop);
        out[n][k * hop + i] += c[chosen + i] * weight;
      }
    });
    used = chosen + hop;
    made = (k + 1) * hop;
  }
  return { channels: out.map((c) => c.slice(0, made)), used };
}

if (typeof module !== 'undefined') module.exports = { beatGrid, edgeGrid, planMix, stretchHead, GLIDE };
