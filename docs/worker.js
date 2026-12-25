// Runs heavy work on its own thread, so the screen and the music are not held up.
importScripts('analysis.js', 'mix.js');
onmessage = ({ data }) => {
  if (data.reply) { // change the speed of a song's opening
    let made = null;
    try {
      made = stretchHead(data.channels, data.rate, data.ratio, data.hold, GLIDE);
    } catch { /* null: the player falls back to a plain crossfade */ }
    data.reply.postMessage(made, made ? made.channels.map((c) => c.buffer) : []);
    return;
  }
  try {
    postMessage(analyze(data.samples, data.rate));
  } catch (error) {
    postMessage({ error: error.message });
  }
};
