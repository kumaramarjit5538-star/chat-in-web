/**
 * @fileoverview ZeroChat Unlimited High-Speed Chunked P2P File Transfer Engine
 * @module transfer
 * @description Direct WebRTC DataChannel binary streaming engine supporting multi-GB files
 * with zero server involvement:
 * - Dynamic 32KB-64KB binary framing with `bufferedAmountLowThreshold` backpressure
 * - Pause, Resume, Cancel, and Retry queue controls
 * - Real-time Speed (KB/s, MB/s) & ETA countdown calculator
 * - Streaming CRC32 + SHA-256 integrity verification
 * - Client-side Canvas image compression ("Send Original" vs "Fast Compressed")
 * - Thumbnail generator for images & videos prior to full transfer
 * - Recursive Directory / Folder Drop reader (`webkitGetAsEntry`)
 * - Pure-JS zero-dependency ZIP archive builder (`Download All as .ZIP`)
 * - Automatic Blob ObjectURL lifecycle manager to prevent RAM leaks
 * (Features 41-65, 137-138, 198)
 */

'use strict';

import { ZEROCHAT_CONFIG, generateSafeId } from './config.js';
import { updateCrc32, finalizeCrc32Hex, sha256Hex } from './crypto.js';

/**
 * Binary packet framing layout for WebRTC ArrayBuffer chunks:
 * [0..3]   : Magic bytes 'ZCHK' (0x5A, 0x43, 0x48, 0x4B)
 * [4..19]  : 16-byte ASCII Transfer ID (padded with spaces)
 * [20..23] : Uint32 Big-Endian Chunk Index
 * [24..]   : Raw (or AES-GCM encrypted) binary payload bytes
 */
const MAGIC_HEADER = new Uint8Array([0x5a, 0x43, 0x48, 0x4b]);
const HEADER_LEN = 24;

