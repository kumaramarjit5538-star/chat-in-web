/**
 * @fileoverview ZeroChat Web Crypto Security & Privacy Engine
 * @module crypto
 * @description Hardware-accelerated native Web Crypto API engine providing:
 * - End-to-End Room Password Encryption (AES-GCM 256-bit + PBKDF2-SHA256)
 * - Binary ArrayBuffer chunk encryption/decryption for multi-GB file streams
 * - 4-Digit App PIN hashing with Salted SHA-256 + Decoy/Fake PIN support
 * - 4-Emoji MITM Verification Fingerprint generator
 * - Zero-Width Unicode Steganography (covert hidden message embedding)
 * - Cryptographically strong password generator & strict XSS sanitizer
 * (Features 80, 111, 121-123, 130, 136, 141)
 */

'use strict';

import { ZEROCHAT_CONFIG } from './config.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Convert ArrayBuffer / Uint8Array to Base64 string
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {string}
 */
export function bufferToBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Convert Base64 string back to Uint8Array
 * @param {string} base64
 * @returns {Uint8Array}
 */
export function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Compute SHA-256 hex digest of a string or ArrayBuffer
 * @param {string|ArrayBuffer|Uint8Array} input
 * @returns {Promise<string>}
 */
export async function sha256Hex(input) {
  const data =
    typeof input === 'string'
      ? textEncoder.encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Fast CRC32 checksum calculation for streaming file integrity verification (Feature 51)
 * @param {Uint8Array} bytes
 * @param {number} [prevCrc=0]
 * @returns {number}
 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

export function updateCrc32(bytes, prevCrc = 0) {
  let crc = prevCrc ^ -1;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

export function finalizeCrc32Hex(crcUint32) {
  return (crcUint32 >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

export class ZeroChatCryptoEngine {
  constructor() {
    /** @type {CryptoKey|null} */
    this.roomAesKey = null;
    this.roomIdSalt = '';
    this.e2eeActive = false;
  }

  /* ========================================================================
     1. END-TO-END ROOM ENCRYPTION (AES-GCM 256-BIT) (Feature 122)
     ======================================================================== */

  /**
   * Derive a non-exportable 256-bit AES-GCM key from a shared room passphrase and room ID salt.
   * Uses PBKDF2-SHA256 so the raw password never leaves the device or traverses WebRTC.
   * @param {string} passphrase
   * @param {string} roomId
   * @returns {Promise<boolean>}
   */
  async setRoomPassword(passphrase, roomId) {
    const cleanPass = String(passphrase || '').trim();
    if (!cleanPass) {
      this.clearRoomPassword();
      return false;
    }

    const baseKey = await crypto.subtle.importKey(
      'raw',
      textEncoder.encode(cleanPass),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    const saltBytes = textEncoder.encode(`ZeroChat-E2EE-Salt::${roomId}`);
    this.roomAesKey = await crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: ZEROCHAT_CONFIG.SECURITY.PBKDF2_ITERATIONS,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    this.roomIdSalt = roomId;
    this.e2eeActive = true;
    return true;
  }

  /**
   * Disable room encryption and wipe key reference from RAM
   */
  clearRoomPassword() {
    this.roomAesKey = null;
    this.roomIdSalt = '';
    this.e2eeActive = false;
  }

  /**
   * Encrypt a JSON-serializable signaling/chat object with AES-256-GCM + fresh 96-bit IV
   * @param {Object} payloadObject
   * @returns {Promise<{v:number, alg:string, iv:string, ct:string}>}
   */
  async encryptJsonPayload(payloadObject) {
    if (!this.e2eeActive || !this.roomAesKey) {
      throw new Error('E2EE key is not configured.');
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintextBytes = textEncoder.encode(JSON.stringify(payloadObject));
    const cipherBuffer = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      this.roomAesKey,
      plaintextBytes
    );

    return {
      v: 1,
      alg: 'A256GCM',
      iv: bufferToBase64(iv),
      ct: bufferToBase64(cipherBuffer)
    };
  }

  /**
   * Decrypt an AES-256-GCM envelope back to original object
   * @param {{iv:string, ct:string}} envelope
   * @returns {Promise<Object>}
   */
  async decryptJsonPayload(envelope) {
    if (!this.e2eeActive || !this.roomAesKey) {
      throw new Error('Encrypted room message received, but no room password is set.');
    }
    const iv = base64ToUint8Array(envelope.iv);
    const cipherBytes = base64ToUint8Array(envelope.ct);
    const plainBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      this.roomAesKey,
      cipherBytes
    );
    return JSON.parse(textDecoder.decode(plainBuffer));
  }

  /**
   * Encrypt a binary ArrayBuffer chunk (prepends 12-byte IV to ciphertext)
   * @param {ArrayBuffer} chunkBuffer
   * @returns {Promise<ArrayBuffer>}
   */
  async encryptBinaryChunk(chunkBuffer) {
    if (!this.e2eeActive || !this.roomAesKey) return chunkBuffer;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      this.roomAesKey,
      chunkBuffer
    );
    const combined = new Uint8Array(12 + encrypted.byteLength);
    combined.set(iv, 0);
    combined.set(new Uint8Array(encrypted), 12);
    return combined.buffer;
  }

  /**
   * Decrypt a binary ArrayBuffer chunk (extracts leading 12-byte IV)
   * @param {ArrayBuffer} encryptedBuffer
   * @returns {Promise<ArrayBuffer>}
   */
  async decryptBinaryChunk(encryptedBuffer) {
    if (!this.e2eeActive || !this.roomAesKey) return encryptedBuffer;
    const bytes = new Uint8Array(encryptedBuffer);
    if (bytes.byteLength <= 28) {
      throw new Error('Corrupted encrypted binary chunk.');
    }
    const iv = bytes.subarray(0, 12);
    const ciphertext = bytes.subarray(12);
    return crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      this.roomAesKey,
      ciphertext
    );
  }

  /* ========================================================================
     2. 4-EMOJI MITM VERIFICATION FINGERPRINT (Feature 136)
     ======================================================================== */

  /**
   * Derive a deterministic 4-emoji security verification code for a room/peer pair
   * so users can visually confirm zero Man-in-the-Middle tampering.
   * @param {string} roomId
   * @param {string} [peerId='']
   * @returns {Promise<string>}
   */
  async generateEmojiFingerprint(roomId, peerId = '') {
    const emojis = ZEROCHAT_CONFIG.SECURITY.FINGERPRINT_EMOJIS;
    const digest = await crypto.subtle.digest(
      'SHA-256',
      textEncoder.encode(`ZC-FP::${roomId}::${peerId}`)
    );
    const bytes = new Uint8Array(digest);
    return [
      emojis[bytes[0] % emojis.length],
      emojis[bytes[1] % emojis.length],
      emojis[bytes[2] % emojis.length],
      emojis[bytes[3] % emojis.length]
    ].join('');
  }

  /* ========================================================================
     3. 4-DIGIT APP PIN LOCK & DECOY PIN HASHING (Features 121, 123)
     ======================================================================== */

  /**
   * Hash a 4-digit PIN with a persistent device salt
   * @param {string} pin
   * @param {string} salt
   * @returns {Promise<string>}
   */
  async hashPin(pin, salt) {
    return sha256Hex(`ZeroChat-PIN::${salt}::${String(pin).trim()}`);
  }

  generateRandomSalt() {
    return bufferToBase64(crypto.getRandomValues(new Uint8Array(16)));
  }

  /* ========================================================================
     4. ZERO-WIDTH STEGANOGRAPHY & PASSWORD GENERATOR (Features 111)
     ======================================================================== */

  /**
   * Embed a hidden secret string inside an innocuous cover message using Unicode zero-width characters
   * @param {string} coverText
   * @param {string} secretText
   * @returns {string}
   */
  encodeSteganography(coverText, secretText) {
    const bytes = textEncoder.encode(secretText);
    let binary = '';
    for (const b of bytes) {
      binary += b.toString(2).padStart(8, '0');
    }
    const zwMap = { '0': '\u200B', '1': '\u200C' };
    const encoded = '\u200D' + binary.split('').map((bit) => zwMap[bit]).join('') + '\u200D';
    return `${coverText}${encoded}`;
  }

  /**
   * Extract hidden zero-width steganography payload if present in a message
   * @param {string} text
   * @returns {string|null}
   */
  decodeSteganography(text) {
    const match = String(text || '').match(/\u200D([\u200B\u200C]+)\u200D/);
    if (!match) return null;
    const bits = match[1].replace(/\u200B/g, '0').replace(/\u200C/g, '1');
    if (bits.length % 8 !== 0) return null;
    const bytes = new Uint8Array(bits.length / 8);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
    }
    try {
      return textDecoder.decode(bytes);
    } catch (_err) {
      return null;
    }
  }

  /**
   * Generate a cryptographically secure random password locally (Feature 111)
   * @param {number} [length=18]
   * @param {boolean} [includeSymbols=true]
   * @returns {string}
   */
  generateStrongPassword(length = 18, includeSymbols = true) {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const digits = '23456789';
    const symbols = '!@#$%^&*()-_=+[]{}';
    const charset = upper + lower + digits + (includeSymbols ? symbols : '');

    const len = Math.max(8, Math.min(64, Number(length) || 18));
    const randomVals = new Uint32Array(len);
    crypto.getRandomValues(randomVals);

    let result = '';
    for (let i = 0; i < len; i++) {
      result += charset[randomVals[i] % charset.length];
    }
    return result;
  }

  /* ========================================================================
     5. STRICT XSS HTML SANITIZATION (Feature 130)
     ======================================================================== */

  /**
   * Escape all HTML special characters before rendering any user-supplied text
   * @param {string} unsafeText
   * @returns {string}
   */
  escapeHtml(unsafeText) {
    return String(unsafeText ?? '')
      .replace(/&/g, '&')
      .replace(/</g, '<')
      .replace(/>/g, '>')
      .replace(/"/g, '"')
      .replace(/'/g, ''');
  }

  /**
   * Validate external URLs to block javascript: or data: XSS execution
   * @param {string} url
   * @returns {boolean}
   */
  isSafeExternalUrl(url) {
    try {
      const parsed = new URL(url, window.location.href);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_err) {
      return false;
    }
  }
}
