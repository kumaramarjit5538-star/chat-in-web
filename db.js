// IndexedDB wrapper: sessions (chat history + file metadata) and blobs (cached received files).
const DB = (() => {
  let db;
  const open = () => new Promise((res, rej) => {
    const r = indexedDB.open('ldchat', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('sessions', { keyPath: 'id' });
      d.createObjectStore('blobs', { keyPath: 'key' });
    };
    r.onsuccess = () => { db = r.result; res(); };
    r.onerror = () => rej(r.error);
  });

  const tx = (stores, mode, fn) => new Promise((res, rej) => {
    const t = db.transaction(stores, mode);
    let r;
    try { r = fn(t); } catch (e) { return rej(e); }
    t.oncomplete = () => res(r && r.result);
    t.onerror = t.onabort = () => rej(t.error);
  });

  const saveSession = s => tx('sessions', 'readwrite', t => t.objectStore('sessions').put(s));
  const getSession = id => tx('sessions', 'readonly', t => t.objectStore('sessions').get(id));
  const listSessions = async () =>
    ((await tx('sessions', 'readonly', t => t.objectStore('sessions').getAll())) || [])
      .sort((a, b) => b.created - a.created);

  const deleteSession = async id => {
    const s = await getSession(id);
    return tx(['sessions', 'blobs'], 'readwrite', t => {
      (s?.messages || []).forEach(m => m.fid && t.objectStore('blobs').delete(m.fid));
      return t.objectStore('sessions').delete(id);
    });
  };

  const putBlob = (key, blob) => tx('blobs', 'readwrite', t => t.objectStore('blobs').put({ key, blob, ts: Date.now() }));
  const getBlob = async key => (await tx('blobs', 'readonly', t => t.objectStore('blobs').get(key)))?.blob || null;

  // Garbage-collect sessions and blobs older than `days` (0 = never auto-delete).
  const cleanup = async days => {
    if (!days) return 0;
    const cut = Date.now() - days * 864e5;
    let n = 0;
    for (const s of await listSessions()) if (s.updated < cut) { await deleteSession(s.id); n++; }
    const blobs = (await tx('blobs', 'readonly', t => t.objectStore('blobs').getAll())) || [];
    for (const b of blobs) if (b.ts < cut) await tx('blobs', 'readwrite', t => t.objectStore('blobs').delete(b.key));
    return n;
  };

  const wipe = async () => {
    await tx(['sessions', 'blobs'], 'readwrite', t => {
      t.objectStore('sessions').clear();
      return t.objectStore('blobs').clear();
    });
    localStorage.clear();
  };

  return { open, saveSession, getSession, listSessions, deleteSession, putBlob, getBlob, cleanup, wipe };
})();
