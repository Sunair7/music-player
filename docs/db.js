// Storage on the phone (IndexedDB). `songs` holds details, `files` holds the audio or a
// link to a file in a folder the user chose: {folder, path, handle}. `state` also
// remembers the queue, position, settings, playlists and folders.
const db = (() => {
  let opened;
  const open = () => opened ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('music-player', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('songs', { keyPath: 'id', autoIncrement: true });
      request.result.createObjectStore('files');
      request.result.createObjectStore('state');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  // Runs `work` in one transaction and resolves when it is safely written.
  async function run(stores, mode, work) {
    const tx = (await open()).transaction(stores, mode);
    return new Promise((resolve, reject) => {
      const request = work(tx);
      tx.oncomplete = () => resolve(request && request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }

  // Opens a linked file. Stored file handles may lose their permission while the folder
  // keeps it, so then walk down from the folder.
  async function openLink({ folder, path, handle }) {
    if (await handle.queryPermission({ mode: 'read' }) === 'granted') {
      try { return await handle.getFile(); } catch { /* try it through the folder */ }
    }
    const found = (await folders()).find((f) => f.id === folder);
    if (!found) throw new DOMException('folder unknown', 'NotFoundError');
    let place = found.handle;
    for (const name of path.slice(0, -1)) place = await place.getDirectoryHandle(name);
    return (await place.getFileHandle(path[path.length - 1])).getFile();
  }

  const folders = async () => await run(['state'], 'readonly', (tx) => tx.objectStore('state').get('folders')) || [];

  return {
    folders,
    saveFolders: (value) => run(['state'], 'readwrite', (tx) => tx.objectStore('state').put(value, 'folders')),
    songs: () => run(['songs'], 'readonly', (tx) => tx.objectStore('songs').getAll()),
    async file(id) {
      const stored = await run(['files'], 'readonly', (tx) => tx.objectStore('files').get(id));
      return stored instanceof Blob ? stored : openLink(stored);
    },
    // Paths (as text) of all songs linked to a folder.
    async links(folder) {
      const all = await run(['files'], 'readonly', (tx) => tx.objectStore('files').getAll());
      return all.filter((x) => x.path && x.folder === folder).map((x) => x.path.join('/'));
    },
    // Song id -> the folders its file lies in, as text. Empty for the app's own copies.
    async places() {
      let keys;
      const all = await run(['files'], 'readonly', (tx) => {
        keys = tx.objectStore('files').getAllKeys();
        return tx.objectStore('files').getAll();
      });
      return new Map(keys.result.map((id, i) => [id, all[i].path ? all[i].path.slice(0, -1).join('/') : '']));
    },
    // Replaces the app's copy (or an older link) by a link, together with the details.
    link: (song, link) => run(['songs', 'files'], 'readwrite', (tx) => {
      tx.objectStore('songs').put(song);
      tx.objectStore('files').put(link, song.id);
    }),
    // Details and audio are saved together, so neither exists without the other.
    add: (song, file) => run(['songs', 'files'], 'readwrite', (tx) => {
      const request = tx.objectStore('songs').add(song);
      request.onsuccess = () => tx.objectStore('files').put(file, request.result);
      return request;
    }),
    update: (song) => run(['songs'], 'readwrite', (tx) => tx.objectStore('songs').put(song)),
    remove: (ids) => run(['songs', 'files'], 'readwrite', (tx) => {
      for (const id of ids) {
        tx.objectStore('songs').delete(id);
        tx.objectStore('files').delete(id);
      }
    }),
    load: () => run(['state'], 'readonly', (tx) => tx.objectStore('state').get('player')),
    save: (value) => run(['state'], 'readwrite', (tx) => tx.objectStore('state').put(value, 'player')),
    lists: () => run(['state'], 'readonly', (tx) => tx.objectStore('state').get('playlists')),
    saveLists: (value) => run(['state'], 'readwrite', (tx) => tx.objectStore('state').put(value, 'playlists')),
  };
})();
