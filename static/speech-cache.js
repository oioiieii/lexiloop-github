const speechTakes = new Map();
let speechDatabase;

function openSpeechDatabase() {
  speechDatabase ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('lexiloop-speech', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('takes');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(tr('Хранилище записей недоступно.')));
  });
  return speechDatabase;
}

async function loadSpeechTake(key) {
  if (speechTakes.has(key)) return speechTakes.get(key);
  try {
    const db = await openSpeechDatabase();
    const saved = await new Promise((resolve, reject) => {
      const request = db.transaction('takes').objectStore('takes').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (speechTakes.has(key)) return speechTakes.get(key);
    if (saved) speechTakes.set(key, saved);
    return saved;
  } catch {
    return speechTakes.get(key);
  }
}

function rememberSpeechTake(key, take) {
  speechTakes.set(key, take);
  void openSpeechDatabase().then(db => {
    const transaction = db.transaction('takes', 'readwrite');
    transaction.objectStore('takes').put(take, key);
  }).catch(() => {
    // The recording remains available in this tab if persistent storage is blocked.
  });
}

