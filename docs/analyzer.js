// Analyses one song after another in the background and saves each result.
const ANALYSIS_VERSION = 1; // raise it to analyse every song again

// available(song): whether its file may be opened now. broken(song) is called for a file
// that cannot be decoded at all.
function createAnalyzer({ songs, progress, done, broken, available }) {
  let running = false;
  const missing = new Set(); // files that could not be opened; tried again in the next run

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
      worker.onerror = () => reject(Object.assign(new Error('the analysis stopped'), { stopped: true }));
      worker.postMessage({ samples, rate: 11025 }, [samples.buffer]);
    });
  }

  const waiting = () => [...songs.values()].filter((s) => (!s.analysis || s.analysis.version !== ANALYSIS_VERSION)
    && available(s) && !missing.has(s.id));

  // Safe to call at any time: does nothing while already running.
  return async function run() {
    if (running) return;
    running = true;
    missing.clear();
    const worker = new Worker('worker.js');
    let count = 0, worked = false;
    for (let list = waiting(); list.length; list = waiting()) {
      const song = list[0];
      let result;
      try {
        await db.file(song.id);
      } catch {
        missing.add(song.id);
        continue;
      }
      // Counts finished songs too, so it goes on where it stopped last time.
      progress(`Analysing songs: ${songs.size - list.length - missing.size + 1} of ${songs.size}…`);
      count++;
      try {
        const samples = await samplesOf(song.id);
        result = await inWorker(worker, samples);
        worked = true;
      } catch (error) {
        if (error.stopped && !worked) { // the analysis itself does not start: not this song's fault
          count = 0;
          progress('Could not analyse songs. The app tries again next time.');
          break;
        }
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
