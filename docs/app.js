const $ = (id) => document.getElementById(id);
const songs = new Map();
let playlists = []; // {id, name, ids, fades}
let opened = null; // id of the playlist on screen
let queue = { ids: [], index: 0, original: null };
let playing = false;
let resumeAt = 0; // position to start from when nothing is loaded yet
let resumeLength = 0; // that song's length, so the slider looks right before loading
let view = 'library'; // or queue, lists, list (one playlist), pick (choosing its songs)
let sleeper = null;
let failures = 0;
let starts = 0; // only the newest request controls the loading bar

const engine = createEngine({
  file: (id) => db.file(id),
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
    message(`Cannot play "${songs.get(id).title}": ${error.message}`);
    queue = removeFromQueue(queue, id);
    engine.refresh();
    render();
  },
});

const message = (text) => { $('message').textContent = text; };
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const playlist = (id) => playlists.find((list) => list.id === id);
const currentId = () => queue.ids[queue.index];
function showFade() { $('fadeText').textContent = +$('fade').value ? `${$('fade').value} s` : 'off'; }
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
helper.src = silentWav();
// A phone call or unplugging pauses the helper; the music follows it. Both events
// arrive late, so check what the helper is doing now.
helper.onpause = () => { if (helper.paused && playing) pause(); };
helper.onplay = () => { if (!helper.paused && !playing) resume(); };

// --- Transport -----------------------------------------------------------------------
function setPlaying(value) {
  playing = value;
  const ctx = engine.context();
  if (value) { ctx.resume(); helper.play().catch(() => {}); }
  else { ctx.suspend(); helper.pause(); }
  $('play').textContent = value ? '⏸' : '▶';
  $('play').setAttribute('aria-label', value ? 'Pause' : 'Play');
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = value ? 'playing' : 'paused';
  lockScreenPosition();
  save();
}

