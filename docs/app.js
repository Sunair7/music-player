const $ = (id) => document.getElementById(id);
const phone = window.Phone; // the Android app around this page; undefined in a browser
const songs = new Map();
let playlists = []; // {id, name, ids, fades}
let opened = null; // id of the playlist on screen
let queue = { ids: [], index: 0, original: null };
let playing = false;
let resumeAt = 0; // position to start from when nothing is loaded yet
let resumeLength = 0; // that song's length, so the slider looks right before loading
let view = 'library'; // or queue, lists, list (one playlist), pick (choosing its songs), select (songs to remove)
let sleeper = null;
let failures = 0;
let starts = 0; // only the newest request controls the loading bar

const engine = createEngine({
  file: (id) => db.file(id),
  opening: phone && ((id) => db.opening(id)),
  info: (id) => songs.get(id),
  even: () => $('even').checked,
  fade: (from, to, seamless) => listFade(playlist(queue.list), from, to)
    ?? fadeBetween(songs.get(from), songs.get(to), seamless, +$('fade').value),
  beats: (id, duration) => ($('match').checked ? beatTimes(songs.get(id), duration) : []),
  nextId: () => queue.ids[queue.index + 1],
  advanced() {
    queue.index++;
    failures = 0;
    songChanged();
  },
  ended() {
    if (queue.index + 1 < queue.ids.length) return jump(queue.index + 1);
    resumeAt = 0;
    setPlaying(false);
  },
  failed(id, error) {
    // Nothing is wrong with the song itself, so it stays in the queue.
    if (error.name === 'NotAllowedError') return folderLost();
    message(cannotPlay(id, error));
    queue = removeFromQueue(queue, id);
    engine.refresh();
    render();
  },
});

// A short note over the bottom of the screen that goes away by itself.
let messageTimer;
function message(text) {
  $('message').textContent = text;
  clearTimeout(messageTimer);
  if (text) messageTimer = setTimeout(() => { $('message').textContent = ''; }, 6000);
}
function cannotPlay(id, error) {
  const why = {
    NotFoundError: phone ? 'the file is no longer on this phone' : 'the file is no longer in your folder',
    EncodingError: 'the file is broken',
  }[error.name] || error.message;
  return `Cannot play “${songs.get(id).title}”: ${why}.`;
}
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const playlist = (id) => playlists.find((list) => list.id === id);
const currentId = () => queue.ids[queue.index];
function showFade() { $('fadeText').textContent = +$('fade').value ? `${$('fade').value} s` : 'Off'; }

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'use'));
  svg.firstChild.setAttribute('href', `#i-${name}`);
  return svg;
}

// Asks in a sheet. Resolves to the text typed (or true without a text field), or null.
function ask({ title, text = '', value, ok, danger }) {
  $('askTitle').textContent = title;
  $('askText').textContent = text;
  $('askText').hidden = !text;
  $('askInput').hidden = value === undefined;
  $('askInput').value = value || '';
  $('askOk').textContent = ok;
  $('askOk').className = danger ? 'danger' : 'primary';
  $('askDialog').returnValue = '';
  $('askDialog').showModal();
  if (value !== undefined) $('askInput').select();
  return new Promise((resolve) => {
    $('askDialog').onclose = () => {
      const typed = $('askInput').value.trim();
      if ($('askDialog').returnValue !== 'ok') resolve(null);
      else resolve(value === undefined ? true : typed || null);
    };
  });
}
const position = () => (engine.id() === undefined ? resumeAt : engine.position());

// --- Keeping the page alive ----------------------------------------------------------
// Chrome only keeps a page alive and shows lock screen controls for a media element,
// so loop a near-silent 10 s WAV next to the Web Audio output.
function silentWav(seconds = 10, rate = 8000) {
  const samples = seconds * rate;
  const data = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (at, s) => [...s].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); data.setUint32(4, 36 + samples * 2, true); text(8, 'WAVEfmt ');
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
  data.setUint32(24, rate, true); data.setUint32(28, rate * 2, true);
  data.setUint16(32, 2, true); data.setUint16(34, 16, true);
  text(36, 'data'); data.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) data.setInt16(44 + i * 2, i % 2, true);
  return URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
}
const helper = $('helper');
if (!phone) helper.src = silentWav(); // the Android app stays awake by itself
// A phone call or unplugging pauses the helper; the music follows it. Both events
// arrive late, so check what the helper is doing now.
helper.onpause = () => { if (helper.paused && playing) pause(); };
helper.onplay = () => { if (!helper.paused && !playing) resume(); };

// --- Transport -----------------------------------------------------------------------
function setPlaying(value) {
  playing = value;
  const ctx = engine.context();
  if (value) { ctx.resume(); if (!phone) helper.play().catch(() => {}); }
  else { ctx.suspend(); helper.pause(); }
  for (const button of [$('play'), $('miniPlay')]) {
    button.querySelector('use').setAttribute('href', value ? '#i-pause' : '#i-play');
    button.setAttribute('aria-label', value ? 'Pause' : 'Play');
  }
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = value ? 'playing' : 'paused';
  lockScreenPosition();
  save();
}

function showLoading(on) {
  $('loading').hidden = !on;
  $('miniArtist').textContent = on ? 'Loading song…' : (songs.get(currentId()) || { artist: '' }).artist;
}

async function start(offset) {
  const id = currentId();
  if (id === undefined) return;
  setPlaying(true); // first, while the tap still counts as permission to play sound
  const mine = ++starts;
  if (locked && queue.ids.some((x) => songs.get(x).linked)) await unlock();
  if (mine !== starts) return;
  // Songs already decoded start at once, so wait a moment before showing the bar.
  const slow = setTimeout(() => { if (mine === starts) showLoading(true); }, 150);
  try {
    await engine.play(id, offset);
    failures = 0;
    lockScreenPosition();
  } catch (error) {
    if (error.name === 'NotAllowedError') { // every song in the folder would fail
      engine.stop();
      setPlaying(false);
      folderLost();
      return askForFolder();
    }
    message(cannotPlay(id, error));
    // Skip a broken file, but give up if several in a row fail.
    if (++failures < 3 && queue.index + 1 < queue.ids.length) jump(queue.index + 1);
    else { engine.stop(); setPlaying(false); }
  } finally {
    clearTimeout(slow);
    if (mine === starts) showLoading(false);
  }
}

function jump(index) {
  if (index < 0 || index >= queue.ids.length) return;
  queue.index = index;
  resumeAt = 0;
  engine.stop();
  songChanged();
  start(0);
}

const resume = () => (engine.id() === currentId() ? setPlaying(true) : start(resumeAt));
const pause = () => { if (playing) setPlaying(false); };
const toggle = () => (playing ? pause() : resume());
const skip = () => jump(queue.index + 1);
const back = () => (position() > 3 || queue.index === 0 ? seek(0) : jump(queue.index - 1));

async function seek(seconds) {
  resumeAt = seconds;
  if (engine.id() !== undefined) {
    await engine.play(currentId(), seconds);
    lockScreenPosition();
  }
  tick();
  save();
}

// --- Lock screen ---------------------------------------------------------------------
function lockScreenPosition() {
  const duration = engine.duration();
  const song = songs.get(currentId());
  if (phone && song) phone.show(song.media ?? -1, song.title, song.artist, Math.round(duration * 1000), Math.round(position() * 1000), playing, +$('speed').value / 100);
  if (!('mediaSession' in navigator) || !duration) return;
  navigator.mediaSession.setPositionState({ duration, position: engine.position(), playbackRate: +$('speed').value / 100 });
}

if ('mediaSession' in navigator) {
  const actions = {
    play: resume, pause, nexttrack: skip, previoustrack: back,
    seekto: (e) => seek(e.seekTime),
  };
  for (const [name, handler] of Object.entries(actions)) navigator.mediaSession.setActionHandler(name, handler);
}

function songChanged() {
  const song = songs.get(currentId());
  if (song && 'mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title,
      artist: song.artist,
      album: song.album,
      artwork: coverUrl(song) ? [{ src: coverUrl(song), sizes: '300x300', type: 'image/jpeg' }] : [],
    });
  }
  lockScreenPosition();
  render();
  save();
  lyrics.run();
}