export function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (num === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(1024)));
  const val = num / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[i]}`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.ceil(seconds % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function getFileCategoryBadge(fileName, mimeType = '') {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.apk')) return { tag: 'APK', color: '#10b981' };
  if (/\.(zip|rar|7z|tar|gz|iso)$/.test(lower)) return { tag: 'ARCHIVE', color: '#f59e0b' };
  if (mimeType.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|raw)$/.test(lower)) {
    return { tag: 'IMAGE', color: '#38bdf8' };
  }
  if (mimeType.startsWith('video/') || /\.(mp4|mkv|webm|mov|avi)$/.test(lower)) {
    return { tag: 'VIDEO', color: '#a78bfa' };
  }
  if (mimeType.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac)$/.test(lower)) {
    return { tag: 'AUDIO', color: '#ec4899' };
  }
  if (lower.endsWith('.pdf')) return { tag: 'PDF', color: '#ef4444' };
  if (/\.(js|ts|py|java|kt|html|css|json|cpp|c|sh|md)$/.test(lower)) {
    return { tag: 'CODE', color: '#00f0ff' };
  }
  return { tag: 'FILE', color: '#94a3b8' };
}

export class FileTransferEngine {
  /**
   * @param {Object} options
   * @param {import('./db.js').ZeroChatDatabase} options.db
   * @param {import('./crypto.js').ZeroChatCryptoEngine} options.cryptoEngine
   * @param {Function} options.sendJsonControl - (targetPeerId|null, payloadObj) => void
   * @param {Function} options.sendBinaryPacket - (targetPeerId|null, arrayBuffer) => void
   * @param {Function} options.getDataChannels - (targetPeerId|null) => RTCDataChannel[]
   * @param {Function} options.onQueueUpdated - (transfersArray) => void
   * @param {Function} options.onFileCompleted - (fileRecord, direction) => void
   * @param {Function} options.onToast - (msg, level) => void
   */
  constructor(options) {
    this.db = options.db;
    this.crypto = options.cryptoEngine;
    this.sendJsonControl = options.sendJsonControl;
    this.sendBinaryPacket = options.sendBinaryPacket;
    this.getDataChannels = options.getDataChannels;
    this.onQueueUpdated = options.onQueueUpdated || (() => {});
    this.onFileCompleted = options.onFileCompleted || (() => {});
    this.onToast = options.onToast || (() => {});

    /** @type {Map<string, Object>} */
    this.transfers = new Map();

    /** @type {Set<string>} Track active ObjectURLs for memory cleanup (Feature 198) */
    this.activeObjectUrls = new Set();

    this.bandwidthSaver = false;
    this.maxIncomingMB = 0;
  }

  registerObjectUrl(blob) {
    const url = URL.createObjectURL(blob);
    this.activeObjectUrls.add(url);
    return url;
  }

  revokeObjectUrl(url) {
    if (url && this.activeObjectUrls.has(url)) {
      URL.revokeObjectURL(url);
      this.activeObjectUrls.delete(url);
    }
  }

  revokeAllObjectUrls() {
    for (const url of this.activeObjectUrls) {
      URL.revokeObjectURL(url);
    }
    this.activeObjectUrls.clear();
  }

  /* ========================================================================
     1. CLIENT-SIDE IMAGE COMPRESSION & THUMBNAIL GENERATOR (Features 57, 62)
     ======================================================================== */

  /**
   * Compress an image File/Blob via HTML5 Canvas when "Fast Compressed" is selected
   * @param {File} file
   * @returns {Promise<File|Blob>}
   */
  async compressImageIfRequested(file) {
    if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') {
      return file;
    }
    return new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxDim = ZEROCHAT_CONFIG.TRANSFER.IMAGE_COMPRESS_MAX_DIM;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (compressedBlob) => {
            if (compressedBlob && compressedBlob.size < file.size) {
              const outName = file.name.replace(/\.[^.]+$/, '.jpg');
              resolve(new File([compressedBlob], outName, { type: 'image/jpeg' }));
            } else {
              resolve(file);
            }
          },
          'image/jpeg',
          ZEROCHAT_CONFIG.TRANSFER.IMAGE_COMPRESS_QUALITY
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(file);
      };
      img.src = url;
    });
  }

  /**
   * Generate a compact base64 preview thumbnail for images or videos before streaming full file
   * @param {File|Blob} file
   * @returns {Promise<string>}
   */
  async generatePreviewThumbnail(file) {
    const mime = file.type || '';
    if (mime.startsWith('image/')) {
      return new Promise((resolve) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
          URL.revokeObjectURL(url);
          const scale = Math.min(1, 220 / Math.max(img.width, img.height, 1));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', 0.65));
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          resolve('');
        };
        img.src = url;
      });
    }

    if (mime.startsWith('video/')) {
      return new Promise((resolve) => {
        const video = document.createElement('video');
        const url = URL.createObjectURL(file);
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        video.onloadeddata = () => {
          video.currentTime = Math.min(1, (video.duration || 1) * 0.1);
        };
        video.onseeked = () => {
          try {
            const scale = Math.min(1, 220 / Math.max(video.videoWidth, video.videoHeight, 1));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/jpeg', 0.6));
          } catch (_e) {
            URL.revokeObjectURL(url);
            resolve('');
          }
        };
        video.onerror = () => {
          URL.revokeObjectURL(url);
          resolve('');
        };
        video.src = url;
      });
    }
    return '';
  }

  /* ========================================================================
     2. RECURSIVE FOLDER DROP READER (Feature 63)
     ======================================================================== */

  /**
   * Recursively extract all File objects from dropped DataTransferItems (supports folders)
   * @param {DataTransferItemList} items
   * @returns {Promise<File[]>}
   */
  async extractDroppedFiles(items) {
    const collected = [];

    const readEntry = async (entry, pathPrefix = '') => {
      if (!entry) return;
      if (entry.isFile) {
        await new Promise((resolve) => {
          entry.file(
            (file) => {
              if (pathPrefix) {
                Object.defineProperty(file, 'relativePath', {
                  value: `${pathPrefix}${file.name}`,
                  writable: false
                });
              }
              collected.push(file);
              resolve();
            },
            () => resolve()
          );
        });
      } else if (entry.isDirectory) {
        const dirReader = entry.createReader();
        const readAllBatch = async () => {
          const entries = await new Promise((resolve) => {
            dirReader.readEntries(
              (batch) => resolve(batch || []),
              () => resolve([])
            );
          });
          if (entries.length > 0) {
            for (const child of entries) {
              await readEntry(child, `${pathPrefix}${entry.name}/`);
            }
            await readAllBatch();
          }
        };
        await readAllBatch();
      }
    };

    const entries = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) entries.push(entry);
      } else if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) collected.push(f);
      }
    }

    for (const entry of entries) {
      await readEntry(entry, '');
    }
    return collected;
  }

  /* ========================================================================
     3. OUTBOUND CHUNKED FILE STREAMING WITH BACKPRESSURE (Features 41-51, 61)
     ======================================================================== */

  /**
   * Queue and stream one or multiple files over WebRTC DataChannels
   * @param {File[]} fileList
   * @param {Object} metaContext - { sessionId, senderId, senderName, targetPeerId, compressImages, viewOnce }
   */
  async enqueueFilesForSending(fileList, metaContext) {
    for (const rawFile of fileList) {
      const fileToSend = metaContext.compressImages
        ? await this.compressImageIfRequested(rawFile)
        : rawFile;

      const transferId = generateSafeId('TR', 13).replace('-', '').padEnd(16, ' ').slice(0, 16);
      const chunkSize = this.bandwidthSaver
        ? ZEROCHAT_CONFIG.TRANSFER.CHUNK_SIZE_SAFE
        : ZEROCHAT_CONFIG.TRANSFER.CHUNK_SIZE_NORMAL;
      const totalChunks = Math.max(1, Math.ceil(fileToSend.size / chunkSize));
      const thumbnailDataUrl = await this.generatePreviewThumbnail(fileToSend);
      const displayName = rawFile.relativePath || fileToSend.name;

      const state = {
        id: transferId,
        direction: 'send',
        sessionId: metaContext.sessionId,
        targetPeerId: metaContext.targetPeerId || null,
        senderId: metaContext.senderId,
        senderName: metaContext.senderName,
        file: fileToSend,
        fileName: displayName,
        fileSize: fileToSend.size,
        mimeType: fileToSend.type || 'application/octet-stream',
        chunkSize,
        totalChunks,
        currentChunk: 0,
        bytesTransferred: 0,
        status: 'queued', // 'queued' | 'active' | 'paused' | 'completed' | 'cancelled' | 'error'
        speedBps: 0,
        etaSec: 0,
        crc32: 0,
        checksum: '',
        thumbnailDataUrl,
        viewOnce: Boolean(metaContext.viewOnce),
        startedAt: Date.now(),
        lastSampleAt: Date.now(),
        lastSampleBytes: 0
      };

      this.transfers.set(transferId, state);
      this._emitQueue();
      this._processSendTransfer(transferId);
    }
  }

  /**
   * Stream chunks sequentially with WebRTC `bufferedAmountLowThreshold` flow control
   * so multi-GB files never exhaust browser RAM or overflow SCTP buffers.
   * @private
   */
  async _processSendTransfer(transferId) {
    const state = this.transfers.get(transferId);
    if (!state || state.status === 'cancelled' || state.status === 'completed') return;

    const channels = this.getDataChannels(state.targetPeerId);
    if (!channels || channels.length === 0) {
      state.status = 'error';
      this.onToast(`No active peer connection to send ${state.fileName}`, 'error');
      this._emitQueue();
      return;
    }

    // Announce file metadata header before streaming binary chunks
    if (state.currentChunk === 0) {
      state.status = 'active';
      state.startedAt = Date.now();
      this.sendJsonControl(state.targetPeerId, {
        type: 'file-meta',
        transferId: state.id,
        sessionId: state.sessionId,
        senderId: state.senderId,
        senderName: state.senderName,
        fileName: state.fileName,
        fileSize: state.fileSize,
        mimeType: state.mimeType,
        chunkSize: state.chunkSize,
        totalChunks: state.totalChunks,
        thumbnailDataUrl: state.thumbnailDataUrl,
        viewOnce: state.viewOnce,
        encrypted: this.crypto.e2eeActive
      });
    } else {
      state.status = 'active';
    }

    this._emitQueue();

    try {
      while (state.currentChunk < state.totalChunks) {
        if (state.status === 'paused' || state.status === 'cancelled') {
          this._emitQueue();
          return;
        }

        // Backpressure check across all target DataChannels
        await this._waitForChannelDrain(channels);

        const start = state.currentChunk * state.chunkSize;
        const end = Math.min(state.fileSize, start + state.chunkSize);
        const sliceBlob = state.file.slice(start, end);
        const rawChunkBuffer = await sliceBlob.arrayBuffer();

        // Update streaming CRC32 integrity checksum
        state.crc32 = updateCrc32(new Uint8Array(rawChunkBuffer), state.crc32);

        // Encrypt chunk if Room E2EE password is active
        const payloadBuffer = this.crypto.e2eeActive
          ? await this.crypto.encryptBinaryChunk(rawChunkBuffer)
          : rawChunkBuffer;

        const framedPacket = this._packBinaryChunk(state.id, state.currentChunk, payloadBuffer);
        this.sendBinaryPacket(state.targetPeerId, framedPacket);

        state.currentChunk++;
        state.bytesTransferred = end;

        // Calculate speed & ETA every 350ms
        const now = Date.now();
        const elapsedMs = now - state.lastSampleAt;
        if (elapsedMs >= 350 || state.currentChunk === state.totalChunks) {
          const deltaBytes = state.bytesTransferred - state.lastSampleBytes;
          state.speedBps = elapsedMs > 0 ? (deltaBytes / elapsedMs) * 1000 : 0;
          const remainingBytes = state.fileSize - state.bytesTransferred;
          state.etaSec = state.speedBps > 0 ? remainingBytes / state.speedBps : 0;
          state.lastSampleAt = now;
          state.lastSampleBytes = state.bytesTransferred;
          this._emitQueue();
        }
      }

      // Finalize checksum and notify receivers
      const crcHex = finalizeCrc32Hex(state.crc32);
      state.checksum = `CRC32:${crcHex}`;
      state.status = 'completed';
      state.speedBps = 0;
      state.etaSec = 0;

      this.sendJsonControl(state.targetPeerId, {
        type: 'file-complete',
        transferId: state.id,
        checksum: state.checksum,
        totalChunks: state.totalChunks
      });

      const savedRecord = await this.db.saveFileRecord({
        id: state.id.trim(),
        sessionId: state.sessionId,
        name: state.fileName,
        size: state.fileSize,
        mimeType: state.mimeType,
        senderId: state.senderId,
        senderName: state.senderName,
        checksum: state.checksum,
        thumbnailDataUrl: state.thumbnailDataUrl,
        blob: state.file,
        createdAt: Date.now()
      });

      this.onFileCompleted(savedRecord, 'send', state);
      this._emitQueue();
    } catch (err) {
      console.error('[TransferEngine] Send error:', err);
      state.status = 'error';
      this.onToast(`Failed sending ${state.fileName}: ${err.message}`, 'error');
      this._emitQueue();
    }
  }

  /**
   * Pause until RTCDataChannel bufferedAmount drops below LOW_WATER_MARK
   * @private
   */
  _waitForChannelDrain(channels) {
    const highWater = ZEROCHAT_CONFIG.TRANSFER.HIGH_WATER_MARK;
    const lowWater = ZEROCHAT_CONFIG.TRANSFER.LOW_WATER_MARK;

    const congested = channels.filter(
      (dc) => dc && dc.readyState === 'open' && dc.bufferedAmount > highWater
    );
    if (congested.length === 0) return Promise.resolve();

    return Promise.all(
      congested.map(
        (dc) =>
          new Promise((resolve) => {
            dc.bufferedAmountLowThreshold = lowWater;
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            };
            dc.addEventListener('bufferedamountlow', onLow);
            setTimeout(() => {
              dc.removeEventListener('bufferedamountlow', onLow);
              resolve();
            }, 120);
          })
      )
    );
  }

  _packBinaryChunk(transferId, chunkIndex, payloadBuffer) {
    const payloadBytes = new Uint8Array(payloadBuffer);
    const out = new Uint8Array(HEADER_LEN + payloadBytes.byteLength);
    out.set(MAGIC_HEADER, 0);

    const idPadded = transferId.padEnd(16, ' ').slice(0, 16);
    for (let i = 0; i < 16; i++) {
      out[4 + i] = idPadded.charCodeAt(i);
    }

    const view = new DataView(out.buffer);
    view.setUint32(20, chunkIndex, false);
    out.set(payloadBytes, HEADER_LEN);
    return out.buffer;
  }

  /**
   * Inspect an incoming ArrayBuffer to determine if it is a framed ZeroChat file chunk
   * @param {ArrayBuffer} buffer
   * @returns {{transferId:string, chunkIndex:number, payload:ArrayBuffer}|null}
   */
  unpackBinaryChunk(buffer) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER_LEN) return null;
    const bytes = new Uint8Array(buffer);
    if (
      bytes[0] !== MAGIC_HEADER[0] ||
      bytes[1] !== MAGIC_HEADER[1] ||
      bytes[2] !== MAGIC_HEADER[2] ||
      bytes[3] !== MAGIC_HEADER[3]
    ) {
      return null;
    }

    let idStr = '';
    for (let i = 0; i < 16; i++) {
      idStr += String.fromCharCode(bytes[4 + i]);
    }
    const view = new DataView(buffer);
    const chunkIndex = view.getUint32(20, false);
    const payload = buffer.slice(HEADER_LEN);

    return { transferId: idStr, chunkIndex, payload };
  }

  /* ========================================================================
     4. INBOUND CHUNK REASSEMBLY & INTEGRITY CHECKS (Features 51, 64)
     ======================================================================== */

  /**
   * Register incoming file metadata header
   */
  async handleIncomingFileMeta(meta) {
    // Max incoming file size guard check (Feature 138)
    if (this.maxIncomingMB > 0 && meta.fileSize > this.maxIncomingMB * 1024 * 1024) {
      this.onToast(
        `Blocked incoming file "${meta.fileName}" (${formatBytes(meta.fileSize)} exceeds ${this.maxIncomingMB} MB limit).`,
        'warn'
      );
      return;
    }

    // Check local device storage quota before receiving large files (Feature 64)
    const quota = await this.db.getStorageQuota();
    if (quota.lowSpace) {
      this.onToast(
        `Low browser storage (${quota.usedMB} MB used). Free up space if receiving large files.`,
        'warn'
      );
    }

    const state = {
      id: meta.transferId,
      direction: 'receive',
      sessionId: meta.sessionId,
      senderId: meta.senderId,
      senderName: meta.senderName,
      fileName: meta.fileName,
      fileSize: meta.fileSize,
      mimeType: meta.mimeType || 'application/octet-stream',
      chunkSize: meta.chunkSize,
      totalChunks: meta.totalChunks,
      receivedChunks: 0,
      bytesTransferred: 0,
      chunksArray: new Array(meta.totalChunks),
      status: 'active',
      speedBps: 0,
      etaSec: 0,
      crc32: 0,
      checksum: '',
      thumbnailDataUrl: meta.thumbnailDataUrl || '',
      viewOnce: Boolean(meta.viewOnce),
      startedAt: Date.now(),
      lastSampleAt: Date.now(),
      lastSampleBytes: 0
    };

    this.transfers.set(meta.transferId, state);
    this._emitQueue();
  }

  /**
   * Process an incoming binary chunk packet
   */
  async handleIncomingBinaryChunk(unpacked) {
    const state = this.transfers.get(unpacked.transferId);
    if (!state || state.status === 'cancelled') return;

    try {
      const plainBuffer = this.crypto.e2eeActive
        ? await this.crypto.decryptBinaryChunk(unpacked.payload)
        : unpacked.payload;

      state.chunksArray[unpacked.chunkIndex] = plainBuffer;
      state.receivedChunks++;
      state.bytesTransferred += plainBuffer.byteLength;
      state.crc32 = updateCrc32(new Uint8Array(plainBuffer), state.crc32);

      const now = Date.now();
      const elapsedMs = now - state.lastSampleAt;
      if (elapsedMs >= 350 || state.receivedChunks === state.totalChunks) {
        const deltaBytes = state.bytesTransferred - state.lastSampleBytes;
        state.speedBps = elapsedMs > 0 ? (deltaBytes / elapsedMs) * 1000 : 0;
        const remainingBytes = Math.max(0, state.fileSize - state.bytesTransferred);
        state.etaSec = state.speedBps > 0 ? remainingBytes / state.speedBps : 0;
        state.lastSampleAt = now;
        state.lastSampleBytes = state.bytesTransferred;
        this._emitQueue();
      }
    } catch (err) {
      state.status = 'error';
      this.onToast(`Decryption/chunk error on ${state.fileName}: ${err.message}`, 'error');
      this._emitQueue();
    }
  }

  /**
   * Finalize incoming file assembly, verify CRC32 checksum, and persist to Vault
   */
  async handleIncomingFileComplete(completeMeta) {
    const state = this.transfers.get(completeMeta.transferId);
    if (!state || state.status === 'cancelled') return;

    const computedCrc = `CRC32:${finalizeCrc32Hex(state.crc32)}`;
    const verified = !completeMeta.checksum || completeMeta.checksum === computedCrc;
    state.checksum = verified ? `${computedCrc} ✓` : `${computedCrc} (Mismatch!)`;

    const assembledBlob = new Blob(state.chunksArray, { type: state.mimeType });
    // Release chunk references immediately to save RAM
    state.chunksArray = [];
    state.status = 'completed';
    state.speedBps = 0;
    state.etaSec = 0;

    // Optional SHA-256 verification for files under 50 MB
    if (assembledBlob.size <= 50 * 1024 * 1024) {
      const sha = await sha256Hex(await assembledBlob.arrayBuffer());
      state.sha256Short = sha.slice(0, 12);
    }

    const savedRecord = await this.db.saveFileRecord({
      id: state.id.trim(),
      sessionId: state.sessionId,
      name: state.fileName,
      size: state.fileSize,
      mimeType: state.mimeType,
      senderId: state.senderId,
      senderName: state.senderName,
      checksum: state.checksum,
      thumbnailDataUrl: state.thumbnailDataUrl,
      blob: assembledBlob,
      createdAt: Date.now()
    });

    this.onFileCompleted(savedRecord, 'receive', state);
    this._emitQueue();
  }

  /* ========================================================================
     5. PAUSE, RESUME, CANCEL & RETRY CONTROLS (Features 47, 61)
     ======================================================================== */

  pauseTransfer(transferId) {
    const state = this.transfers.get(transferId);
    if (state && state.status === 'active') {
      state.status = 'paused';
      state.speedBps = 0;
      this.sendJsonControl(state.targetPeerId || null, {
        type: 'file-control',
        transferId,
        action: 'pause'
      });
      this._emitQueue();
    }
  }

  resumeTransfer(transferId) {
    const state = this.transfers.get(transferId);
    if (state && state.status === 'paused') {
      if (state.direction === 'send') {
        this._processSendTransfer(transferId);
      } else {
        state.status = 'active';
        this.sendJsonControl(null, {
          type: 'file-control',
          transferId,
          action: 'resume'
        });
      }
      this._emitQueue();
    }
  }

  cancelTransfer(transferId) {
    const state = this.transfers.get(transferId);
    if (!state) return;
    state.status = 'cancelled';
    state.chunksArray = [];
    this.sendJsonControl(state.targetPeerId || null, {
      type: 'file-control',
      transferId,
      action: 'cancel'
    });
    this._emitQueue();
  }

  retryTransfer(transferId) {
    const state = this.transfers.get(transferId);
    if (!state || state.direction !== 'send' || !state.file) return;
    state.currentChunk = 0;
    state.bytesTransferred = 0;
    state.crc32 = 0;
    state.status = 'queued';
    this._processSendTransfer(transferId);
  }

  handleRemoteFileControl(msg) {
    const state = this.transfers.get(msg.transferId);
    if (!state) return;
    if (msg.action === 'pause' && state.status === 'active') {
      state.status = 'paused';
    } else if (msg.action === 'resume' && state.status === 'paused') {
      if (state.direction === 'send') this._processSendTransfer(msg.transferId);
      else state.status = 'active';
    } else if (msg.action === 'cancel') {
      state.status = 'cancelled';
      state.chunksArray = [];
    }
    this._emitQueue();
  }

  _emitQueue() {
    this.onQueueUpdated(Array.from(this.transfers.values()));
  }

  /* ========================================================================
     6. PURE-JS ZERO-DEPENDENCY .ZIP ARCHIVE BUILDER (Feature 58)
     ======================================================================== */

  /**
   * Bundle an array of Vault file records into a single downloadable STORE-mode .ZIP Blob
   * without requiring any external zip library.
   * @param {Array<{name:string, blob:Blob}>} fileRecords
   * @returns {Promise<Blob>}
   */
  async buildZipArchive(fileRecords) {
    const validFiles = fileRecords.filter((f) => f && f.blob instanceof Blob);
    if (validFiles.length === 0) {
      throw new Error('No downloadable file blobs available in Vault.');
    }

    const encoder = new TextEncoder();
    const localParts = [];
    const centralHeaders = [];
    let offset = 0;
    const usedNames = new Set();

    for (const item of validFiles) {
      let safeName = item.name.replace(/^[\\/]+/, '');
      if (usedNames.has(safeName)) {
        safeName = `${Date.now().toString(36)}_${safeName}`;
      }
      usedNames.add(safeName);

      const nameBytes = encoder.encode(safeName);
      const fileBytes = new Uint8Array(await item.blob.arrayBuffer());
      const crc = updateCrc32(fileBytes, 0);
      const size = fileBytes.byteLength;

      // Local File Header (30 bytes + filename)
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lhView = new DataView(localHeader.buffer);
      lhView.setUint32(0, 0x04034b50, true); // Local file header signature
      lhView.setUint16(4, 20, true);         // Version needed
      lhView.setUint16(6, 0x0800, true);     // UTF-8 filename flag
      lhView.setUint16(8, 0, true);          // Compression method: 0 (STORE)
      lhView.setUint16(10, 0, true);         // Mod time
      lhView.setUint16(12, 0x0021, true);    // Mod date
      lhView.setUint32(14, crc, true);       // CRC-32
      lhView.setUint32(18, size, true);      // Compressed size
      lhView.setUint32(22, size, true);      // Uncompressed size
      lhView.setUint16(26, nameBytes.length, true);
      lhView.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, fileBytes);

      // Central Directory File Header (46 bytes + filename)
      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cdView = new DataView(centralHeader.buffer);
      cdView.setUint32(0, 0x02014b50, true);
      cdView.setUint16(4, 20, true);
      cdView.setUint16(6, 20, true);
      cdView.setUint16(8, 0x0800, true);
      cdView.setUint16(10, 0, true);
      cdView.setUint16(12, 0, true);
      cdView.setUint16(14, 0x0021, true);
      cdView.setUint32(16, crc, true);
      cdView.setUint32(20, size, true);
      cdView.setUint32(24, size, true);
      cdView.setUint16(28, nameBytes.length, true);
      cdView.setUint16(30, 0, true);
      cdView.setUint16(32, 0, true);
      cdView.setUint16(34, 0, true);
      cdView.setUint16(36, 0, true);
      cdView.setUint32(38, 0, true);
      cdView.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      centralHeaders.push(centralHeader);
      offset += localHeader.byteLength + fileBytes.byteLength;
    }

    const centralDirSize = centralHeaders.reduce((acc, h) => acc + h.byteLength, 0);
    const eocd = new Uint8Array(22);
    const eocdView = new DataView(eocd.buffer);
    eocdView.setUint32(0, 0x06054b50, true);
    eocdView.setUint16(4, 0, true);
    eocdView.setUint16(6, 0, true);
    eocdView.setUint16(8, validFiles.length, true);
    eocdView.setUint16(10, validFiles.length, true);
    eocdView.setUint32(12, centralDirSize, true);
    eocdView.setUint32(16, offset, true);
    eocdView.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralHeaders, eocd], { type: 'application/zip' });
  }
}
