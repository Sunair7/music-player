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
  const loading = new Map(); // decodes in progress, so a song is never decoded twice
  const HANDOVER = 0.04; // seconds of overlap when the quick player hands over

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

  function load(id) {
    if (cache.has(id)) return Promise.resolve(remember(id, cache.get(id)));
    if (!loading.has(id)) loading.set(id, decode(id).finally(() => loading.delete(id)));
    return loading.get(id);
  }

  async function decode(id) {
    const buffer = await context().decodeAudioData(await (await hooks.file(id)).arrayBuffer());
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const [from, to] = trimBounds(channels, buffer.sampleRate);
    const edges = loudEdges(channels, buffer.sampleRate, from, to);
    return remember(id, { buffer, from, length: to - from, level: levelGain(channels), ...edges });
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
    if (track.element) return dropQuick(track);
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
    if (id === undefined || !current || current.element) return;
    try {
      const song = await load(id);
      if (mine !== nextToken) return;
      // Tracks of one album keep one volume, so songs that flow together do not jump.
      const album = hooks.info(id).album;
      const seamless = current.song.loudEnd && song.loudStart;
      const level = seamless || (album && album === hooks.info(current.id).album) ? current.level : song.level;
      const wanted = seamless ? 0 : hooks.fade(current.id, id);
      const { startAt, fade } = transition(current, ctx.currentTime, wanted, song.length);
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

  // Decoding a whole song takes a second or more. Meanwhile an <audio> element plays
  // it straight from the file, then hands over to the gapless Web Audio version.
  async function quickStart(id, offset, mine) {
    const blob = await hooks.file(id);
    if (mine !== token) return;
    const element = new Audio(URL.createObjectURL(blob));
    const fader = context().createGain();
    ctx.createMediaElementSource(element).connect(fader).connect(ctx.destination);
    const track = { id, element, fader };
    silence();
    current = track;
    element.currentTime = offset;
    element.onended = () => { if (current === track) { silence(); hooks.ended(); } };
    // Pausing freezes Web Audio's clock, but the element has to be told.
    ctx.onstatechange = () => (ctx.state === 'running' ? element.play().catch(() => {}) : element.pause());
    if (ctx.state === 'running') await element.play();
  }

  function dropQuick(track) {
    if (ctx.onstatechange) ctx.onstatechange = null;
    track.element.onended = null;
    track.element.pause();
    URL.revokeObjectURL(track.element.src);
    track.fader.disconnect();
  }

  function handOver(id, song, quick) {
    const startAt = ctx.currentTime + 0.05;
    const running = ctx.state === 'running' && !quick.element.paused;
    const at = quick.element.currentTime + (running ? startAt - ctx.currentTime : 0) - song.from;
    current = schedule(id, song, startAt, Math.min(Math.max(at, 0), song.length - 0.01), song.level, 0);
    current.fadeIn = HANDOVER;
    current.fader.gain.setValueAtTime(0, startAt);
    current.fader.gain.linearRampToValueAtTime(1, startAt + HANDOVER);
    // The quick player could not level the volume, so glide there instead of jumping.
    if (hooks.even()) {
      current.volume.gain.setValueAtTime(1, startAt);
      current.volume.gain.linearRampToValueAtTime(song.level, startAt + 1);
    }
    ctx.onstatechange = null;
    quick.fader.gain.setValueAtTime(1, startAt);
    quick.fader.gain.linearRampToValueAtTime(0, startAt + HANDOVER);
    setTimeout(() => dropQuick(quick), 300); // only tidying up; it is silent by then
    current.source.onended = finished;
    prepareNext();
  }

  async function finishLoading(id, mine, quick) {
    try {
      const song = await load(id);
      if (mine === token && current === quick) handOver(id, song, quick);
    } catch (error) {
      if (mine !== token) return;
      silence();
      hooks.failed(id, error);
      hooks.ended();
    }
  }

  return {
    context,
    stop() { token++; silence(); },
    // Decodes ahead of time. A failure shows up again when the song is played.
    preload(id) { load(id).catch(() => {}); },
    async play(id, offset = 0) {
      const mine = ++token;
      if (!cache.has(id)) {
        try {
          await quickStart(id, offset, mine);
          if (mine === token) finishLoading(id, mine, current);
          return;
        } catch {
          if (mine !== token) return;
          silence(); // the element cannot play it; try decoding the whole file
        }
      }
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
      for (const t of [outgoing, current, next]) if (t && t.volume) t.volume.gain.value = hooks.even() ? t.level : 1;
    },
    id: () => current && current.id,
    duration() {
      if (!current) return 0;
      if (current.element) return Number.isFinite(current.element.duration) ? current.element.duration : 0;
      return current.song.length;
    },
    // Seconds from the start of the file, which is what beat times count from.
    fileTime() {
      if (!current) return 0;
      return current.element ? current.element.currentTime : current.song.from + this.position();
    },
    position() {
      if (!current) return 0;
      if (current.element) return current.element.currentTime;
      return Math.min(current.offset + Math.max(0, ctx.currentTime - current.startAt), current.song.length);
    },
  };
}
