/**
 * @fileoverview ZeroChat IndexedDB Storage Engine (`ZeroChatDB`)
 * @module db
 * @description Full browser-only IndexedDB database with zero server storage.
 * Implements session management, message persistence, binary file/vault storage,
 * 5-6 day configurable Auto-Delete Garbage Collector, orphan chunk cleanup,
 * live Storage Quota estimation, JSON backup/restore, TXT/HTML transcript export,
 * and Incognito RAM-only bypass mode (Features 21-40, 142, 192).
 */

'use strict';

import { ZEROCHAT_CONFIG } from './config.js';

export class ZeroChatDatabase {
  constructor() {
    /** @type {IDBDatabase|null} */
    this.db = null;
    this.incognito = false;

    /** In-memory RAM store used when Incognito / Ephemeral mode is active (Feature 40) */
    this.ramStore = {
      sessions: new Map(),
      messages: new Map(),
      files: new Map(),
      auditLogs: []
    };
  }

  /**
   * Initialize IndexedDB schema with clean version upgrade & blocked connection handling.
   * @returns {Promise<IDBDatabase|null>}
   */
  async init() {
    if (!('indexedDB' in window)) {
      console.warn('[ZeroChatDB] IndexedDB unavailable; falling back to RAM-only mode.');
      this.incognito = true;
      return null;
    }

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(ZEROCHAT_CONFIG.DB_NAME, ZEROCHAT_CONFIG.DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;

        // 1. Chat Sessions Store
        if (!db.objectStoreNames.contains('sessions')) {
          const sessionStore = db.createObjectStore('sessions', { keyPath: 'id' });
          sessionStore.createIndex('updatedAt', 'updatedAt', { unique: false });
          sessionStore.createIndex('createdAt', 'createdAt', { unique: false });
          sessionStore.createIndex('pinned', 'pinned', { unique: false });
        }

        // 2. Messages Store
        if (!db.objectStoreNames.contains('messages')) {
          const msgStore = db.createObjectStore('messages', { keyPath: 'id' });
          msgStore.createIndex('sessionId', 'sessionId', { unique: false });
          msgStore.createIndex('timestamp', 'timestamp', { unique: false });
          msgStore.createIndex('expiresAt', 'expiresAt', { unique: false });
        }

        // 3. Files & Media Vault Store (Blobs + Metadata)
        if (!db.objectStoreNames.contains('files')) {
          const fileStore = db.createObjectStore('files', { keyPath: 'id' });
          fileStore.createIndex('sessionId', 'sessionId', { unique: false });
          fileStore.createIndex('createdAt', 'createdAt', { unique: false });
        }

        // 4. Temporary Chunk Buffer Store (for orphan cleanup on reload)
        if (!db.objectStoreNames.contains('temp_chunks')) {
          const chunkStore = db.createObjectStore('temp_chunks', { keyPath: 'chunkKey' });
          chunkStore.createIndex('transferId', 'transferId', { unique: false });
          chunkStore.createIndex('createdAt', 'createdAt', { unique: false });
        }

        // 5. Local Security Audit Log Store (Feature 142)
        if (!db.objectStoreNames.contains('audit_logs')) {
          const auditStore = db.createObjectStore('audit_logs', { keyPath: 'id', autoIncrement: true });
          auditStore.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };

      request.onblocked = () => {
        console.warn('[ZeroChatDB] Upgrade blocked by another open tab.');
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        resolve(this.db);
      };

      request.onerror = (event) => {
        console.error('[ZeroChatDB] Open failed:', event.target.error);
        this.incognito = true;
        reject(event.target.error);
      };
    });
  }

  /**
   * Toggle Incognito / Ephemeral RAM-Only Mode (Feature 40)
   * @param {boolean} enabled
   */
  setIncognitoMode(enabled) {
    this.incognito = Boolean(enabled);
  }

  /**
   * Generic Promise wrapper around an IndexedDB objectStore transaction
   * @private
   */
  _tx(storeName, mode, operation) {
    if (this.incognito || !this.db) {
      return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      try {
        const tx = this.db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const req = operation(store);

        tx.oncomplete = () => resolve(req ? req.result : true);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
      } catch (err) {
        reject(err);
      }
    });
  }

  /* ========================================================================
     SESSION MANAGEMENT (Features 22-25, 33-36)
     ======================================================================== */

  /**
   * Create or update a chat session record
   * @param {Object} session
   */
  async saveSession(session) {
    const record = {
      id: session.id,
      roomId: session.roomId || session.id,
      title: session.title || `Room #${session.roomId || session.id}`,
      topic: session.topic || '',
      role: session.role || 'host',
      createdAt: session.createdAt || Date.now(),
      updatedAt: Date.now(),
      pinned: Boolean(session.pinned),
      draft: session.draft || '',
      lastPreview: session.lastPreview || 'New P2P room created',
      messageCount: Number(session.messageCount || 0)
    };

    if (this.incognito) {
      this.ramStore.sessions.set(record.id, record);
      return record;
    }

    await this._tx('sessions', 'readwrite', (store) => store.put(record));
    return record;
  }

  /**
   * Fetch a single session by ID
   * @param {string} sessionId
   */
  async getSession(sessionId) {
    if (this.incognito) {
      return this.ramStore.sessions.get(sessionId) || null;
    }
    return this._tx('sessions', 'readonly', (store) => store.get(sessionId));
  }

  /**
   * Fetch all sessions sorted by pinned first, then updatedAt descending
   * @returns {Promise<Array<Object>>}
   */
  async getAllSessions() {
    let list = [];
    if (this.incognito) {
      list = Array.from(this.ramStore.sessions.values());
    } else {
      list = (await this._tx('sessions', 'readonly', (store) => store.getAll())) || [];
    }

    return list.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) {
        return a.pinned ? -1 : 1;
      }
      return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    });
  }

  /**
   * Pin or unpin a session (Feature 33)
   */
  async togglePinSession(sessionId) {
    const session = await this.getSession(sessionId);
    if (!session) return null;
    session.pinned = !session.pinned;
    return this.saveSession(session);
  }

  /**
   * Rename a session title (Feature 34)
   */
  async renameSession(sessionId, newTitle) {
    const session = await this.getSession(sessionId);
    if (!session) return null;
    session.title = String(newTitle || '').trim().slice(0, 80) || session.title;
    return this.saveSession(session);
  }

  /**
   * Auto-save typed message draft per session (Feature 36)
   */
  async saveSessionDraft(sessionId, draftText) {
    const session = await this.getSession(sessionId);
    if (!session) return;
    session.draft = String(draftText || '');
    if (this.incognito) {
      this.ramStore.sessions.set(session.id, session);
    } else {
      await this._tx('sessions', 'readwrite', (store) => store.put(session));
    }
  }

  /**
   * Delete an individual session along with its messages and cached files (Feature 35)
   */
  async deleteSession(sessionId) {
    if (this.incognito) {
      this.ramStore.sessions.delete(sessionId);
      for (const [k, m] of this.ramStore.messages.entries()) {
        if (m.sessionId === sessionId) this.ramStore.messages.delete(k);
      }
      for (const [k, f] of this.ramStore.files.entries()) {
        if (f.sessionId === sessionId) this.ramStore.files.delete(k);
      }
      return true;
    }

    await this._tx('sessions', 'readwrite', (store) => store.delete(sessionId));

    const msgs = await this.getMessagesBySession(sessionId);
    if (msgs.length > 0) {
      await this._tx('messages', 'readwrite', (store) => {
        msgs.forEach((m) => store.delete(m.id));
      });
    }

    const files = await this.getFilesBySession(sessionId);
    if (files.length > 0) {
      await this._tx('files', 'readwrite', (store) => {
        files.forEach((f) => store.delete(f.id));
      });
    }
    return true;
  }

  /* ========================================================================
     MESSAGE PERSISTENCE & SEARCH (Features 24, 37, 81, 87)
     ======================================================================== */

  /**
   * Save or update a message in a session
   */
  async saveMessage(message) {
    const record = {
      ...message,
      timestamp: message.timestamp || Date.now()
    };

    if (this.incognito) {
      this.ramStore.messages.set(record.id, record);
    } else {
      await this._tx('messages', 'readwrite', (store) => store.put(record));
    }

    // Update parent session metadata
    const session = await this.getSession(record.sessionId);
    if (session) {
      session.updatedAt = record.timestamp;
      if (record.type === 'text' && record.text) {
        session.lastPreview = record.text.slice(0, 90);
      } else if (record.type === 'file') {
        session.lastPreview = `📎 ${record.fileName || 'File'}`;
      } else if (record.type === 'voice') {
        session.lastPreview = '🎙️ Voice Note';
      }
      session.messageCount = (session.messageCount || 0) + 1;
      await this.saveSession(session);
    }
    return record;
  }

  /**
   * Delete a single message locally (Feature 71)
   */
  async deleteMessage(messageId) {
    if (this.incognito) {
      this.ramStore.messages.delete(messageId);
      return true;
    }
    await this._tx('messages', 'readwrite', (store) => store.delete(messageId));
    return true;
  }

  /**
   * Retrieve all non-expired messages for a specific session
   */
  async getMessagesBySession(sessionId) {
    const now = Date.now();
    let results = [];

    if (this.incognito) {
      results = Array.from(this.ramStore.messages.values()).filter(
        (m) => m.sessionId === sessionId
      );
    } else {
      results = await new Promise((resolve, reject) => {
        if (!this.db) return resolve([]);
        const tx = this.db.transaction('messages', 'readonly');
        const index = tx.objectStore('messages').index('sessionId');
        const req = index.getAll(IDBKeyRange.only(sessionId));
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    }

    // Filter out expired disappearing messages
    const valid = [];
    for (const msg of results) {
      if (msg.expiresAt && msg.expiresAt <= now) {
        await this.deleteMessage(msg.id);
      } else {
        valid.push(msg);
      }
    }

    return valid.sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Cross-session full-text search across sessions, messages, and filenames
   */
  async searchGlobal(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { sessions: [], messages: [] };

    const allSessions = await this.getAllSessions();
    const matchedSessions = allSessions.filter(
      (s) =>
        (s.title && s.title.toLowerCase().includes(q)) ||
        (s.roomId && s.roomId.toLowerCase().includes(q)) ||
        (s.lastPreview && s.lastPreview.toLowerCase().includes(q))
    );

    let allMsgs = [];
    if (this.incognito) {
      allMsgs = Array.from(this.ramStore.messages.values());
    } else if (this.db) {
      allMsgs = (await this._tx('messages', 'readonly', (store) => store.getAll())) || [];
    }

    const matchedMessages = allMsgs
      .filter(
        (m) =>
          (m.text && m.text.toLowerCase().includes(q)) ||
          (m.fileName && m.fileName.toLowerCase().includes(q)) ||
          (m.senderName && m.senderName.toLowerCase().includes(q))
      )
      .slice(0, 60);

    return { sessions: matchedSessions, messages: matchedMessages };
  }

  /* ========================================================================
     FILES & MEDIA VAULT + ORPHAN CHUNK CLEANUP (Features 38-39)
     ======================================================================== */

  /**
   * Save received/sent file blob and metadata into the Vault
   */
  async saveFileRecord(fileRecord) {
    const record = {
      id: fileRecord.id,
      sessionId: fileRecord.sessionId,
      name: fileRecord.name,
      size: fileRecord.size,
      mimeType: fileRecord.mimeType || 'application/octet-stream',
      senderId: fileRecord.senderId,
      senderName: fileRecord.senderName,
      checksum: fileRecord.checksum || '',
      thumbnailDataUrl: fileRecord.thumbnailDataUrl || '',
      blob: fileRecord.blob || null,
      createdAt: fileRecord.createdAt || Date.now()
    };

    if (this.incognito) {
      this.ramStore.files.set(record.id, record);
      return record;
    }

    await this._tx('files', 'readwrite', (store) => store.put(record));
    return record;
  }

  async getFileRecord(fileId) {
    if (this.incognito) {
      return this.ramStore.files.get(fileId) || null;
    }
    return this._tx('files', 'readonly', (store) => store.get(fileId));
  }

  async getFilesBySession(sessionId) {
    if (this.incognito) {
      return Array.from(this.ramStore.files.values()).filter((f) => f.sessionId === sessionId);
    }
    return new Promise((resolve, reject) => {
      if (!this.db) return resolve([]);
      const tx = this.db.transaction('files', 'readonly');
      const index = tx.objectStore('files').index('sessionId');
      const req = index.getAll(IDBKeyRange.only(sessionId));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async getAllVaultFiles() {
    let list = [];
    if (this.incognito) {
      list = Array.from(this.ramStore.files.values());
    } else {
      list = (await this._tx('files', 'readonly', (store) => store.getAll())) || [];
    }
    return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  /**
   * Purge incomplete orphan file chunks left over from interrupted transfers (Feature 39)
   */
  async cleanupOrphanChunks() {
    if (this.incognito || !this.db) return 0;
    const cutoff = Date.now() - ZEROCHAT_CONFIG.STORAGE.ORPHAN_CHUNK_MAX_AGE_MS;
    const chunks = (await this._tx('temp_chunks', 'readonly', (store) => store.getAll())) || [];
    const stale = chunks.filter((c) => (c.createdAt || 0) < cutoff);

    if (stale.length > 0) {
      await this._tx('temp_chunks', 'readwrite', (store) => {
        stale.forEach((c) => store.delete(c.chunkKey));
      });
    }
    return stale.length;
  }

  /* ========================================================================
     5–6 DAY AUTO-DELETE GARBAGE COLLECTOR & QUOTA METER (Features 26-28, 192)
     ======================================================================== */

  /**
   * Automatically delete sessions, messages, and blobs older than retentionDays (5 or 6 days default).
   * Pinned sessions are preserved unless manually deleted.
   * @param {number} retentionDays - Number of days (0 = never delete)
   * @returns {Promise<{purgedSessions: number, nextPurgeTimestamp: number|null}>}
   */
  async runGarbageCollector(retentionDays = ZEROCHAT_CONFIG.STORAGE.DEFAULT_RETENTION_DAYS) {
    await this.cleanupOrphanChunks();

    if (!retentionDays || retentionDays <= 0 || this.incognito || !this.db) {
      return { purgedSessions: 0, nextPurgeTimestamp: null };
    }

    const maxAgeMs = retentionDays * 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - maxAgeMs;
    const sessions = await this.getAllSessions();

    let purgedCount = 0;
    let oldestRemaining = null;

    for (const s of sessions) {
      if (s.pinned) continue;
      const lastActivity = s.updatedAt || s.createdAt || 0;
      if (lastActivity < cutoff) {
        await this.deleteSession(s.id);
        purgedCount++;
      } else if (oldestRemaining === null || lastActivity < oldestRemaining) {
        oldestRemaining = lastActivity;
      }
    }

    const nextPurgeTimestamp = oldestRemaining ? oldestRemaining + maxAgeMs : Date.now() + maxAgeMs;
    return { purgedSessions: purgedCount, nextPurgeTimestamp };
  }

  /**
   * Query live browser StorageManager quota and usage in MB (Feature 27)
   * @returns {Promise<{usedMB: number, quotaMB: number, percent: number, lowSpace: boolean}>}
   */
  async getStorageQuota() {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      try {
        const { usage = 0, quota = 0 } = await navigator.storage.estimate();
        const usedMB = +(usage / (1024 * 1024)).toFixed(2);
        const quotaMB = +(quota / (1024 * 1024)).toFixed(0);
        const freeMB = quotaMB - usedMB;
        const percent = quota > 0 ? Math.min(100, +((usage / quota) * 100).toFixed(2)) : 0;
        return {
          usedMB,
          quotaMB,
          percent,
          lowSpace: quotaMB > 0 && freeMB < ZEROCHAT_CONFIG.STORAGE.LOW_STORAGE_WARN_MB
        };
      } catch (_err) {
        // Fallback below
      }
    }
    return { usedMB: 0, quotaMB: 1024, percent: 0, lowSpace: false };
  }

  /* ========================================================================
     BACKUP, RESTORE & EXPORT GENERATORS (Features 28-32, 142)
     ======================================================================== */

  async logSecurityEvent(eventType, detail) {
    const entry = {
      eventType,
      detail,
      timestamp: Date.now()
    };
    if (this.incognito || !this.db) {
      this.ramStore.auditLogs.push(entry);
      return;
    }
    await this._tx('audit_logs', 'readwrite', (store) => store.add(entry));
  }

  async getSecurityAuditLogs() {
    if (this.incognito || !this.db) {
      return [...this.ramStore.auditLogs].reverse();
    }
    const logs = (await this._tx('audit_logs', 'readonly', (store) => store.getAll())) || [];
    return logs.sort((a, b) => b.timestamp - a.timestamp).slice(0, 100);
  }

  /**
   * Export session(s) as formatted plain text (.txt) (Feature 29)
   */
  async exportAsText(sessionId = null) {
    const sessions = sessionId
      ? [await this.getSession(sessionId)].filter(Boolean)
      : await this.getAllSessions();

    const lines = [
      `====================================================`,
      `ZEROCHAT P2P TRANSCRIPT EXPORT`,
      `Exported At: ${new Date().toLocaleString()}`,
      `====================================================\n`
    ];

    for (const s of sessions) {
      lines.push(`--- SESSION: ${s.title} (${s.roomId}) | Created: ${new Date(s.createdAt).toLocaleString()} ---`);
      const msgs = await this.getMessagesBySession(s.id);
      for (const m of msgs) {
        const time = new Date(m.timestamp).toLocaleTimeString();
        const author = m.senderName || m.senderId || 'System';
        const body = m.type === 'file' ? `[FILE: ${m.fileName} (${m.fileSize} bytes)]` : (m.text || '');
        lines.push(`[${time}] ${author}: ${body}`);
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  /**
   * Export complete JSON backup including base64 thumbnails (Feature 30)
   */
  async exportFullBackupJson() {
    const sessions = await this.getAllSessions();
    const allMessages = [];
    for (const s of sessions) {
      const msgs = await this.getMessagesBySession(s.id);
      allMessages.push(...msgs);
    }
    const files = await this.getAllVaultFiles();
    const fileMetaOnly = files.map(({ blob, ...meta }) => meta);

    return JSON.stringify(
      {
        app: ZEROCHAT_CONFIG.APP_NAME,
        version: ZEROCHAT_CONFIG.APP_VERSION,
        exportedAt: Date.now(),
        sessions,
        messages: allMessages,
        files: fileMetaOnly
      },
      null,
      2
    );
  }

  /**
   * Import JSON backup file to restore history offline (Feature 31)
   */
  async importBackupJson(jsonString) {
    const parsed = JSON.parse(jsonString);
    if (!parsed || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.messages)) {
      throw new Error('Invalid ZeroChat backup JSON format.');
    }

    for (const s of parsed.sessions) {
      await this.saveSession(s);
    }
    for (const m of parsed.messages) {
      if (this.incognito) {
        this.ramStore.messages.set(m.id, m);
      } else {
        await this._tx('messages', 'readwrite', (store) => store.put(m));
      }
    }
    if (Array.isArray(parsed.files)) {
      for (const f of parsed.files) {
        await this.saveFileRecord(f);
      }
    }
    return {
      sessionsRestored: parsed.sessions.length,
      messagesRestored: parsed.messages.length
    };
  }

  /**
   * Export clean printable HTML transcript view (Feature 32)
   */
  async exportAsPrintableHtml(sessionId) {
    const session = await this.getSession(sessionId);
    if (!session) return '';
    const msgs = await this.getMessagesBySession(sessionId);

    const escapeHtml = (str) =>
      String(str || '')
        .replace(/&/g, '&')
        .replace(/</g, '<')
        .replace(/>/g, '>');

    const rows = msgs
      .map((m) => {
        const time = new Date(m.timestamp).toLocaleString();
        const sender = escapeHtml(m.senderName || m.senderId || 'System');
        const content =
          m.type === 'file'
            ? `<em>📎 File: ${escapeHtml(m.fileName)} (${m.fileSize} bytes)</em>`
            : escapeHtml(m.text || '');
        return `<div style="padding:8px 0;border-bottom:1px solid #e5e7eb;">
          <div style="font-size:12px;color:#6b7280;"><strong>${sender}</strong> • ${time}</div>
          <div style="margin-top:4px;white-space:pre-wrap;">${content}</div>
        </div>`;
      })
      .join('');

    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(session.title)} — ZeroChat Transcript</title></head>
<body style="font-family:system-ui,sans-serif;max-width:780px;margin:24px auto;padding:0 16px;color:#111827;">
  <h1 style="margin-bottom:4px;">${escapeHtml(session.title)}</h1>
  <p style="color:#6b7280;font-size:13px;">Room ID: ${escapeHtml(session.roomId)} • Created: ${new Date(session.createdAt).toLocaleString()}</p>
  <hr style="margin:16px 0;border:none;border-top:2px solid #111827;">
  ${rows}
</body></html>`;
  }

  /**
   * Panic Button: Instantly wipe IndexedDB, localStorage, sessionStorage, and Service Worker Caches (Feature 28)
   */
  async nukeAllData() {
    this.ramStore.sessions.clear();
    this.ramStore.messages.clear();
    this.ramStore.files.clear();
    this.ramStore.auditLogs = [];

    if (this.db) {
      this.db.close();
      this.db = null;
    }

    await new Promise((resolve) => {
      const delReq = indexedDB.deleteDatabase(ZEROCHAT_CONFIG.DB_NAME);
      delReq.onsuccess = () => resolve(true);
      delReq.onerror = () => resolve(false);
      delReq.onblocked = () => resolve(false);
    });

    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch (_err) {
      // Ignore restricted storage contexts
    }

    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    return true;
  }
}
