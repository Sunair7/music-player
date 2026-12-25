// Pure math for the milestone 0 test page. Loaded by index.html and by test.js.

// Where the sound really begins and ends, in seconds. MP3 files often carry a few
// milliseconds of silence at both ends. The cap protects intentional quiet parts.
function trimBounds(channels, sampleRate, maxTrim = 0.1, threshold = 0.001) {
  const length = channels[0].length;
  const cap = Math.min(length, Math.round(maxTrim * sampleRate));
  const silent = (i) => channels.every((c) => Math.abs(c[i]) < threshold);
  let start = 0;
  while (start < cap && silent(start)) start++;
  let end = length;
  while (length - end < cap && end > start && silent(end - 1)) end--;
  return [start / sampleRate, end / sampleRate];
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

// A fade never takes more than half of either song.
function clampFade(fade, currentLength, nextLength) {
  return Math.max(0, Math.min(fade, currentLength / 2, nextLength / 2));
}

if (typeof module !== 'undefined') module.exports = { trimBounds, fadeCurve, clampFade };
