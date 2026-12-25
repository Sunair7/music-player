// Plays songs back to back or crossfaded on the Web Audio clock. The following song is
// decoded and scheduled while the current one plays, so transitions need no timers.
//
// hooks: file(id) -> Blob, info(id) -> song details, nextId() -> id or undefined,
//        advanced() when the next song has taken over, ended() at the end of the queue,
//        failed(id, error), even() -> whether to level volume,
//        fade(fromId, toId, seamless) -> wanted crossfade in seconds,
//        beats(id, duration) -> beat times in the file, empty to switch beat matching off,
//        opening(id) -> Blob with the first part of the file; only in the Android app.
function createEngine(hooks) {
  let ctx, current, next;
  let outgoing; // the song still fading out
  let token = 0, nextToken = 0;
  // The last decoded songs (previous, current, next), so skipping to them is instant.
  // Each takes tens of MB of memory, so only three are kept.
  const cache = new Map();
  const loading = new Map(); // decodes in progress, so a song is never decoded twice
  let speed = 1; // of every song; like on a turntable, the pitch moves along
  const BASS_CUT = -30; // dB, while the other song's bass plays
  let stretcher; // worker that changes the speed of a song's opening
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

  // Changes the speed of the first seconds of a song on another thread. Null if it fails.
  function stretch(song, ratio, hold) {
    const { buffer, from, length } = song;
    const first = Math.round(from * buffer.sampleRate);
    const count = Math.round(Math.min(length, (hold + GLIDE + 1) * (1 + 1.5 * MAX_STRETCH)) * buffer.sampleRate);
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i).slice(first, first + count));
    if (!stretcher) stretcher = new Worker('worker.js');
    const { port1, port2 } = new MessageChannel(); // each answer finds its own question
    return new Promise((resolve) => {
      port1.onmessage = ({ data }) => { port1.close(); resolve(data); };
      stretcher.onerror = () => { stretcher = null; resolve(null); };
      stretcher.postMessage({ channels, rate: buffer.sampleRate, ratio, hold, reply: port2 }, [port2, ...channels.map((c) => c.buffer)]);
    });
  }

  // When the current song plays at its own steady tempo again after its own transition.
  const settled = () => current.startAt + (current.head ? current.head.length : current.fadeIn);

  // Where the current song is at a time on the clock, in seconds from its trimmed start.
  function positionAt(time) {
    const played = Math.max(0, time - current.startAt);
    const { head } = current;
    if (head && played < head.length) return (played / head.length) * head.used;
    const at = head ? head.used + (played - head.length) * speed : current.offset + played * speed;
    return Math.min(at, current.song.length);
  }

  // A beat-matched version of the `plain` crossfade, or null if the songs do not suit it.
  // The current song is gone at `end`, which is its last sound unless mixed out early.
  async function matchBeats(id, song, plain, end = current.end) {
    const { buffer, from } = current.song;
    // Plan in seconds of music, which pass faster than the clock if the speed is up.
    const now = ctx.currentTime;
    const toMusic = (time) => now + (time - now) * speed;
    const toClock = (time) => now + (time - now) / speed;
    const plan = planMix(
      { beats: hooks.beats(current.id, buffer.duration), fileEnd: from + positionAt(end), end: toMusic(end) },
      { beats: hooks.beats(id, song.buffer.duration), from: song.from, length: song.length },
      { startAt: toMusic(plain.startAt), fade: plain.fade * speed }, toMusic(Math.max(settled(), now + 0.1)),
    );
    if (!plan) return null;
    plan.startAt = Math.round(toClock(plan.startAt) * ctx.sampleRate) / ctx.sampleRate; // no seam between the parts
    plan.fade = end - plan.startAt;
    plan.swapAt = toClock(plan.swapAt);
    if (Math.abs(plan.ratio - 1) < 0.0005) return plan;
    const made = await stretch(song, plan.ratio, plan.fade * speed);
    if (!made) return null;
    const head = ctx.createBuffer(made.channels.length, made.channels[0].length, song.buffer.sampleRate);
    made.channels.forEach((c, i) => head.copyToChannel(c, i));
    plan.head = { buffer: head, length: head.duration / speed, used: made.used / song.buffer.sampleRate };
    return plan;
  }

  // Only one song's bass at a time: two bass lines together sound muddy.
  function swapBass(mix) {
    const change = (track, before, after) => {
      track.bass.gain.setValueAtTime(before, before ? mix.startAt : mix.swapAt - 0.1);
      if (before) track.bass.gain.setValueAtTime(before, mix.swapAt - 0.1);
      track.bass.gain.linearRampToValueAtTime(after, mix.swapAt + 0.1);
    };
    change(current, 0, BASS_CUT);
    change(next, BASS_CUT, 0);
  }

  // `head` is a speed-changed opening; the untouched song continues after it.
  function schedule(id, song, startAt, offset, level, fadeIn, head) {
    const source = ctx.createBufferSource();
    const volume = ctx.createGain(); // loudness levelling
    const fader = ctx.createGain(); // crossfade
    const bass = ctx.createBiquadFilter(); // changes nothing while its gain is 0
    bass.type = 'lowshelf';
    bass.frequency.value = 200;
    source.buffer = song.buffer;
    source.playbackRate.value = speed;
    volume.gain.value = hooks.even() ? level : 1;
    if (fadeIn) fader.gain.setValueCurveAtTime(fadeCurve(true), startAt, fadeIn);
    source.connect(volume).connect(bass).connect(fader).connect(ctx.destination);
    const track = { id, song, source, volume, bass, fader, level, startAt, offset, fadeIn, head, length: song.length };
    const wait = head ? head.length : 0;
    const skip = head ? head.used : offset;
    if (head) {
      track.opening = ctx.createBufferSource();
      track.opening.buffer = head.buffer;
      track.opening.playbackRate.value = speed;
      track.opening.connect(volume);
      track.opening.start(startAt);
    }
    source.start(startAt + wait, song.from + skip, song.length - skip);
    track.end = startAt + wait + (song.length - skip) / speed;
    return track;
  }

  function drop(track) {
    if (!track) return;
    if (track.element) return dropQuick(track);
    if (track.marker) track.marker.onended = null;
    track.source.onended = null;
    track.source.stop();
    if (track.opening) track.opening.stop();
    track.fader.disconnect();
  }

  function cancelNext() {
    nextToken++;
    if (next && current) { // the current song's fade-out and bass swap
      current.fader.gain.cancelScheduledValues(next.startAt);
      current.bass.gain.cancelScheduledValues(next.startAt);
    }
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
      const wanted = hooks.fade(current.id, id, seamless);
      const mix = await matchBeats(id, song, transition(current, ctx.currentTime, wanted, song.length));
      if (mine !== nextToken) return;
      startNext(id, song, level, mix, () => transition(current, ctx.currentTime, wanted, song.length));
    } catch (error) {
      if (mine === nextToken) hooks.failed(id, error);
    }
  }

  // Schedules the next song with the matched mix, or with plain() if there is none.
  function startNext(id, song, level, mix, plain) {
    // Preparing the mix may have taken too long; then fade as usual.
    const matched = mix && mix.startAt > ctx.currentTime + 0.02;
    const { startAt, fade } = matched ? mix : plain();
    if (fade) current.fader.gain.setValueCurveAtTime(fadeCurve(false), startAt, fade);
    next = schedule(id, song, startAt, 0, level, fade, matched ? mix.head : undefined);
    if (matched) swapBass(mix);
    // A silent sound that ends when the next song starts, to tell the screen.
    next.marker = ctx.createConstantSource();
    next.marker.offset.value = 0;
    next.marker.connect(ctx.destination);
    next.marker.onended = takeOver;
    next.marker.start();
    next.marker.stop(startAt);
  }

  // Fades into the next song right away instead of at the end of this one. The faded-out
  // song keeps running silently until the transition after this one. False if the current
  // song is not decoded yet.
  async function mixNow(length) {
    const id = hooks.nextId();
    if (id === undefined || !current || current.element) return false;
    cancelNext();
    const mine = nextToken;
    try {
      const song = await load(id);
      if (mine !== nextToken) return true; // something else was chosen meanwhile
      const plain = () => {
        const startAt = Math.max(ctx.currentTime + 0.1, current.startAt + current.fadeIn);
        return { startAt, fade: Math.max(0, Math.min(length, current.end - startAt, song.length / 2)) };
      };
      // Matching needs a moment to prepare. If that takes too long, fade without it.
      const startAt = Math.max(ctx.currentTime + 1.5, settled());
      const { fade } = plain();
      const inTime = startAt < ctx.currentTime + 4 && startAt + fade <= current.end;
      const mix = inTime ? await matchBeats(id, song, { startAt, fade }, startAt + fade) : null;
      if (mine !== nextToken) return true; // something else was chosen meanwhile
      startNext(id, song, song.level, mix, plain);
      return true;
    } catch (error) {
      if (mine === nextToken) hooks.failed(id, error);
      return true;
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

  // In the Android app an <audio> element would take the sound focus away from the app
  // itself. There the first part of the file is decoded, which is quick, and dressed up
  // as an element. Pausing stops Web Audio's clock, so play() and pause() do nothing.
  async function openingOf(id, offset) {
    const buffer = await context().decodeAudioData(await (await hooks.opening(id)).arrayBuffer());
    if (offset > buffer.duration - 5) throw new Error('beyond the opening');
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    let at = offset, since, rate = speed;
    const time = () => Math.min(buffer.duration, at + (since === undefined ? 0 : Math.max(0, ctx.currentTime - since) * rate));
    return {
      source,
      paused: false,
      duration: NaN,
      get currentTime() { return time(); },
      set playbackRate(value) {
        at = time();
        since = ctx.currentTime;
        rate = source.playbackRate.value = value;
      },
      begin() {
        source.playbackRate.value = rate;
        since = ctx.currentTime + 0.05;
        source.start(since, at);
      },
      play: async () => {},
      pause() {},
    };
  }

  // Decoding a whole song takes a second or more. Meanwhile an <audio> element plays
  // it straight from the file, then hands over to the gapless Web Audio version.
  async function quickStart(id, offset, mine) {
    if (hooks.opening) {
      const element = await openingOf(id, offset);
      if (mine !== token) return;
      const fader = ctx.createGain();
      element.source.connect(fader).connect(ctx.destination);
      silence();
      current = { id, element, fader };
      element.begin();
      return;
    }
    const blob = await hooks.file(id);
    if (mine !== token) return;
    const element = new Audio(URL.createObjectURL(blob));
    element.preservesPitch = false; // like the Web Audio version that follows
    element.defaultPlaybackRate = element.playbackRate = speed;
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
    if (track.element.src) URL.revokeObjectURL(track.element.src);
    track.fader.disconnect();
  }

  function handOver(id, song, quick) {
    const startAt = ctx.currentTime + 0.05;
    const running = ctx.state === 'running' && !quick.element.paused;
    const at = quick.element.currentTime + (running ? (startAt - ctx.currentTime) * speed : 0) - song.from;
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
    // Call after the crossfade length, beat matching or a song's tempo changes.
    refade() { if (current) prepareNext(); },
    mixNow,
    // 1 is normal speed.
    setSpeed(value) {
      if (current && current.element) current.element.playbackRate = value;
      if (!current || current.element) { speed = value; return; }
      const now = ctx.currentTime;
      const at = positionAt(now);
      if (now < settled()) { // in the middle of a transition: start afresh from here
        speed = value;
        this.play(current.id, at);
        return;
      }
      speed = value;
      Object.assign(current, { startAt: now, offset: at, fadeIn: 0, head: undefined, end: now + (current.song.length - at) / speed });
      current.source.playbackRate.setValueAtTime(speed, now);
      prepareNext();
    },
    relevel() {
      for (const t of [outgoing, current, next]) if (t && t.volume) t.volume.gain.value = hooks.even() ? t.level : 1;
    },
    id: () => current && current.id,
    // Loudness of the current song in `bars` steps from 0 to 1, or null while it is decoding.
    shape(bars) {
      if (!current || !current.song) return null;
      const { song } = current;
      if (!song.shape || song.shape.length !== bars) song.shape = loudness(song.buffer.getChannelData(0), song.buffer.sampleRate, song.from, song.length, bars);
      return song.shape;
    },
    // Where in the current song the next one comes in, or null if that is not planned yet.
    mixAt: () => (current && current.song && next ? positionAt(next.startAt) : null),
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
      return positionAt(ctx.currentTime);
    },
  };
}