// --- Saving (resume where you left off) ----------------------------------------------
function save() {
  db.save({ queue, position: position(), length: engine.duration() || resumeLength, even: $('even').checked, match: $('match').checked, fade: +$('fade').value, findLyrics: $('findLyrics').checked })
    .catch((error) => message(`Could not save: ${error.message}`));
}

// --- Screen --------------------------------------------------------------------------
function tick() {
  const duration = engine.duration() || (resumeAt ? resumeLength : 0);
  const at = position();
  $('seek').max = duration || 1;
  $('seek').disabled = !engine.duration();
  if (document.activeElement !== $('seek')) $('seek').value = at;
  $('miniProgress').style.transform = `scaleX(${duration ? Math.min(1, at / duration) : 0})`;
  $('time').textContent = clock(at);
  $('duration').textContent = duration ? clock(duration) : '';
  followLyrics();
  drawShape(duration ? at / duration : 0);
  const mixAt = engine.mixAt();
  $('nextWhen').textContent = mixAt === null || !playing ? 'Next' : `Next in ${clock(Math.max(0, mixAt - at) / (+$('speed').value / 100))}`;
}

// The current song's loudness as bars. The part after the next song comes in has that
// song's colour.
function drawShape(done) {
  if ($('player').hidden) return;
  const canvas = $('shape');
  const [width, height, sharp] = [canvas.clientWidth, canvas.clientHeight, devicePixelRatio];
  if (canvas.width !== Math.round(width * sharp) || canvas.height !== Math.round(height * sharp)) {
    canvas.width = Math.round(width * sharp);
    canvas.height = Math.round(height * sharp);
  }
  const bars = Math.floor(width / 4);
  const shape = engine.shape(bars);
  const mixAt = engine.mixAt();
  const joins = mixAt === null ? 1 : mixAt / engine.duration();
  const style = getComputedStyle(document.documentElement);
  const [accent, next, dim] = ['--accent', '--next', '--dim'].map((name) => style.getPropertyValue(name));
  const pen = canvas.getContext('2d');
  pen.setTransform(sharp, 0, 0, sharp, 0, 0);
  pen.clearRect(0, 0, width, height);
  for (let i = 0; i < bars; i++) {
    const tall = Math.max(3, (shape ? shape[i] : 0) * height);
    const at = (i + 0.5) / bars;
    pen.fillStyle = at >= joins ? next : at <= done ? accent : dim;
    pen.globalAlpha = at <= done || at >= joins ? 1 : 0.45;
    pen.beginPath();
    pen.roundRect(i * 4, (height - tall) / 2, 2.5, tall, 1.25);
    pen.fill();
  }
}

