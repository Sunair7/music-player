// Plays songs back to back on the Web Audio clock. The following song is decoded and
// scheduled while the current one plays, so transitions need no timers.
//
// hooks: file(id) -> Blob, info(id) -> song details, nextId() -> id or undefined,
//        advanced() when the next song has taken over, ended() at the end of the queue,
//        failed(id, error), even() -> whether to level volume.
function createEngine(hooks) {
  let ctx, current, next;
  let token = 0, nextToken = 0;

  function context() {
    if (!ctx) ctx = new AudioContext();
    return ctx;
  }

  async function load(id) {
    const ready = [current, next].find((t) => t && t.id === id);
    if (ready) return ready.song;
    const buffer = await context().decodeAudioData(await (await hooks.file(id)).arrayBuffer());
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const [from, to] = trimBounds(channels, buffer.sampleRate);
    return { buffer, from, length: to - from, level: levelGain(channels) };
  }

  function schedule(id, song, startAt, offset, level) {
    const source = ctx.createBufferSource();
    const gain = ctx.createGain();
    source.buffer = song.buffer;
    gain.gain.value = hooks.even() ? level : 1;
    source.connect(gain).connect(ctx.destination);
    source.start(startAt, song.from + offset, song.length - offset);
    return { id, song, source, gain, level, startAt, offset, end: startAt + song.length - offset };
  }

  function drop(track) {
    if (!track) return;
    track.source.onended = null;
    track.source.stop();
    track.source.disconnect();
  }

  function cancelNext() {
    nextToken++;
    drop(next);
    next = null;
  }

  async function prepareNext() {
    cancelNext();
    const mine = nextToken;
    const id = hooks.nextId();
    if (id === undefined || !current) return;
    try {
      const song = await load(id);
      if (mine !== nextToken) return;
      // Tracks of one album keep one volume, so songs that flow together do not jump.
      const album = hooks.info(id).album;
      const level = album && album === hooks.info(current.id).album ? current.level : song.level;
      next = schedule(id, song, Math.max(current.end, ctx.currentTime), 0, level);
    } catch (error) {
      if (mine === nextToken) hooks.failed(id, error);
    }
  }

  function finished() {
    if (next) {
      current = next;
      next = null;
      current.source.onended = finished;
      hooks.advanced();
      prepareNext();
    } else {
      // The next song was not ready in time, or there is none.
      current = null;
      cancelNext();
      hooks.ended();
    }
  }

  function stop() {
    token++;
    cancelNext();
    drop(current);
    current = null;
  }

  return {
    context,
    stop,
    async play(id, offset = 0) {
      const mine = ++token;
      const song = await load(id);
      if (mine !== token) return;
      cancelNext();
      drop(current);
      const at = Math.min(Math.max(offset, 0), Math.max(song.length - 0.2, 0));
      current = schedule(id, song, ctx.currentTime + 0.05, at, song.level);
      current.source.onended = finished;
      prepareNext();
    },
    // Call after the queue changes.
    refresh() {
      if (current && (!next || next.id !== hooks.nextId())) prepareNext();
    },
    relevel() {
      for (const t of [current, next]) if (t) t.gain.gain.value = hooks.even() ? t.level : 1;
    },
    id: () => current && current.id,
    duration: () => (current ? current.song.length : 0),
    position() {
      if (!current) return 0;
      return Math.min(current.offset + Math.max(0, ctx.currentTime - current.startAt), current.song.length);
    },
  };
}
