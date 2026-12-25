// Finds lyrics at lrclib.net (free, no account) and keeps them with the song, so they also
// show without internet. Only the title, artist and length of a song are sent.
// hooks: current() -> song or undefined, available(song) -> may it be looked up now,
//        found(song) -> its lyrics were saved.
function createLyrics(songs, hooks) {
  const WEEK = 7 * 24 * 3600 * 1000;
  const unreadable = new Set(); // files that cannot be opened at the moment
  let running = false;
  let retryAt = 0;
  let failures = 0;
  let timer;
  let line = Promise.resolve();

  // One request at a time with a pause between them, as the service asks.
  function request(path, params) {
    const answer = line.then(async () => {
      const ask = () => fetch(`https://lrclib.net/api/${path}?${new URLSearchParams(params)}`, {
        headers: { 'Lrclib-Client': 'personal-music-player v1' },
        signal: AbortSignal.timeout(20000),
      });
      const response = await ask().catch(async (error) => { // the first connection often fails
        if (error.name === 'TimeoutError') throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return ask();
      });
      if (response.status === 404) return null;
      if (response.status === 429) retryAt = Date.now() + 1000 * (Number(response.headers.get('Retry-After')) || 60);
      if (!response.ok) throw new Error(`the lyrics service answered ${response.status}`);
      return response.json();
    });
    line = answer.catch(() => {}).then(() => new Promise((resolve) => setTimeout(resolve, 500)));
    return answer;
  }

  async function lengthOf(song) {
    if (song.length) return song.length; // the Android app knows it already
    const url = URL.createObjectURL(await db.file(song.id));
    try {
      return await new Promise((resolve, reject) => {
        const probe = new Audio();
        probe.preload = 'metadata';
        probe.onloadedmetadata = () => resolve(probe.duration);
        probe.onerror = () => reject(new Error('unreadable'));
        probe.src = url;
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // words: what the user typed instead of the song's own title and artist.
  async function lookUp(song, length, words) {
    const named = { track_name: song.title, artist_name: song.artist };
    if (!words && song.artist) {
      const exact = await request('get', { ...named, duration: Math.max(1, Math.round(length)) });
      const lyrics = exact && pickLyrics([exact], length, true);
      if (lyrics && !lyrics.instrumental) return lyrics;
    }
    const list = await request('search', words || !song.artist ? { q: words || song.title } : named);
    return pickLyrics(list || [], length, Boolean(words || song.artist));
  }

  async function keep(song, lyrics) {
    if (!songs.has(song.id)) return; // removed meanwhile
    song.lyrics = lyrics;
    await db.update(song);
    hooks.found(song);
  }

  const wanted = (s) => s && !unreadable.has(s.id) && hooks.available(s)
    && (!s.lyrics || (s.lyrics.none && Date.now() - s.lyrics.at > WEEK));

  // Looks up all songs without lyrics, the current one first. Safe to call at any time.
  async function run() {
    if (running) return;
    running = true;
    try {
      while (navigator.onLine && Date.now() >= retryAt) {
        const song = [hooks.current(), ...songs.values()].find(wanted);
        if (!song) break;
        let length;
        try {
          length = await lengthOf(song);
        } catch {
          unreadable.add(song.id);
          continue;
        }
        await keep(song, await lookUp(song, length) || { none: true, at: Date.now() });
        failures = 0;
      }
    } catch { // no connection or a busy service: wait 5 s, 10 s, 20 s… up to 5 minutes
      retryAt = Math.max(retryAt, Date.now() + Math.min(300000, 5000 * 2 ** failures++));
      clearTimeout(timer);
      timer = setTimeout(run, retryAt - Date.now() + 50);
    }
    running = false;
  }

  return {
    run,
    // Resolves to whether something was found; lyrics that are already there stay if not.
    async search(song, words) {
      const lyrics = await lookUp(song, await lengthOf(song), words);
      if (lyrics) await keep(song, lyrics);
      return Boolean(lyrics);
    },
  };
}
