// Plays songs back to back or crossfaded on the Web Audio clock. The following song is
// decoded and scheduled while the current one plays, so transitions need no timers.
//
// hooks: file(id) -> Blob, info(id) -> song details, nextId() -> id or undefined,
//        advanced() when the next song has taken over, ended() at the end of the queue,
//        failed(id, error), even() -> whether to level volume,
//        fade(fromId, toId) -> wanted crossfade in seconds.
function createEngine(hooks) {
  let ctx, current, next;
  let outgoing; // the song still fading out
  let token = 0, nextToken = 0;
  // The last decoded songs (previous, current, next), so skipping to them is instant.
  // Each takes tens of MB of memory, so only three are kept.
  const cache = new Map();

  function context() {
    if (!ctx) ctx = new AudioContext();
    return ctx;
  }

  function remember(id, song) {
    cache.delete(id);
    cache.set(id, song);
    if (cache.size > 3) cache.delete(cache.keys().next().value);
    return song;
  }

  async function load(id) {
    if (cache.has(id)) return remember(id, cache.get(id));
    const buffer = await context().decodeAudioData(await (await hooks.file(id)).arrayBuffer());
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const [from, to] = trimBounds(channels, buffer.sampleRate);
    return remember(id, { buffer, from, length: to - from, level: levelGain(channels) });
  }

  function schedule(id, song, startAt, offset, level, fadeIn) {
    const source = ctx.createBufferSource();
    const volume = ctx.createGain(); // loudness levelling
    const fader = ctx.createGain(); // crossfade
    source.buffer = song.buffer;
    volume.gain.value = hooks.even() ? level : 1;
    if (fadeIn) fader.gain.setValueCurveAtTime(fadeCurve(true), startAt, fadeIn);
    source.connect(volume).connect(fader).connect(ctx.destination);
    source.start(startAt, song.from + offset, song.length - offset);
    return { id, song, source, volume, fader, level, startAt, offset, fadeIn, length: song.length, end: startAt + song.length - offset };
  }

  function drop(track) {
    if (!track) return;
    if (track.marker) track.marker.onended = null;
    track.source.onended = null;
    track.source.stop();
    track.fader.disconnect();
  }

  function cancelNext() {
    nextToken++;
    if (next && current) current.fader.gain.cancelScheduledValues(next.startAt); // its fade-out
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
      const { startAt, fade } = transition(current, ctx.currentTime, hooks.fade(current.id, id), song.length);
      if (fade) current.fader.gain.setValueCurveAtTime(fadeCurve(false), startAt, fade);
      next = schedule(id, song, startAt, 0, level, fade);
      // A silent sound that ends when the next song starts, to tell the screen.
      next.marker = ctx.createConstantSource();
      next.marker.offset.value = 0;
      next.marker.connect(ctx.destination);
      next.marker.onended = takeOver;
      next.marker.start();
      next.marker.stop(startAt);
    } catch (error) {
      if (mine === nextToken) hooks.failed(id, error);
    }
  }

  // The next song becomes the current one. With a crossfade the old one is still audible.
  function takeOver() {
    next.marker.onended = null;
    current.source.onended = null;
    drop(outgoing);
    outgoing = current;
    current = next;
    next = null;
    current.source.onended = finished;
    hooks.advanced();
    prepareNext();
  }

  function finished() {
    if (next) return takeOver();
    // The next song was not ready in time, or there is none.
    current = null;
    cancelNext();
    hooks.ended();
  }

  function silence() {
    cancelNext();
    drop(current);
    drop(outgoing);
    current = outgoing = null;
  }

  return {
    context,
    stop() { token++; silence(); },
    // Decodes ahead of time. A failure shows up again when the song is played.
    preload(id) { load(id).catch(() => {}); },
    async play(id, offset = 0) {
      const mine = ++token;
      const song = await load(id);
      if (mine !== token) return;
      silence();
      const at = Math.min(Math.max(offset, 0), Math.max(song.length - 0.2, 0));
      current = schedule(id, song, ctx.currentTime + 0.05, at, song.level, 0);
      current.source.onended = finished;
      prepareNext();
    },
    // Call after the queue changes.
    refresh() {
      if (current && (!next || next.id !== hooks.nextId())) prepareNext();
    },
    // Call after the crossfade length changes.
    refade() { if (current) prepareNext(); },
    relevel() {
      for (const t of [outgoing, current, next]) if (t) t.volume.gain.value = hooks.even() ? t.level : 1;
    },
    id: () => current && current.id,
    duration: () => (current ? current.song.length : 0),
    position() {
      if (!current) return 0;
      return Math.min(current.offset + Math.max(0, ctx.currentTime - current.startAt), current.song.length);
    },
  };
}