function library() {
  const words = $('search').value.toLowerCase();
  return [...songs.values()]
    .filter((s) => !s.gone && `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(words))
    .sort((a, b) => a.artist.localeCompare(b.artist) || a.album.localeCompare(b.album)
      || a.track - b.track || a.title.localeCompare(b.title));
}

function cover(song) {
  const url = coverUrl(song);
  const box = document.createElement(url ? 'img' : 'span');
  box.className = 'cover';
  if (url) return Object.assign(box, { alt: '', loading: 'lazy', src: url });
  // No picture: the first letter, on a colour that belongs to the artist.
  box.setAttribute('aria-hidden', 'true');
  box.textContent = ([...song.title][0] || '').toUpperCase();
  box.style.setProperty('--own', ownHue(song));
  return box;
}
const ownHue = (song) => [...(song.artist || song.title)].reduce((sum, c) => (sum * 31 + c.codePointAt(0)) % 360, 7);

// --- Colours from the cover ------------------------------------------------------------
const colours = new Map(); // song id -> {hue, tint}
async function colourOf(song) {
  if (!song.cover) return { hue: ownHue(song), tint: 0.09 };
  if (!colours.has(song.id)) {
    try {
      const image = await createImageBitmap(song.cover);
      const canvas = new OffscreenCanvas(24, 24);
      const pen = canvas.getContext('2d');
      pen.drawImage(image, 0, 0, 24, 24);
      colours.set(song.id, mainColour(pen.getImageData(0, 0, 24, 24).data));
    } catch { // an unreadable picture
      return { hue: ownHue(song), tint: 0.09 };
    }
  }
  return colours.get(song.id);
}

let shownHue = 65;
async function showColours() {
  const song = songs.get(currentId()), after = songs.get(queue.ids[queue.index + 1]);
  if (!song) return;
  const [now, next] = await Promise.all([colourOf(song), after ? colourOf(after) : null]);
  if (songs.get(currentId()) !== song) return; // moved on meanwhile
  const style = document.documentElement.style;
  shownHue += ((now.hue - shownHue) % 360 + 540) % 360 - 180; // the short way round
  style.setProperty('--hue', shownHue);
  style.setProperty('--tint', now.tint);
  if (!next) return;
  // Two songs with the same colour would hide the join.
  const close = Math.abs(((next.hue - now.hue) % 360 + 540) % 360 - 180) < 40;
  style.setProperty('--next-hue', close ? now.hue + 150 : next.hue);
  style.setProperty('--next-tint', Math.max(0.07, next.tint));
}

// Rebuilt only when the song or its picture changes, so it does not flicker.
function showCover(place, song) {
  const key = `${song.id} ${coverUrl(song)}`;
  if (place.dataset.key === key) return false;
  place.dataset.key = key;
  place.replaceChildren(cover(song));
  return true;
}

function row(song, onTap) {
  const item = document.createElement('li');
  item.className = `${song.id === currentId() ? 'current' : ''} ${song.gone ? 'gone' : ''}`;
  const main = document.createElement('button');
  main.className = 'song';
  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = song.title;
  const lines = document.createElement('span');
  lines.className = 'lines';
  const detail = document.createElement('small');
  detail.textContent = detailText(song);
  item.dataset.id = song.id;
  lines.append(title, detail);
  main.append(cover(song), lines);
  main.onclick = onTap;
  const more = document.createElement('button');
  more.className = 'more';
  more.append(icon('more'));
  more.setAttribute('aria-label', `More for ${song.title}`);
  more.onclick = () => menu(song);
  item.append(main, more);
  return item;
}

// --- Tempo and key -------------------------------------------------------------------
function detailText(song) {
  return [song.gone ? 'Not on this phone any more' : '', song.artist, song.album, song.fade === undefined ? '' : `crossfade ${song.fade} s`]
    .filter(Boolean).join(' · ');
}

const analyse = createAnalyzer({
  songs,
  progress: (text) => { $('analysing').textContent = text; },
  // Only that row is updated: rebuilding the list would disturb scrolling.
  done: (song) => {
    const detail = $('list').querySelector(`li[data-id="${song.id}"] small`);
    if (detail) detail.textContent = detailText(song);
  },
  available: (song) => !song.linked || !locked,
  async broken(song) {
    await removeSong(song);
    reportBroken([song.title]);
  },
});

let editing = null; // the song in the tempo and key dialog
let anchor; // beat position tapped there, not saved yet

for (const mode of ['major', 'minor']) {
  for (let tonic = 0; tonic < 12; tonic++) $('key').add(new Option(keyName({ tonic, mode }), `${tonic} ${mode}`));
}

function editTempo(song) {
  editing = song;
  anchor = song.manual && song.manual.anchor;
  const { bpm, key } = tempoAndKey(song);
  $('tempoTitle').textContent = song.title;
  $('bpm').value = bpm || '';
  $('key').value = key ? `${key.tonic} ${key.mode}` : '';
  $('tap').disabled = engine.id() !== song.id;
  $('tempo').returnValue = '';
  $('tempo').showModal();
  blink();
}

// The dot lights up on every beat, so a wrong tempo or position can be seen.
function blink() {
  if (!$('tempo').open) return;
  if (engine.id() === editing.id && playing) {
    const bpm = +$('bpm').value;
    const times = beatTimes({ ...editing, manual: { ...editing.manual, bpm, anchor } }, engine.duration() + 1);
    const now = engine.fileTime();
    $('beat').classList.toggle('on', times.some((t) => now >= t && now - t < 0.12));
  }
  requestAnimationFrame(blink);
}

$('halve').onclick = () => { $('bpm').value = +($('bpm').value / 2).toFixed(1); };
$('double').onclick = () => { $('bpm').value = +($('bpm').value * 2).toFixed(1); };
$('tap').onclick = () => { if (engine.id() === editing.id) anchor = engine.fileTime(); };

$('tempo').onclose = async () => {
  const choice = $('tempo').returnValue;
  if (choice !== 'save' && choice !== 'reset') return;
  const found = editing.analysis || {};
  const manual = {};
  if (choice === 'save') {
    // Only what differs from the detected values counts as a correction.
    const bpm = +$('bpm').value;
    if (bpm >= 30 && bpm <= 300 && bpm !== found.bpm) manual.bpm = bpm;
    const [tonic, mode] = $('key').value.split(' ');
    if (mode && !(found.key && found.key.tonic === +tonic && found.key.mode === mode)) {
      manual.key = { tonic: +tonic, mode };
    }
    if (anchor !== undefined) manual.anchor = anchor;
  }
  editing.manual = manual;
  await db.update(editing);
  engine.refade();
  render();
};

// --- Crossfade of one song -----------------------------------------------------------
function showSongFade() { $('songFadeText').textContent = `${$('songFade').value} s`; }
$('songFade').oninput = showSongFade;

function editFade(song) {
  $('songFadeTitle').textContent = song.title;
  $('songFadeList').textContent = '';
  // Saving also ties the song to the one that follows it now, so Smart keeps the pair.
  const at = queue.ids.indexOf(song.id);
  const next = songs.get((at >= 0 && queue.ids[at + 1]) || song.into);
  $('songFadeNext').textContent = next ? next.title : 'the next song';
  $('songFade').value = song.fade ?? 0.5;
  showSongFade();
  $('fadeDialog').returnValue = '';
  $('fadeDialog').onclose = async () => {
    const choice = $('fadeDialog').returnValue;
    if (choice === 'save') {
      song.fade = +$('songFade').value;
      if (next) song.into = next.id;
    } else if (choice === 'auto') {
      delete song.fade;
      delete song.into;
    } else return;
    await db.update(song);
    engine.refade();
    render();
  };
  $('fadeDialog').showModal();
}

// The same dialog for one pair in a playlist.
function editPair(list, song, next) {
  $('songFadeTitle').textContent = song.title;
  $('songFadeList').textContent = `Only in the playlist “${list.name}”`;
  $('songFadeNext').textContent = next.title;
  $('songFade').value = listFade(list, song.id, next.id) ?? song.fade ?? 0.5;
  showSongFade();
  $('fadeDialog').returnValue = '';
  $('fadeDialog').onclose = () => {
    const choice = $('fadeDialog').returnValue;
    if (choice === 'save') list.fades[pairKey(song.id, next.id)] = +$('songFade').value;
    else if (choice === 'auto') delete list.fades[pairKey(song.id, next.id)];
    else return;
    saveLists();
    if (queue.list === list.id) engine.refade();
    render();
  };
  $('fadeDialog').showModal();
}

// --- Shuffle and Smart order ---------------------------------------------------------
// Queues saved before Smart existed have no mode; they were shuffled.
const orderMode = () => (queue.original ? queue.mode || 'shuffle' : null);

function ordered(from, mode) {
  const links = linkedPairs(playlist(from.list));
  // b belongs right after a: linked in the playlist or by the song's own crossfade,
  // or neighbouring tracks of one album.
  const follows = (a, b) => {
    const into = links.get(a.id) ?? a.into;
    return songs.has(into) ? into === b.id : isAlbumPair(a, b);
  };
  if (mode === 'smart') {
    const waiting = from.ids.filter((id) => !songs.get(id).analysis).length;
    message(waiting ? `${waiting} songs are not analysed yet. Tap Smart twice later to include them.` : '');
  }
  const result = setOrder(from, mode, mode === 'smart'
    ? (ids, first) => smartOrder(ids, first, (id) => songs.get(id), follows)
    : shuffled);
  return { ...result, list: from.list }; // still the same playlist, with its crossfades
}

// --- Drag to reorder a list ---------------------------------------------------------
let dragging = false;

// moveTo(to) is called with the row's new place.
function handle(item, from, count, moveTo) {
  const button = document.createElement('button');
  button.className = 'handle';
  button.append(icon('drag'));
  button.setAttribute('aria-label', 'Move: drag, or use the up and down arrow keys');
  const move = (to) => {
    if (to >= 0 && to < count && to !== from) moveTo(to);
  };
  button.onkeydown = (event) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    move(from + step);
    const moved = $('list').children[from + step];
    if (moved) moved.querySelector('.handle').focus();
  };
  button.onpointerdown = (event) => {
    button.setPointerCapture(event.pointerId);
    dragging = true;
    item.classList.add('dragged');
  };
  button.onpointermove = (event) => {
    if (!dragging) return;
    const area = document.querySelector('main').getBoundingClientRect();
    if (event.clientY < area.top + 40) document.querySelector('main').scrollTop -= 12;
    if (event.clientY > area.bottom - 40) document.querySelector('main').scrollTop += 12;
    const over = [...$('list').children].find((li) => li !== item && event.clientY >= li.getBoundingClientRect().top
      && event.clientY <= li.getBoundingClientRect().bottom);
    if (!over) return;
    const rows = [...$('list').children];
    const here = rows.indexOf(item), there = rows.indexOf(over);
    // Move every row in between, not the dragged one, so the finger keeps hold of it.
    // A quick finger can jump several rows at once.
    if (there > here) item.before(...rows.slice(here + 1, there + 1));
    else item.after(...rows.slice(there, here));
  };
  button.onpointerup = button.onpointercancel = () => {
    if (!dragging) return;
    dragging = false;
    item.classList.remove('dragged');
    const to = [...$('list').children].indexOf(item);
    move(to);
    render();
  };
  return button;
}

// --- Playlists -----------------------------------------------------------------------
function saveLists() {
  db.saveLists(playlists).catch((error) => message(`Could not save the playlist: ${error.message}`));
}

// Going deeper adds a step to the browser history, so Android's back gesture returns
// here instead of closing the app.
function show(name, deeper = false) {
  view = name;
  history[deeper ? 'pushState' : 'replaceState']({ view, opened }, '');
  message('');
  render();
  document.querySelector('main').scrollTop = 0;
  const current = view === 'queue' && $('list').querySelector('.current');
  if (current) current.scrollIntoView({ block: 'center' });
}

function showPlayer(visible, words = false) {
  $('player').hidden = !visible;
  $('player').classList.toggle('words', words);
  $('lyrics').hidden = !words;
  $('closePlayer').setAttribute('aria-label', words ? 'Close the lyrics' : 'Close the player');
  shownLyrics = undefined;
  render();
  $('app').inert = visible;
  (visible ? $('closePlayer') : $('openPlayer')).focus({ preventScroll: true });
}
$('openPlayer').onclick = () => {
  history.pushState({ view, opened, player: true }, '');
  $('player').scrollTop = 0;
  showPlayer(true);
};
$('lyricsOpen').onclick = () => {
  history.pushState({ view, opened, player: true, words: true }, '');
  showPlayer(true, true);
  lyrics.run();
};
$('closePlayer').onclick = $('goBack').onclick = () => history.back();

onpopstate = ({ state }) => {
  if (!state) return;
  const player = Boolean(state.player) && currentId() !== undefined;
  const words = player && Boolean(state.words);
  if (player === $('player').hidden || words === $('lyrics').hidden) showPlayer(player, words);
  if (state.view === view && state.opened === opened) return;
  view = state.view;
  opened = state.opened;
  render();
};

// The saved order counts, so a playlist never starts shuffled.
function playFrom(list, index) {
  const here = (id) => !songs.get(id).gone;
  const ids = list.ids.filter(here);
  if (!ids.length || (songs.get(list.ids[index]).gone && index)) return message('This file is no longer on the phone.');
  const at = list.ids.slice(0, index).filter(here).length;
  queue = { ids, index: at, original: null, list: list.id };
  jump(at);
}

function changeList(list, ids) {
  // If this playlist is playing as saved, the queue follows the change.
  const following = queue.list === list.id && !queue.original
    && String(queue.ids) === String(list.ids) && ids.includes(currentId());
  if (following) queue = { ...queue, ids: [...ids], index: ids.indexOf(currentId()) };
  list.ids = ids;
  saveLists();
  if (following) { engine.refresh(); save(); }
}

async function addList(ids, fades) {
  const name = await ask({ title: 'New playlist', value: '', ok: 'Create' });
  if (!name) return;
  const list = { id: Date.now(), name, ids, fades };
  playlists.push(list);
  saveLists();
  opened = list.id;
  show('list', true);
  if (!ids.length) show('pick', true);
}

const songCount = (n) => `${n} ${n === 1 ? 'song' : 'songs'}`;

$('newList').onclick = () => addList([], {});
$('saveQueue').onclick = () => {
  const from = playlist(queue.list); // a changed playlist keeps its crossfades
  addList([...queue.ids], from ? { ...from.fades } : {});
};
$('playList').onclick = () => playFrom(playlist(opened), 0);
$('pickSongs').onclick = () => show('pick', true);
$('pickDone').onclick = () => history.back();
$('renameList').onclick = async () => {
  const list = playlist(opened);
  const name = await ask({ title: 'Rename playlist', value: list.name, ok: 'Rename' });
  if (!name) return;
  list.name = name;
  saveLists();
  render();
};
$('deleteList').onclick = async () => {
  const list = playlist(opened);
  if (!await ask({ title: `Delete “${list.name}”?`, text: 'Its order and crossfades are lost. The songs stay in the app.', ok: 'Delete', danger: true })) return;
  playlists = playlists.filter((other) => other !== list);
  saveLists();
  engine.refade();
  history.back();
};

const screens = {
  library: () => library().map((song, i, all) => row(song, () => {
    queue = ordered({ ids: all.map((s) => s.id), index: i, original: null }, orderMode());
    jump(queue.index);
  })),
  queue: () => queue.ids.map((id, i) => {
    const item = row(songs.get(id), () => jump(i));
    item.prepend(handle(item, i, queue.ids.length, (to) => changeQueue(moveInQueue(queue, i, to))));
    return item;
  }),
  lists: () => playlists.map((list) => {
    const item = document.createElement('li');
    const open = document.createElement('button');
    open.className = 'song';
    const name = document.createElement('span');
    name.className = 'title';
    name.textContent = list.name;
    const lines = document.createElement('span');
    lines.className = 'lines';
    const count = document.createElement('small');
    count.textContent = songCount(list.ids.length);
    lines.append(name, count);
    const covers = document.createElement('span');
    covers.className = 'covers';
    const first = list.ids.slice(0, 4).map((id) => songs.get(id));
    covers.append(...(first.length === 4 ? first : [first[0] || { title: list.name, artist: '' }]).map(cover));
    open.append(covers, lines);
    open.onclick = () => { opened = list.id; show('list', true); };
    if (list.id === queue.list) item.className = 'current';
    item.append(open);
    return item;
  }),
  list: () => {
    const list = playlist(opened);
    return list.ids.map((id, i) => {
      const song = songs.get(id), next = songs.get(list.ids[i + 1]);
      const item = row(song, () => playFrom(list, i));
      item.prepend(handle(item, i, list.ids.length, (to) => {
        changeList(list, moveInQueue({ ids: list.ids, index: 0 }, i, to).ids);
        render();
      }));
      if (next) {
        const fade = listFade(list, id, next.id);
        const pair = document.createElement('button');
        pair.className = fade === undefined ? 'pair' : 'pair set';
        const text = `Crossfade: ${fade === undefined ? 'automatic' : fade ? `${fade} s` : 'off'}`;
        pair.append(icon('mix'), text);
        pair.setAttribute('aria-label', `${text}, from ${song.title} into ${next.title}`);
        pair.onclick = () => editPair(list, song, next);
        item.append(pair);
      }
      return item;
    });
  },
  pick: () => {
    const list = playlist(opened);
    return library().map((song) => tickRow(song, () => list.ids.includes(song.id), () => {
      changeList(list, list.ids.includes(song.id) ? list.ids.filter((x) => x !== song.id) : [...list.ids, song.id]);
    }));
  },
  select: () => selectable().map((song) => {
    const item = tickRow(song, () => chosen.has(song.id), () => chosen.delete(song.id) || chosen.add(song.id));
    item.querySelector('small').textContent = [sizeText(song.size), places.get(song.id) || song.artist].filter(Boolean).join(' · ');
    return item;
  }),
};

// A song that is chosen by tapping it.
function tickRow(song, isOn, toggle) {
  const mark = () => {
    item.classList.toggle('picked', isOn());
    item.querySelector('.song').setAttribute('aria-pressed', isOn());
    showSummary();
  };
  const item = row(song, () => { toggle(); mark(); });
  item.lastChild.remove(); // no menu while choosing
  const tick = document.createElement('span');
  tick.className = 'tick';
  tick.append(icon('check'));
  tick.firstChild.setAttribute('class', 'icon');
  item.firstChild.append(tick);
  mark();
  return item;
}

// --- Lyrics ------------------------------------------------------------------------------
const lyrics = createLyrics(songs, {
  current: () => songs.get(currentId()),
  // Small files are sound effects, not songs.
  available: (song) => $('findLyrics').checked && song.size >= SMALL && !(song.linked && (locked || lost)),
  found(song) { if (song.id === currentId()) showLyrics(); },
});
let lyricLines = []; // timed lines on screen
let shownLyrics; // what is on screen, so it is not rebuilt (and scrolled back) without need
let touchedAt = 0; // the user scrolls: do not pull the text away

const geniusLink = (song) => `https://genius.com/search?q=${encodeURIComponent(`${song.artist} ${song.title}`.trim())}`;

function showLyrics() {
  const song = songs.get(currentId());
  if (!song || $('lyrics').hidden) return;
  const state = song.lyrics || (!$('findLyrics').checked ? 'off' : song.size < SMALL ? 'small' : navigator.onLine ? 'soon' : 'offline');
  if (shownLyrics && shownLyrics.id === song.id && shownLyrics.state === state) return;
  shownLyrics = { id: song.id, state };
  touchedAt = 0;
  lyricLines = parseLyrics(state.synced);
  $('genius').href = geniusLink(song);
  const note = {
    off: 'Finding lyrics is switched off. You can turn it on in the library, under Settings.',
    small: 'This file is too short to look up by itself. Tap “Search again” to try.',
    soon: 'Looking for lyrics…',
    offline: 'No internet. The app looks for lyrics as soon as you are online.',
  }[state] || (state.instrumental ? 'This song has no words.' : state.none ? 'No lyrics found. Try “Search again” with other words.' : '');
  $('lyricsHelp').hidden = !note || state === 'soon' || Boolean(state.instrumental); // otherwise in the ⋮ menu
  $('lyricsLines').classList.toggle('still', !lyricLines.length);
  const add = (tag, text, className = '') => {
    const element = document.createElement(tag);
    element.textContent = text;
    element.className = className;
    element.dir = 'auto'; // Urdu runs from right to left
    return element;
  };
  if (note) $('lyricsLines').replaceChildren(add('p', note, 'note'));
  else if (lyricLines.length) {
    $('lyricsLines').replaceChildren(...lyricLines.map(({ time, text }) => {
      const line = add('button', text || '♪');
      line.onclick = () => { touchedAt = 0; seek(time); };
      return line;
    }));
  } else $('lyricsLines').replaceChildren(...state.plain.split('\n').map((text) => add('p', text)));
  $('lyricsLines').scrollTop = 0;
  followLyrics();
}

// Marks the line being sung and keeps it in the middle.
function followLyrics() {
  if ($('lyrics').hidden || $('player').hidden || !lyricLines.length) return;
  const box = $('lyricsLines');
  const now = box.children[lineAt(lyricLines, position())];
  const before = box.querySelector('.now');
  if (now === before || (!now && !before)) return;
  if (before) before.classList.remove('now');
  if (!now) return;
  now.classList.add('now');
  if (Date.now() - touchedAt > 4000) box.scrollTo({ top: now.offsetTop - (box.clientHeight - now.offsetHeight) / 2, behavior: calm.matches || !before ? 'auto' : 'smooth' });
}
const calm = matchMedia('(prefers-reduced-motion: reduce)');
for (const kind of ['pointerdown', 'touchmove', 'wheel']) $('lyricsLines').addEventListener(kind, () => { touchedAt = Date.now(); }, { passive: true });

$('lyricsAgain').onclick = () => searchLyrics(songs.get(currentId()));
async function searchLyrics(song) {
  const words = await ask({ title: 'Search lyrics', text: 'Type the song and the artist.', value: `${song.title} ${song.artist}`.trim(), ok: 'Search' });
  if (!words) return;
  message('Looking for lyrics…');
  try {
    message(await lyrics.search(song, words) ? 'Lyrics found.' : 'No lyrics found for that.');
  } catch {
    message('Could not reach the lyrics service. Try again later.');
  }
}
$('findLyrics').onchange = () => { save(); showLyrics(); lyrics.run(); };
addEventListener('online', () => { showLyrics(); lyrics.run(); });
addEventListener('offline', showLyrics);

// --- Removing many songs ---------------------------------------------------------------
const SMALL = 1e6; // bytes; sound effects are smaller, songs are not (1 MB is about a minute of MP3)
const chosen = new Set();
let places = new Map(); // song id -> folder
const sizeText = (bytes) => (bytes < SMALL ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

// Smallest first, so sound effects come before songs. The search also finds folder names.
function selectable() {
  const words = $('search').value.toLowerCase();
  return [...songs.values()]
    .filter((s) => `${s.title} ${s.artist} ${s.album} ${s.name} ${places.get(s.id) || ''}`.toLowerCase().includes(words))
    .sort((a, b) => a.size - b.size);
}

$('select').onclick = async () => {
  chosen.clear();
  places = await db.places();
  show('select', true);
};

// Chooses all of these, or none of them if all were chosen already.
function chooseAll(some) {
  const all = some.every((s) => chosen.has(s.id));
  for (const { id } of some) { if (all) chosen.delete(id); else chosen.add(id); }
  render();
}
$('chooseSmall').onclick = () => {
  const small = selectable().filter((s) => s.size < SMALL);
  if (small.length) chooseAll(small);
  else message('No files under 1 MB here.');
};
$('chooseShown').onclick = () => chooseAll(selectable());

$('removeChosen').onclick = async () => {
  const ids = [...chosen].filter((id) => songs.has(id));
  if (!await ask({
    title: `Remove ${songCount(ids.length)}?`,
    text: 'They leave the library, queue and playlists. The files on your phone stay.',
    ok: `Remove ${ids.length}`,
    danger: true,
  })) return;
  await removeSongs(ids);
  chosen.clear();
  $('search').value = '';
  if (view === 'select') history.back();
  message(`Removed ${songCount(ids.length)}.`);
};

// What an empty screen says, and what its button does: [text, button, action].
const hints = {
  library: () => {
    if (phone && locked && !songs.size) return ['Mix plays the music on this phone. The music never leaves it.', 'Allow music access', () => phone.ask()];
    if (phone && !locked && !library().length && !$('search').value) return ['No music found. Files under 1 MB are left out.', 'Look again', syncPhone];
    if (!songs.size) return ['Your songs show up here. They stay on this phone.', 'Add songs', () => $('add').click()];
    return library().length ? null : ['No song matches your search.', 'Clear search', () => { $('search').value = ''; render(); }];
  },
  queue: () => (queue.ids.length ? null : ['Nothing is lined up. Tap a song in your library to start.', 'Go to library', () => show('library')]),
  lists: () => (playlists.length ? null : ['A playlist keeps songs in your order and remembers the crossfade between each two.', 'New playlist', () => $('newList').click()]),
  list: () => (playlist(opened).ids.length ? null : ['This playlist is empty.', 'Add songs', () => $('pickSongs').click()]),
  pick: () => (songs.size ? null : ['There are no songs in the app yet.', 'Back', () => history.back()]),
  select: () => (selectable().length ? null : ['Nothing matches your search.', 'Clear search', () => { $('search').value = ''; render(); }]),
};

function showSummary() {
  const list = playlist(opened);
  $('heading').textContent = { library: 'Library', queue: 'Queue', lists: 'Playlists', list: list && list.name, pick: 'Add songs', select: 'Select songs' }[view];
  $('summary').textContent = {
    library: () => (songs.size ? songCount([...songs.values()].filter((s) => !s.gone).length) : ''),
    queue: () => (queue.ids.length ? `Song ${queue.index + 1} of ${queue.ids.length}` : ''),
    lists: () => '',
    list: () => songCount(list.ids.length),
    pick: () => `${songCount(list.ids.length)} chosen, in the order you tap`,
    select: () => `${chosen.size} of ${songs.size} chosen`,
  }[view]();
  $('removeChosen').disabled = !chosen.size;
}

let shownIndex = 0;
function render() {
  if ((view === 'list' || view === 'pick') && !playlist(opened)) view = 'lists'; // deleted
  const rows = screens[view]();
  // Rebuilding the list in the middle of a drag would drop the row being held.
  if (!dragging) $('list').replaceChildren(...rows);
  showSummary();
  const deep = view === 'list' || view === 'pick' || view === 'select';
  $('goBack').hidden = !deep;
  $('search').hidden = !['library', 'pick', 'select'].includes(view) || !songs.size;
  $('search').placeholder = view === 'select' ? 'Search songs or folder names' : 'Search songs, artists, albums';
  $('select').hidden = $('shuffleAll').hidden = view !== 'library' || !songs.size;
  $('add').hidden = Boolean(phone) || view !== 'library' || !songs.size;
  $('openSettings').hidden = view !== 'library';
  $('chooseSmall').hidden = Boolean(phone); // the Android app leaves small files out anyway
  $('list').className = view === 'lists' ? 'wall' : '';
  $('removeChosen').hidden = $('selectTools').hidden = view !== 'select';
  $('newList').hidden = view !== 'lists' || !playlists.length;
  $('saveQueue').hidden = view !== 'queue' || !queue.ids.length;
  $('pickDone').hidden = view !== 'pick';
  $('listTools').hidden = view !== 'list' || !playlist(opened).ids.length;
  $('broken').hidden = $('analysing').hidden = view !== 'library';
  const hint = hints[view]();
  $('hint').hidden = !hint;
  if (hint) [$('hintText').textContent, $('hintButton').textContent, $('hintButton').onclick] = hint;
  for (const [tab, views] of [['tabLibrary', ['library', 'select']], ['tabQueue', ['queue']], ['tabLists', ['lists', 'list', 'pick']]]) {
    if (views.includes(view)) $(tab).setAttribute('aria-current', 'page');
    else $(tab).removeAttribute('aria-current');
  }
  const song = songs.get(currentId());
  $('mini').hidden = !song;
  if (song) {
    $('title').textContent = $('miniTitle').textContent = song.title;
    $('artist').textContent = [song.artist, song.album].filter(Boolean).join(' · ');
    $('miniArtist').textContent = song.artist;
    const forward = queue.index >= shownIndex;
    shownIndex = queue.index;
    if (showCover($('art'), song) && !$('player').hidden && !calm.matches) {
      // The next cover moves over from the edge, or the previous one comes back.
      $('art').animate([{ transform: `translateX(${forward ? 70 : -110}%) scale(0.82)`, opacity: 0.5 }, {}], { duration: 520, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' });
    }
    showCover($('miniArt'), song);
    showLyrics();
    const list = playlist(queue.list);
    $('from').textContent = list ? `Playing “${list.name}”` : `Song ${queue.index + 1} of ${queue.ids.length}`;
    const next = songs.get(queue.ids[queue.index + 1]);
    if (!$('lyrics').hidden) $('from').textContent = [song.title, song.artist].filter(Boolean).join(' · ');
    $('mix').hidden = $('upNext').hidden = !next;
    $('nextWhen').hidden = !next;
    $('nextTitle').textContent = next ? next.title : 'This is the last song';
    if (next) showCover($('upNext'), next);
    showColours();
  } else if (!$('player').hidden) history.back();
  $('shuffle').setAttribute('aria-pressed', orderMode() === 'shuffle');
  $('smart').setAttribute('aria-pressed', orderMode() === 'smart');
  tick();
}

function changeQueue(changed) {
  queue = changed;
  engine.refresh();
  render();
  save();
}

const removeSong = (song) => removeSongs([song.id]);

async function removeSongs(ids) {
  if (phone) await db.saveRemoved([...new Set([...await db.removed(), ...ids.map((id) => songKey(songs.get(id)))])]);
  if (ids.includes(currentId())) { pause(); engine.stop(); resumeAt = 0; }
  for (const id of ids) {
    queue = removeFromQueue(queue, id);
    playlists = playlists.map((one) => removeFromList(one, id));
    songs.delete(id); // first, so the analysis cannot save it again
  }
  saveLists();
  await db.remove(ids);
  for (const id of ids) {
    URL.revokeObjectURL(covers.get(id));
    covers.delete(id);
  }
  engine.refresh();
  songChanged();
}

function menu(song) {
  const list = view === 'list' ? playlist(opened) : null;
  $('menuTitle').textContent = song.title;
  $('unlist').hidden = !list;
  $('menuWords').hidden = $('menuGenius').hidden = $('player').hidden;
  $('menuFade').hidden = Boolean(list); // the playlist has its own, between the songs
  $('menu').returnValue = '';
  $('menu').onclose = async () => {
    const choice = $('menu').returnValue;
    if (choice === 'tempo') editTempo(song);
    if (choice === 'words') searchLyrics(song);
    if (choice === 'genius') {
      if (phone) location.href = geniusLink(song); // Android opens it in the browser instead
      else window.open(geniusLink(song), '_blank', 'noopener');
    }
    if (choice === 'fade') {
      // In a playing playlist this pair's crossfade is the playlist's.
      const from = playlist(queue.list);
      const next = songs.get(queue.ids[queue.ids.indexOf(song.id) + 1]);
      if (from && next && queue.ids.includes(song.id) && from.ids.includes(song.id) && from.ids.includes(next.id)) editPair(from, song, next);
      else editFade(song);
    }
    if (choice === 'unlist') {
      changeList(list, list.ids.filter((x) => x !== song.id));
      render();
    }
    if (choice === 'next' || choice === 'last') changeQueue(enqueue(queue, song.id, choice === 'next'));
    if (choice === 'remove' && await ask({ title: `Remove “${song.title}”?`, text: 'It leaves the library, queue and playlists. The file on your phone stays.', ok: 'Remove', danger: true })) {
      await removeSong(song);
    }
  };
  $('menu').showModal();
}

// --- Import --------------------------------------------------------------------------
// A small copy of the cover, so hundreds of them stay light. null = no picture.
async function thumbnail(cover) {
  if (!cover) return null;
  try {
    const image = await createImageBitmap(new Blob([cover.data], { type: cover.type }));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 300;
    canvas.getContext('2d').drawImage(image, 0, 0, 300, 300);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  } catch {
    return null; // a damaged picture is not worth failing the import
  }
}

const covers = new Map();
function coverUrl(song) {
  if (!song || !song.cover) return '';
  if (!covers.has(song.id)) covers.set(song.id, URL.createObjectURL(song.cover));
  return covers.get(song.id);
}

async function tagsOf(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  const size = head.length < 10 ? 0 : (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9];
  return readTags(new Uint8Array(await file.slice(0, 10 + size).arrayBuffer()));
}

async function details(file) {
  const tags = await tagsOf(file);
  const named = splitName(file.name);
  return {
    cover: await thumbnail(tags.cover),
    title: tags.title || named.title,
    artist: tags.artist || (tags.title ? '' : named.artist),
    album: tags.album || '',
    track: tags.track || 0,
    name: file.name,
    size: file.size,
  };
}

const AUDIO = /\.(mp3|m4a|aac|flac|wav|ogg|opus)$/i;

// A quick look at the start of the file. Damage further on is found by the analysis,
// which decodes the whole file.
async function opens(file) {
  if (!file.size) return false;
  const probe = new Audio();
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((resolve) => {
      probe.preload = 'metadata';
      probe.onloadedmetadata = () => resolve(probe.duration > 0);
      probe.onerror = () => resolve(false);
      setTimeout(() => resolve(true), 10000); // undecided: leave it to the analysis
      probe.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

let brokenNames = [];
function reportBroken(names) {
  brokenNames.push(...names);
  $('broken').textContent = brokenNames.length ? `Left out because they are broken: ${brokenNames.join(', ')}` : '';
}

$('add').onclick = () => $('addDialog').showModal();

// --- Music folders -------------------------------------------------------------------
// Songs from a chosen folder are played from there, without a copy in the app. Chrome may
// forget the permission when the app closes; then one tap asks for it again.
let locked = false;
let lost = false; // Chrome reports access, yet Android refuses to open the files

async function checkFolders() {
  if (phone) {
    locked = !phone.allowed();
    $('unlock').hidden = !locked || !songs.size;
    $('unlock').textContent = 'Allow music access';
    return;
  }
  const folders = await db.folders();
  const states = await Promise.all(folders.map((f) => f.handle.queryPermission({ mode: 'read' })));
  locked = states.some((state) => state !== 'granted') && [...songs.values()].some((s) => s.linked);
  $('unlock').hidden = !locked && !lost;
  $('unlock').textContent = locked ? 'Allow access to your music folder' : 'Choose your music folder again';
}

// Must be called from a tap. True if every folder may be read.
async function unlock() {
  if (phone) { phone.ask(); return false; }
  try {
    for (const { handle } of await db.folders()) await handle.requestPermission({ mode: 'read' });
  } catch { /* not from a tap, or the folder is gone: still locked */ }
  await checkFolders();
  if (locked) message('Allow access to your music folder to play these songs.');
  else { analyse(); findNewSongs(); }
  return !locked;
}
$('unlock').onclick = () => (locked ? unlock() : addFolder());

function folderLost() {
  lost = true;
  return checkFolders();
}

async function askForFolder() {
  await checkFolders();
  if (phone) return message(locked ? 'Allow access to your music to go on listening.' : 'Android did not open this file. Try again.');
  const yes = await ask({
    title: 'Your music folder cannot be opened',
    text: locked ? 'Allow access to it to go on listening.'
      : 'Android no longer lets the app read it. This happens with the Downloads folder: move your songs into a folder of their own, then choose that one. Your songs, playlists and crossfades stay.',
    ok: locked ? 'Allow access' : 'Choose folder',
  });
  if (yes) await $('unlock').onclick();
}

async function* audioIn(directory, path = []) {
  for await (const entry of directory.values()) {
    const place = [...path, entry.name];
    if (entry.kind === 'directory') yield* audioIn(entry, place);
    else if (AUDIO.test(entry.name)) yield { path: place, handle: entry };
  }
}

async function addFolder() {
  let handle;
  try {
    handle = await showDirectoryPicker({ id: 'music', mode: 'read' });
  } catch (error) {
    if (error.name !== 'AbortError') message(`Could not open the folder: ${error.message}`);
    return;
  }
  $('addDialog').close();
  if (/^downloads?$/i.test(handle.name) && !await ask({
    title: 'This is the Downloads folder',
    text: 'Android protects it, so the songs may stop playing later. Better: in your file manager, make a new folder such as “My music”, move your songs there and choose that folder.',
    ok: 'Use it anyway',
  })) return;
  const folders = await db.folders();
  let folder;
  for (const known of folders) if (await known.handle.isSameEntry(handle).catch(() => false)) folder = known;
  if (folder) folder.handle = handle;
  else folders.push(folder = { id: Date.now(), handle });
  await db.saveFolders(folders);
  lost = false;
  await importFolder(folder);
  // Forget folders whose songs have all moved to another one.
  const used = [];
  for (const one of await db.folders()) if (one.id === folder.id || (await db.links(one.id)).length) used.push(one);
  await db.saveFolders(used);
  await checkFolders();
}

async function importFolder(folder) {
  const found = [];
  try {
    for await (const { path, handle } of audioIn(folder.handle)) {
      found.push({ file: await handle.getFile(), link: { folder: folder.id, path, handle } });
      message(`Looking through the folder: ${found.length} songs…`);
    }
  } catch (error) {
    if (error.name === 'NotAllowedError') await folderLost();
    message(error.name === 'NotAllowedError' ? 'Android does not let the app read this folder. Choose another one.' : `Could not read the whole folder: ${error.message}`);
    if (!found.length) return;
  }
  const { done } = await importFiles(found);
  await markSeen(folder.id, done);
  await checkFolders();
}

// Files the app has dealt with once. Songs the user removed and broken files are among
// them, so the automatic check does not bring those back.
async function markSeen(id, paths) {
  const folders = await db.folders();
  const folder = folders.find((f) => f.id === id);
  if (!folder) return;
  folder.seen = [...new Set([...(folder.seen || []), ...paths])];
  await db.saveFolders(folders);
}

// Adds songs that appeared in the folders since the last look. Says nothing if there are none.
let lastLook = 0;
async function findNewSongs() {
  if (phone) return syncPhone();
  if (locked || Date.now() - lastLook < 60000) return;
  lastLook = Date.now();
  for (const folder of await db.folders()) {
    try {
      const known = new Set(folder.seen || await db.links(folder.id));
      const found = [];
      for await (const { path, handle } of audioIn(folder.handle)) {
        if (known.has(path.join('/'))) continue;
        found.push({ file: await handle.getFile(), link: { folder: folder.id, path, handle } });
      }
      if (!found.length) {
        if (!folder.seen) await markSeen(folder.id, known); // folders added before this check existed
        continue;
      }
      const { done, added } = await importFiles(found);
      await markSeen(folder.id, [...known, ...done]);
      if (added) message(`Found ${added} new ${added === 1 ? 'song' : 'songs'} in your folder.`);
    } catch (error) { // the next look tries again
      if (error.name === 'NotAllowedError') await folderLost();
    }
  }
}

$('chooseFolder').onclick = () => ('showDirectoryPicker' in window ? addFolder() : $('importFolder').click());

// Before the app's copy is dropped: the same size, start, middle and end.
async function sameContent(a, b) {
  if (a.size !== b.size) return false;
  const piece = 65536;
  for (const at of [0, Math.floor(a.size / 2), Math.max(0, a.size - piece)]) {
    const [x, y] = await Promise.all([a, b].map(async (f) => new Uint8Array(await f.slice(at, at + piece).arrayBuffer())));
    if (x.some((value, i) => value !== y[i])) return false;
  }
  return true;
}

// items: {file, link}. Without a link the app keeps its own copy of the file. One import
// at a time, or both would add the same songs. Resolves to the number added and the paths
// of linked files that need no second look.
let importing = Promise.resolve();
function importFiles(items) {
  importing = importing.then(() => importNow(items)).catch((error) => {
    message(`Import failed: ${error.message}`);
    return { done: [], added: 0 };
  });
  return importing;
}

async function importNow(items) {
  brokenNames = [];
  reportBroken([]);
  const done = [];
  if (!items.length) {
    message('No songs in that folder.');
    return { done, added: 0 };
  }
  // Asks Android not to delete the library when space runs low.
  if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
  const have = new Map([...songs.values()].map((s) => [`${s.name}|${s.size}`, s]));
  let added = 0, skipped = 0, failed = 0, freed = 0;
  for (const [i, { file, link }] of items.entries()) {
    message(`Importing ${i + 1} of ${items.length}…`);
    try {
      const known = have.get(`${file.name}|${file.size}`);
      if (known) {
        if (link && known.linked) await db.link(known, link); // it may have moved
        else if (link && await sameContent(file, await db.file(known.id))) {
          await db.link({ ...known, linked: true }, link);
          known.linked = true;
          freed += file.size;
        }
        skipped++;
        if (link) done.push(link.path.join('/'));
        continue;
      }
      if (!await opens(file)) {
        reportBroken([file.name]);
        if (link) done.push(link.path.join('/'));
        continue;
      }
      const song = await details(file);
      if (link) song.linked = true;
      song.id = await db.add(song, link || file);
      songs.set(song.id, song);
      have.set(`${file.name}|${file.size}`, song);
      added++;
      if (link) done.push(link.path.join('/'));
    } catch (error) {
      failed++;
      if (error && error.name === 'QuotaExceededError') { message('Storage is full.'); break; }
    }
  }
  message(`Added ${added}.` + (skipped ? ` ${skipped} already there.` : '') + (failed ? ` ${failed} failed.` : '')
    + (freed ? ` Removed duplicate copies: ${Math.max(1, Math.round(freed / 1e6))} MB freed.` : ''));
  render();
  analyse();
  lyrics.run();
  return { done, added };
}

for (const id of ['import', 'importFolder']) {
  $(id).onchange = async () => {
    // A folder also holds pictures and other files.
    const files = [...$(id).files].filter((file) => id === 'import' || AUDIO.test(file.name));
    $('addDialog').close();
    $(id).disabled = true;
    try { await importFiles(files.map((file) => ({ file }))); } finally { $(id).disabled = false; $(id).value = ''; }
  };
}

// Songs without tags imported before file names were split.
async function nameSongs() {
  for (const song of songs.values()) {
    if (song.artist || song.title !== song.name.replace(/\.[^.]+$/, '')) continue;
    const named = splitName(song.name);
    if (named.title === song.title) continue;
    Object.assign(song, named);
    await db.update(song);
  }
}

// Songs imported before covers existed get theirs from the stored file.
async function addMissingCovers() {
  const missing = [...songs.values()].filter((s) => s.cover === undefined && (!s.linked || !locked));
  for (const song of missing) {
    try {
      // Android has the pictures ready; it answers "not found" for songs without one.
      song.cover = phone ? await db.cover(song.id).catch(() => null) : await thumbnail((await tagsOf(await db.file(song.id))).cover);
      if (!songs.has(song.id)) continue;
      await db.update(song);
      const shown = $('list').querySelector(`li[data-id="${song.id}"] .cover`);
      if (shown) shown.replaceWith(cover(song));
    } catch (error) {
      message(`Could not read a cover: ${error.message}`);
    }
  }
  if (missing.length) songChanged();
}

// --- Android app -----------------------------------------------------------------------
// Android keeps the list of all music on the phone. This brings the library in line with
// it: new files are added, moved files are followed. Songs whose file has gone are only
// hidden, so they get their crossfades back when the file returns.
let syncing = false;
async function syncPhone() {
  await checkFolders();
  if (locked || syncing) return render();
  syncing = true;
  try {
    const removed = new Set(await db.removed());
    const names = new Set([...removed].filter((key) => !key.includes('|'))); // from a backup of the web app
    const links = await db.stored();
    const known = new Map([...songs.values()].map((s) => [songKey(s), s]));
    const seen = new Set();
    let added = 0;
    for (const { id: media, ...file } of JSON.parse(phone.songs())) {
      const key = songKey(file);
      if (removed.has(key) || names.has(file.name) || seen.has(key)) continue; // seen: a second copy
      seen.add(key);
      const link = { media, path: [...file.folder.split('/').filter(Boolean), file.name] };
      const song = known.get(key);
      if (!song) {
        const fresh = { ...fromAndroid(file), media };
        fresh.id = await db.add(fresh, link);
        songs.set(fresh.id, fresh);
        if (++added % 50 === 0) message(`Reading your music: ${added} songs…`);
      } else if (song.gone || song.media !== media || String(links.get(song.id).path) !== String(link.path)) {
        delete song.gone;
        song.media = media;
        await db.link(song, link);
      }
    }
    for (const [key, song] of known) {
      if (seen.has(key) || song.gone || !songs.has(song.id)) continue;
      song.gone = true;
      await db.update(song);
      if (song.id !== currentId()) queue = removeFromQueue(queue, song.id);
    }
    const first = !known.size;
    if (added) message(first ? `${songCount(added)} found.` : `Found ${added} new ${added === 1 ? 'song' : 'songs'}.`);
    engine.refresh();
    render();
  } catch (error) {
    message(`Could not read the music on this phone: ${error.message}`);
  } finally { syncing = false; }
  await addMissingCovers();
  analyse();
  lyrics.run();
}

// Commands from the lock screen, headphones and Android itself.
function fromPhone(command, value) {
  if (command === 'play' && !playing) resume();
  if (command === 'pause') pause();
  if (command === 'next') skip();
  if (command === 'prev') back();
  if (command === 'seek') seek(value / 1000);
  if (command === 'access') syncPhone();
  if (command === 'top' || command === 'bottom') document.documentElement.style.setProperty(`--${command}`, `${value}px`);
}

// Android's back gesture. False means there is nothing left to go back to in here.
function phoneBack() {
  const sheet = document.querySelector('dialog[open]');
  if (sheet) sheet.close('');
  else if (!$('player').hidden || !$('goBack').hidden) history.back();
  else if (view !== 'library') show('library');
  else return false;
  return true;
}

// --- Backup ----------------------------------------------------------------------------
$('openSettings').onclick = async () => {
  const removed = phone ? await db.removed() : [];
  $('removedPart').hidden = !removed.length;
  $('removedCount').textContent = `${songCount(removed.length)} hidden from the app`;
  $('settings').showModal();
};
$('openMixing').onclick = () => $('mixing').showModal();
$('bringBack').onclick = async () => {
  await db.saveRemoved([]);
  $('settings').close();
  syncPhone();
};

$('saveBackup').onclick = async () => {
  $('settings').close();
  try {
    // The web app remembers removed files by name only.
    const names = new Set([...songs.values()].map((s) => s.name));
    const removed = phone ? await db.removed()
      : (await db.folders()).flatMap((f) => f.seen || []).map((path) => path.split('/').pop()).filter((name) => !names.has(name));
    const settings = { fade: +$('fade').value, even: $('even').checked, match: $('match').checked, findLyrics: $('findLyrics').checked };
    const text = JSON.stringify(makeBackup([...songs.values()], playlists, settings, [...new Set(removed)]));
    const name = `Mix backup ${new Date().toISOString().slice(0, 10)}.json`;
    if (phone) {
      if (!phone.saveBackup(name, text)) throw new Error('Android did not save the file');
    } else {
      const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    }
    message(`Saved as “${name}” in Downloads.`);
  } catch (error) {
    message(`Could not save the backup: ${error.message}`);
  }
};

$('restore').onchange = async () => {
  const [file] = $('restore').files;
  $('settings').close();
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const { changed, lists, missing } = readBackup(data, [...songs.values()]);
    if (!changed.length) return message('None of the songs in this backup are here. Allow music access first.');
    if (!await ask({
      title: 'Restore this backup?',
      text: `${songCount(changed.length)} and ${lists.length} ${lists.length === 1 ? 'playlist' : 'playlists'} fit this phone. Their crossfades, lyrics and names are replaced by the ones in the backup.${missing ? ` ${songCount(missing)} in the backup are not here.` : ''}`,
      ok: 'Restore',
    })) return;
    for (const song of changed) {
      Object.assign(songs.get(song.id), song);
      await db.update(songs.get(song.id));
    }
    const back = new Set(lists.map((list) => list.id));
    playlists = [...playlists.filter((list) => !back.has(list.id)), ...lists];
    await db.saveLists(playlists);
    const { fade, even, match, findLyrics } = data.settings || {};
    if (Number.isFinite(fade)) $('fade').value = fade;
    for (const [id, on] of Object.entries({ even, match, findLyrics })) if (typeof on === 'boolean') $(id).checked = on;
    showFade();
    engine.refade();
    save();
    if (phone && Array.isArray(data.removed)) {
      const keys = data.removed.filter((key) => typeof key === 'string');
      await db.saveRemoved([...new Set([...await db.removed(), ...keys])]);
      const hide = new Set(keys);
      const restored = new Set(changed.map((s) => s.id));
      await removeSongs([...songs.values()].filter((s) => !restored.has(s.id) && (hide.has(s.name) || hide.has(songKey(s)))).map((s) => s.id));
    }
    render();
    message(`Restored ${songCount(changed.length)} and ${lists.length} ${lists.length === 1 ? 'playlist' : 'playlists'}.`);
  } catch (error) {
    message(`Could not restore: ${error instanceof SyntaxError ? 'this is not a backup of this app' : error.message}.`);
  } finally { $('restore').value = ''; }
};

// --- Sleep timer ---------------------------------------------------------------------
// A silent sound that stops after N minutes of audio time. Unlike setTimeout, it is
// not slowed down in the background. Time spent paused does not count.
$('sleep').onchange = () => {
  if (sleeper) { sleeper.onended = null; sleeper.stop(); sleeper = null; }
  const minutes = +$('sleep').value;
  if (!minutes) return;
  const ctx = engine.context();
  if (!playing) ctx.suspend();
  sleeper = ctx.createConstantSource();
  sleeper.offset.value = 0;
  sleeper.connect(ctx.destination);
  sleeper.start();
  sleeper.stop(ctx.currentTime + minutes * 60);
  sleeper.onended = () => { sleeper = null; $('sleep').value = '0'; pause(); };
};

// --- Wiring --------------------------------------------------------------------------
$('play').onclick = $('miniPlay').onclick = toggle;
$('playerMore').onclick = () => menu(songs.get(currentId()));
$('next').onclick = $('miniNext').onclick = $('upNext').onclick = skip;
$('shuffleAll').onclick = () => {
  const ids = library().map((s) => s.id);
  if (!ids.length) return;
  queue = ordered({ ids, index: Math.floor(Math.random() * ids.length), original: null }, 'shuffle');
  jump(queue.index);
};
// Swiping the cover skips, too.
let swipeFrom = null;
$('stage').onpointerdown = (event) => { swipeFrom = event.clientX; };
$('stage').onpointerup = (event) => {
  const moved = event.clientX - swipeFrom;
  if (swipeFrom === null || Math.abs(moved) < 50) return;
  swipeFrom = null;
  if (moved < 0) skip();
  else jump(queue.index - 1);
};
$('prev').onclick = back;
$('seek').onchange = () => { seek(+$('seek').value); $('seek').blur(); };
for (const mode of ['shuffle', 'smart']) {
  $(mode).onclick = () => changeQueue(ordered(queue, orderMode() === mode ? null : mode));
}
$('even').onchange = () => { engine.relevel(); save(); };
$('match').onchange = () => { engine.refade(); save(); };
$('mix').onclick = async () => {
  if (!playing) return message('Start a song first, then mix into the next one.');
  if (queue.index + 1 >= queue.ids.length) return message('There is no next song to mix into.');
  message('');
  $('mix').disabled = true;
  // The crossfade slider sets the length; off would be a hard cut, so use 4 s then.
  try {
    if (!await engine.mixNow(+$('fade').value || 4)) message('The song is still loading. Try again in a moment.');
  } finally { $('mix').disabled = queue.index + 1 >= queue.ids.length; }
};
function showSpeed() {
  $('speedText').textContent = `${$('speed').value}%`;
  $('speedText').className = $('speed').value === '100' ? '' : 'changed';
  $('speedReset').hidden = $('speed').value === '100';
}
$('speed').oninput = showSpeed;
$('speed').onchange = () => { showSpeed(); engine.setSpeed(+$('speed').value / 100); lockScreenPosition(); };
$('speedReset').onclick = () => { $('speed').value = 100; $('speed').onchange(); };
$('fade').oninput = showFade;
$('fade').onchange = () => { engine.refade(); save(); };
$('search').oninput = render;
$('tabLibrary').onclick = () => show('library');
$('tabQueue').onclick = () => show('queue');
// Tapping outside a sheet closes it.
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (event) => { if (event.target === dialog && event.offsetY < 0) dialog.close(''); });
}
$('folderNote').textContent = 'showDirectoryPicker' in window
  ? 'Recommended: songs play straight from the folder, without a second copy. Keep the files there.'
  : 'This browser cannot play from a folder, so the app copies the songs.';
$('tabLists').onclick = () => show('lists');
setInterval(() => { if (playing) tick(); }, 500);
setInterval(() => { if (playing) followLyrics(); }, 150);
setInterval(() => { if (playing) save(); }, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && songs.size) save();
  else tick();
  if (!document.hidden) { findNewSongs(); lyrics.run(); }
});

(async () => {
  try {
    for (const song of await db.songs()) songs.set(song.id, song);
    await nameSongs();
    await checkFolders();
    playlists = (await db.lists() || []).map((list) => ({ ...list, ids: list.ids.filter((id) => songs.has(id)) }));
    const saved = await db.load();
    if (saved) {
      $('even').checked = saved.even;
      $('match').checked = saved.match ?? true;
      $('findLyrics').checked = saved.findLyrics ?? true;
      $('fade').value = saved.fade ?? 6;
      showFade();
      queue = saved.queue;
      for (const id of queue.ids.filter((x) => !songs.has(x))) queue = removeFromQueue(queue, id);
      resumeAt = saved.position;
      resumeLength = saved.length;
    }
  } catch (error) {
    message(`Could not open your library: ${error.message}`);
  }
  history.replaceState({ view, opened }, '');
  if (phone) for (const side of ['top', 'bottom']) fromPhone(side, phone[side]());
  songChanged();
  if (currentId() !== undefined && !locked) engine.preload(currentId());
  if (phone) return syncPhone();
  addMissingCovers().then(analyse);
  findNewSongs();
})();

if ('serviceWorker' in navigator && !phone) navigator.serviceWorker.register('sw.js');