async function start(offset) {
  const id = currentId();
  if (id === undefined) return;
  setPlaying(true); // first, while the tap still counts as permission to play sound
  const mine = ++starts;
  // Songs already decoded start at once, so wait a moment before showing the bar.
  const slow = setTimeout(() => { if (mine === starts) $('loading').hidden = false; }, 150);
  try {
    await engine.play(id, offset);
    failures = 0;
    lockScreenPosition();
  } catch (error) {
    message(`Cannot play "${songs.get(id).title}": ${error.message}`);
    // Skip a broken file, but give up if several in a row fail.
    if (++failures < 3 && queue.index + 1 < queue.ids.length) jump(queue.index + 1);
    else { engine.stop(); setPlaying(false); }
  } finally {
    clearTimeout(slow);
    if (mine === starts) $('loading').hidden = true;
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
}

// --- Saving (resume where you left off) ----------------------------------------------
function save() {
  db.save({ queue, position: position(), length: engine.duration() || resumeLength, even: $('even').checked, match: $('match').checked, fade: +$('fade').value })
    .catch((error) => message(`Could not save: ${error.message}`));
}

// --- Screen --------------------------------------------------------------------------
function tick() {
  const duration = engine.duration() || (resumeAt ? resumeLength : 0);
  const at = position();
  $('seek').max = duration || 1;
  $('seek').disabled = !engine.duration();
  if (document.activeElement !== $('seek')) $('seek').value = at;
  $('time').textContent = clock(at);
  $('duration').textContent = duration ? clock(duration) : '';
}

function library() {
  const words = $('search').value.toLowerCase();
  return [...songs.values()]
    .filter((s) => `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(words))
    .sort((a, b) => a.artist.localeCompare(b.artist) || a.album.localeCompare(b.album)
      || a.track - b.track || a.title.localeCompare(b.title));
}

function cover(song) {
  const url = coverUrl(song);
  const box = document.createElement(url ? 'img' : 'span'); // a plain square without art
  box.className = 'cover';
  if (url) Object.assign(box, { alt: '', loading: 'lazy', src: url });
  return box;
}

function row(song, onTap) {
  const item = document.createElement('li');
  if (song.id === currentId()) item.className = 'current';
  const main = document.createElement('button');
  main.className = 'song';
  const title = document.createElement('span');
  title.textContent = song.title;
  const detail = document.createElement('small');
  detail.textContent = detailText(song);
  item.dataset.id = song.id;
  main.append(title, detail);
  main.onclick = onTap;
  const more = document.createElement('button');
  more.textContent = '⋯';
  more.setAttribute('aria-label', `More for ${song.title}`);
  more.onclick = () => menu(song);
  item.append(cover(song), main, more);
  return item;
}

// --- Tempo and key -------------------------------------------------------------------
function detailText(song) {
  const { bpm, key } = tempoAndKey(song);
  return [song.artist, song.album, bpm ? `${Math.round(bpm)} BPM` : '', key ? camelot(key) : '',
    song.fade === undefined ? '' : `fade ${song.fade} s`]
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
  button.textContent = '≡';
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

function show(name) {
  view = name;
  message('');
  render();
  document.querySelector('main').scrollTop = 0;
}

// The saved order counts, so a playlist never starts shuffled.
function playFrom(list, index) {
  if (!list.ids.length) return;
  queue = { ids: [...list.ids], index, original: null, list: list.id };
  jump(index);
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

function addList(ids, fades) {
  const name = (prompt('Name of the playlist:') || '').trim();
  if (!name) return;
  const list = { id: Date.now(), name, ids, fades };
  playlists.push(list);
  saveLists();
  opened = list.id;
  show(ids.length ? 'list' : 'pick');
}

function showPickCount(list) {
  const count = list.ids.length;
  $('pickCount').textContent = `${count} ${count === 1 ? 'song' : 'songs'} in “${list.name}”`;
}

$('newList').onclick = () => addList([], {});
$('saveQueue').onclick = () => {
  const from = playlist(queue.list); // a changed playlist keeps its crossfades
  addList([...queue.ids], from ? { ...from.fades } : {});
};
$('playList').onclick = () => playFrom(playlist(opened), 0);
$('pickSongs').onclick = () => show('pick');
$('pickDone').onclick = () => show('list');
$('renameList').onclick = () => {
  const list = playlist(opened);
  const name = (prompt('New name:', list.name) || '').trim();
  if (!name) return;
  list.name = name;
  saveLists();
  render();
};
$('deleteList').onclick = () => {
  const list = playlist(opened);
  if (!confirm(`Delete the playlist "${list.name}" and its crossfades? The songs stay in the app.`)) return;
  playlists = playlists.filter((other) => other !== list);
  saveLists();
  engine.refade();
  show('lists');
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
    name.textContent = list.name;
    const count = document.createElement('small');
    count.textContent = `${list.ids.length} ${list.ids.length === 1 ? 'song' : 'songs'}`;
    open.append(name, count);
    open.onclick = () => { opened = list.id; show('list'); };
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
        pair.textContent = `↓ Crossfade: ${fade === undefined ? 'automatic' : fade ? `${fade} s` : 'off'}`;
        pair.setAttribute('aria-label', `${pair.textContent.slice(2)}, from ${song.title} into ${next.title}`);
        pair.onclick = () => editPair(list, song, next);
        item.append(pair);
      }
      return item;
    });
  },
  pick: () => {
    const list = playlist(opened);
    return library().map((song) => {
      const mark = () => {
        const picked = list.ids.includes(song.id);
        item.classList.toggle('picked', picked);
        item.querySelector('.song').setAttribute('aria-pressed', picked);
        showPickCount(list);
      };
      const item = row(song, () => {
        changeList(list, list.ids.includes(song.id) ? list.ids.filter((x) => x !== song.id) : [...list.ids, song.id]);
        mark();
      });
      item.lastChild.remove(); // no menu while choosing
      mark();
      return item;
    });
  },
};

const hints = {
  lists: () => (playlists.length ? '' : 'No playlists yet. A playlist keeps your songs in order, with a crossfade for each pair.'),
  list: () => (playlist(opened).ids.length ? '' : 'This playlist is empty. Tap “Pick songs”.'),
  pick: () => 'Tap songs in the order you want them. Tap again to take one out.',
};

function render() {
  const rows = screens[view]();
  // Rebuilding the list in the middle of a drag would drop the row being held.
  if (!dragging) $('list').replaceChildren(...rows);
  $('empty').hidden = songs.size > 0;
  $('search').hidden = view !== 'library' && view !== 'pick';
  $('listsTools').hidden = view !== 'lists';
  $('saveQueue').disabled = !queue.ids.length;
  $('listTools').hidden = view !== 'list';
  if (view === 'list') $('listName').textContent = playlist(opened).name;
  $('pickTools').hidden = view !== 'pick';
  $('hint').textContent = songs.size && hints[view] ? hints[view]() : '';
  $('hint').hidden = !$('hint').textContent;
  $('tabLibrary').setAttribute('aria-pressed', view === 'library');
  $('tabQueue').setAttribute('aria-pressed', view === 'queue');
  $('tabLists').setAttribute('aria-pressed', ['lists', 'list', 'pick'].includes(view));
  const song = songs.get(currentId());
  $('title').textContent = song ? song.title : 'Nothing playing';
  $('artist').textContent = song ? song.artist : '';
  $('art').hidden = !coverUrl(song);
  if (coverUrl(song)) $('art').src = coverUrl(song);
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

async function removeSong(song) {
  if (song.id === currentId()) { pause(); engine.stop(); resumeAt = 0; }
  queue = removeFromQueue(queue, song.id);
  playlists = playlists.map((one) => removeFromList(one, song.id));
  saveLists();
  songs.delete(song.id); // first, so the analysis cannot save it again
  await db.remove(song.id);
  URL.revokeObjectURL(covers.get(song.id));
  covers.delete(song.id);
  engine.refresh();
  songChanged();
}

function menu(song) {
  const list = view === 'list' ? playlist(opened) : null;
  $('menuTitle').textContent = song.title;
  $('unlist').hidden = !list;
  $('menuFade').hidden = Boolean(list); // the playlist has its own, between the songs
  $('menu').returnValue = '';
  $('menu').onclose = async () => {
    const choice = $('menu').returnValue;
    if (choice === 'tempo') editTempo(song);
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
    if (choice === 'remove' && confirm(`Remove "${song.title}" from this app? The file on your phone stays.`)) {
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
  return {
    cover: await thumbnail(tags.cover),
    title: tags.title || file.name.replace(/\.[^.]+$/, ''),
    artist: tags.artist || '',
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

async function importFiles(files) {
  brokenNames = [];
  reportBroken([]);
  if (!files.length) return message('No songs in that folder.');
  // Asks Android not to delete the library when space runs low.
  if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
  const have = new Set([...songs.values()].map((s) => `${s.name}|${s.size}`));
  let added = 0, skipped = 0, failed = 0;
  for (const [i, file] of files.entries()) {
    message(`Importing ${i + 1} of ${files.length}…`);
    if (have.has(`${file.name}|${file.size}`)) { skipped++; continue; }
    try {
      if (!await opens(file)) { reportBroken([file.name]); continue; }
      const song = await details(file);
      song.id = await db.add(song, file);
      songs.set(song.id, song);
      have.add(`${file.name}|${file.size}`);
      added++;
    } catch (error) {
      failed++;
      if (error && error.name === 'QuotaExceededError') { message('Storage is full.'); break; }
    }
  }
  message(`Added ${added}.` + (skipped ? ` ${skipped} already there.` : '') + (failed ? ` ${failed} failed.` : ''));
  render();
  analyse();
}

for (const id of ['import', 'importFolder']) {
  $(id).onchange = async () => {
    // A folder also holds pictures and other files.
    const files = [...$(id).files].filter((file) => id === 'import' || AUDIO.test(file.name));
    $('addDialog').close();
    $(id).disabled = true;
    try { await importFiles(files); } finally { $(id).disabled = false; $(id).value = ''; }
  };
}

// Songs imported before covers existed get theirs from the stored file.
async function addMissingCovers() {
  const missing = [...songs.values()].filter((s) => s.cover === undefined);
  for (const song of missing) {
    try {
      song.cover = await thumbnail((await tagsOf(await db.file(song.id))).cover);
      if (songs.has(song.id)) await db.update(song);
    } catch (error) {
      message(`Could not read a cover: ${error.message}`);
    }
  }
  if (missing.length) songChanged();
}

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
$('play').onclick = toggle;
$('next').onclick = skip;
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
  } finally { $('mix').disabled = false; }
};
function showSpeed() {
  $('speedText').textContent = `${$('speed').value}%`;
  $('speedNote').textContent = $('speed').value === '100' ? '' : `· ${$('speed').value}%`;
}
$('speed').oninput = showSpeed;
$('speed').onchange = () => { showSpeed(); engine.setSpeed(+$('speed').value / 100); lockScreenPosition(); };
$('speedReset').onclick = () => { $('speed').value = 100; $('speed').onchange(); };
$('fade').oninput = showFade;
$('fade').onchange = () => { engine.refade(); save(); };
$('search').oninput = render;
$('tabLibrary').onclick = () => { view = 'library'; render(); };
$('tabQueue').onclick = () => { view = 'queue'; render(); };
$('tabLists').onclick = () => show('lists');
setInterval(() => { if (playing) tick(); }, 500);
setInterval(() => { if (playing) save(); }, 5000);
document.addEventListener('visibilitychange', () => { if (document.hidden && songs.size) save(); else tick(); });

(async () => {
  try {
    for (const song of await db.songs()) songs.set(song.id, song);
    playlists = (await db.lists() || []).map((list) => ({ ...list, ids: list.ids.filter((id) => songs.has(id)) }));
    const saved = await db.load();
    if (saved) {
      $('even').checked = saved.even;
      $('match').checked = saved.match ?? true;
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
  songChanged();
  if (currentId() !== undefined) engine.preload(currentId());
  addMissingCovers().then(analyse);
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
