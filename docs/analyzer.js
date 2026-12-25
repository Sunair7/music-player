// Analyses one song after another in the background and saves each result.
const ANALYSIS_VERSION = 1; // raise it to analyse every song again

// available(song): whether its file may be opened now. broken(song) is called for a file
// that cannot be decoded at all.
function createAnalyzer({ songs, progress, done, broken, available }) {
  let running = false;
  const missing = new Set(); // files that could not be opened; tried again next time

  async function samplesOf(id) {
    // An offline context resamples while decoding: much less memory than full quality.
    const decoder = new OfflineAudioContext(1, 1, 11025);
    const buffer = await decoder.decodeAudioData(await (await db.file(id)).arrayBuffer());
    const mono = Float32Array.from(buffer.getChannelData(0));
    if (buffer.numberOfChannels > 1) {
      const right = buffer.getChannelData(1);
      for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] + right[i]) / 2;
    }
    return mono;
  }

  function inWorker(worker, samples) {
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
      worker.onerror = () => reject(new Error('the analysis stopped'));
      worker.postMessage({ samples, rate: 11025 }, [samples.buffer]);
    });
  }

  const waiting = () => [...songs.values()].filter((s) => (!s.analysis || s.analysis.version !== ANALYSIS_VERSION)
    && available(s) && !missing.has(s.id));

  // Safe to call at any time: does nothing while already running.
  return async function run() {
    if (running) return;
    running = true;
    const worker = new Worker('worker.js');
    let count = 0;
    for (let list = waiting(); list.length; list = waiting()) {
      const song = list[0];
      progress(`Analysing songs: ${count + 1} of ${count + list.length}…`);
      count++;
      let result;
      try {
        await db.file(song.id);
      } catch {
        missing.add(song.id);
        continue;
      }
      try {
        const samples = await samplesOf(song.id);
        result = await inWorker(worker, samples);
      } catch (error) {
        if (error.name === 'EncodingError' && songs.has(song.id)) {
          await broken(song);
          if (!songs.has(song.id)) continue;
        }
        result = { bpm: 0, beats: [], key: null, failed: true };
      }
      song.analysis = { ...result, version: ANALYSIS_VERSION };
      if (!songs.has(song.id)) continue; // removed meanwhile
      try {
        await db.update(song);
      } catch (error) {
        progress(`Could not save the analysis: ${error.message}`);
        break;
      }
      done(song);
    }
    worker.terminate();
    running = false;
    if (count) progress('');
  };
}
