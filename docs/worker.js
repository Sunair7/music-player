// Runs the analysis on its own thread, so the screen and the music are not held up.
importScripts('analysis.js');
onmessage = ({ data }) => {
  try {
    postMessage(analyze(data.samples, data.rate));
  } catch (error) {
    postMessage({ error: error.message });
  }
};
