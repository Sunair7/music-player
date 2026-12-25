// Storage on the phone (IndexedDB). `songs` holds details, `files` holds the audio,
// `state` remembers the queue, position and settings.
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

  return {
    songs: () => run(['songs'], 'readonly', (tx) => tx.objectStore('songs').getAll()),
    file: (id) => run(['files'], 'readonly', (tx) => tx.objectStore('files').get(id)),
    // Details and audio are saved together, so neither exists without the other.
    add: (song, file) => run(['songs', 'files'], 'readwrite', (tx) => {
      const request = tx.objectStore('songs').add(song);
      request.onsuccess = () => tx.objectStore('files').put(file, request.result);
      return request;
    }),
    update: (song) => run(['songs'], 'readwrite', (tx) => tx.objectStore('songs').put(song)),
    remove: (id) => run(['songs', 'files'], 'readwrite', (tx) => {
      tx.objectStore('songs').delete(id);
      tx.objectStore('files').delete(id);
    }),
    load: () => run(['state'], 'readonly', (tx) => tx.objectStore('state').get('player')),
    save: (value) => run(['state'], 'readwrite', (tx) => tx.objectStore('state').put(value, 'player')),
    lists: () => run(['state'], 'readonly', (tx) => tx.objectStore('state').get('playlists')),
    saveLists: (value) => run(['state'], 'readwrite', (tx) => tx.objectStore('state').put(value, 'playlists')),
  };
})();
