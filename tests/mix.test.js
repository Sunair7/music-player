// Run with: node tests/mix.test.js
const assert = require('node:assert');
const { beatGrid, edgeGrid, planMix, stretchHead, GLIDE } = require('../docs/mix.js');

const near = (a, b, by, what) => assert(Math.abs(a - b) <= by, `${what}: ${a}, expected ${b}`);
const steady = (first, period, count) => Array.from({ length: count }, (_, i) => first + i * period);

// Grid: survives a missing beat and small wobbles, refuses irregular beats.
const wobbly = steady(1, 0.5, 60).filter((_, i) => i !== 20).map((t, i) => t + (i % 3 - 1) * 0.01);
const grid = beatGrid(wobbly, 0, 45);
near(grid.period, 0.5, 0.001, 'period');
near(((grid.origin - 1) / 0.5) % 1, 0, 0.03, 'phase');
let dice = 3;
const irregular = Array.from({ length: 60 }, () => { dice = (dice * 16807) % 2147483647; return (dice / 2147483647) * 40; }).sort((a, b) => a - b);
assert.strictEqual(beatGrid(irregular, 0, 45), null);
assert.strictEqual(beatGrid([1, 2, 3], 0, 45), null);

// A steady song whose last beats are read slightly wrong still gets the exact tempo.
const drifting = steady(0.4, 0.5, 400).map((t, i) => t + (i > 320 ? (i - 360) * 0.0015 : 0));
near(beatGrid(drifting, 165, 200).period, 0.5015, 0.0002, 'edge alone is off');
near(edgeGrid(drifting, 165, 200).period, 0.5, 0.0004, 'exact tempo');
const place = (edgeGrid(drifting, 165, 200).origin - 0.4) / 0.5;
near(place, Math.round(place), 0.05, 'beat position');

// Plan: a 120 BPM song ending at 500 on the clock, into songs of other tempos.
const a = { beats: steady(0.2, 0.5, 399), fileEnd: 200, end: 500 };
const into = (bpm, first = 0.33) => ({ beats: steady(first, 60 / bpm, 300), from: 0.1, length: 150 });
const plain = { startAt: 492, fade: 8 };
for (const bpm of [116, 120, 126, 62, 244]) {
  const b = into(bpm);
  const plan = planMix(a, b, plain, 0);
  near(plan.startAt, 492, 0.26, `start for ${bpm}`);
  near(plan.startAt + plan.fade, 500, 1e-9, 'end');
  // The first beat of b falls on a beat of a (300.2 + n * 0.5 on the clock).
  const beat = (plan.startAt + (0.33 - 0.1) * plan.ratio - 300.2) / 0.5;
  near(beat, Math.round(beat), 0.01, `beat alignment for ${bpm}`);
}
near(planMix(a, into(126), plain, 0).ratio, 126 / 120, 0.001, 'ratio');
near(planMix(a, into(62), plain, 0).ratio, 124 / 120, 0.001, 'half tempo ratio');
assert.strictEqual(planMix(a, into(140), plain, 0), null); // too far apart
assert.strictEqual(planMix(a, into(120), { startAt: 499.5, fade: 0.5 }, 0), null); // too short
assert(planMix(a, into(120), plain, 493).startAt >= 493);

// Stretch: length, pitch, click positions, and a seamless return to the original.
const rate = 22050;
for (const ratio of [0.93, 1.06]) {
  const seconds = 30, tone = new Float32Array(rate * seconds), clicks = new Float32Array(rate * seconds);
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 330 * i) / rate);
  for (let t = 0.25; t < seconds - 1; t += 0.5) {
    for (let i = 0; i < 200; i++) clicks[Math.round(t * rate) + i] = Math.sin(i * 0.9) * Math.exp(-i / 40);
  }
  const head = stretchHead([tone], rate, ratio, 8, GLIDE);
  const out = head.channels[0];
  let crossings = 0;
  for (let i = rate; i < 7 * rate; i++) if (out[i - 1] < 0 && out[i] >= 0) crossings++;
  near(crossings / 6, 330, 2, `pitch at ratio ${ratio}`);
  // After the glide the output is the original, sample for sample.
  for (let i = 1; i <= 200; i++) near(out[out.length - i], tone[head.used - i], 1e-5, 'seam');
  near(head.used / rate, 8 / ratio + (GLIDE * (1 + 1 / ratio)) / 2, 0.15, 'input used');

  const hits = stretchHead([clicks], rate, ratio, 8, GLIDE).channels[0];
  for (let n = 0; 0.25 + n * 0.5 < 8 / ratio - 0.3; n++) {
    const want = (0.25 + n * 0.5) * ratio, from = Math.round((want - 0.1) * rate);
    let loudest = from;
    for (let i = from; i < from + 0.2 * rate; i++) if (Math.abs(hits[i]) > Math.abs(hits[loudest])) loudest = i;
    near(loudest / rate, want, 0.02, `click ${n} at ratio ${ratio}`);
  }
}
assert.strictEqual(stretchHead([new Float32Array(rate)], rate, 1.05, 8, GLIDE), null); // song too short

const long = new Float32Array(44100 * 32).map(() => Math.random() - 0.5);
const began = Date.now();
assert(stretchHead([long, long], 44100, 1.05, 12, GLIDE));
console.log(`stretching a 12 s mix in stereo: ${Date.now() - began} ms`);
console.log('all mix checks passed');
