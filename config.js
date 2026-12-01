/**
 * @fileoverview ZeroChat - Zero-Backend P2P Collaboration & Unlimited File Transfer Suite
 * @module config
 * @description Central configuration, ICE/STUN multi-provider pool, chunking thresholds,
 * IndexedDB retention rules, theme presets, localization strings (EN/HI), and feature flags.
 * Designed specifically for zero-backend static hosting on GitHub Pages (HTTPS).
 */

'use strict';

export const ZEROCHAT_CONFIG = Object.freeze({
  APP_NAME: 'ZeroChat',
  APP_TAGLINE: 'Zero-Backend P2P Suite • Direct WebRTC',
  APP_VERSION: '4.2.0',
  STORAGE_PREFIX: 'zerochat_v4_',
  DB_NAME: 'ZeroChatDB',
  DB_VERSION: 3,

  /**
   * Multi-Provider STUN Server Pool (Feature 8)
   * Redundant global STUN endpoints ensure WebRTC ICE gathering completes rapidly
   * on mobile data, symmetric NATs, and local Wi-Fi/Hotspot without hanging.
   */
  ICE_SERVERS: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.nextcloud.com:443' }
  ],

  /**
   * PeerJS Signaling Configuration (Features 1, 9, 18)
   * Uses the official PeerJS cloud signaling broker solely for initial SDP/ICE handshake.
   * Once connected, 100% of messages, files, audio, and screen streams flow peer-to-peer.
   */
  PEER_CONFIG: {
    host: '0.peerjs.com',
    port: 443,
    path: '/',
    secure: true,
    pingInterval: 5000,
    debug: 0,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:global.stun.twilio.com:3478' },
        { urls: 'stun:stun.cloudflare.com:3478' }
      ],
      iceCandidatePoolSize: 10,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require'
    }
  },

  /**
   * Network & Room Limits (Features 9, 11, 13, 19, 128)
   */
  NETWORK: {
    DEFAULT_MAX_PEERS: 15,
    MIN_PEERS: 2,
    MAX_PEERS_LIMIT: 25,
    PING_INTERVAL_MS: 3000,
    RECONNECT_BASE_DELAY_MS: 1000,
    RECONNECT_MAX_DELAY_MS: 30000,
    RECONNECT_MAX_ATTEMPTS: 8,
    TYPING_TIMEOUT_MS: 2500,
    DEFAULT_SLOW_MODE_SEC: 5,
    DEFAULT_AUTO_CLOSE_MIN: 0 // 0 = disabled
  },

  /**
   * Unlimited Chunked File Transfer Engine Parameters (Features 41-65, 137-138)
   */
  TRANSFER: {
    CHUNK_SIZE_NORMAL: 65536,       // 64 KB optimal for Chrome/Edge/Android WebRTC DataChannels
    CHUNK_SIZE_SAFE: 32768,         // 32 KB fallback for Safari/Firefox/Bandwidth Saver
    HIGH_WATER_MARK: 1048576,       // 1 MB buffer pause threshold
    LOW_WATER_MARK: 262144,         // 256 KB buffer resume threshold (bufferedAmountLowThreshold)
    MAX_PARALLEL_FILES: 3,
    AUTO_DOWNLOAD_DEFAULT_MB: 25,   // Auto-save files <= 25 MB if enabled
    MAX_FILE_SIZE_GUARD_MB: 0,      // 0 = Unlimited (10GB+ supported)
    IMAGE_COMPRESS_MAX_DIM: 1920,
    IMAGE_COMPRESS_QUALITY: 0.82,
    DANGEROUS_EXTENSIONS: [
      '.exe', '.bat', '.cmd', '.scr', '.vbs', '.js', '.msi', '.com', '.pif', '.ps1', '.sh'
    ]
  },

  /**
   * Storage Retention & Auto-Delete Garbage Collector (Features 26-40)
   */
  STORAGE: {
    DEFAULT_RETENTION_DAYS: 5,      // Auto-purge sessions older than 5 days by default
    RETENTION_OPTIONS: [1, 3, 5, 6, 7, 0], // 0 = Never auto-delete
    LOW_STORAGE_WARN_MB: 250,
    CLIPBOARD_AUTO_CLEAR_SEC: 30,
    ORPHAN_CHUNK_MAX_AGE_MS: 3600000 // 1 hour
  },

  /**
   * Security & Privacy Settings (Features 121-145)
   */
  SECURITY: {
    PIN_LENGTH: 4,
    DEFAULT_AUTO_LOCK_MIN: 5,       // 0 = disabled
    PBKDF2_ITERATIONS: 120000,
    VIEW_ONCE_SECONDS: 5,
    EDIT_WINDOW_MS: 120000,         // 2 minutes message edit window
    DISAPPEARING_OPTIONS: [
      { label: 'Off', seconds: 0 },
      { label: '10 Seconds', seconds: 10 },
      { label: '1 Minute', seconds: 60 },
      { label: '1 Hour', seconds: 3600 }
    ],
    FINGERPRINT_EMOJIS: [
      '🦊', '🚀', '🛡️', '⚡', '💎', '🌊', '🔥', '🍀',
      '🪐', '🎯', '🦁', '🐬', '🔮', '🏔️', '🌈', '🔑',
      '🦅', '🧬', '🛰️', '🧭', '⚓', '🦉', '🌵', '🎲'
    ]
  },

  /**
   * 10 Built-in Color & Bubble Themes (Features 146-147)
   */
  THEMES: [
    { id: 'amoled-cyber', name: 'AMOLED Cyber (Pitch Black)', dark: true, accent: '#00f0ff' },
    { id: 'midnight-blue', name: 'Midnight Blue', dark: true, accent: '#3b82f6' },
    { id: 'emerald-matrix', name: 'Emerald Matrix', dark: true, accent: '#10b981' },
    { id: 'crimson-dark', name: 'Crimson Dark', dark: true, accent: '#f43f5e' },
    { id: 'daylight-clean', name: 'Daylight Clean Light', dark: false, accent: '#2563eb' },
    { id: 'sunset-glass', name: 'Sunset Glass', dark: true, accent: '#f59e0b' },
    { id: 'nord-frost', name: 'Nord Frost', dark: true, accent: '#88c0d0' },
    { id: 'dracula', name: 'Dracula Violet', dark: true, accent: '#bd93f9' },
    { id: 'minimal-mono', name: 'Minimal Monochrome', dark: true, accent: '#ffffff' },
    { id: 'high-contrast', name: 'High-Contrast Accessibility', dark: true, accent: '#ffff00' }
  ],

  /**
   * Default User Preferences (Features 146-193)
   */
  DEFAULT_PREFS: {
    theme: 'amoled-cyber',
    accentColor: '#00f0ff',
    bubbleStyle: 'modern',          // 'modern' | 'terminal' | 'irc' | 'classic'
    fontFamily: 'sans',             // 'sans' | 'mono' | 'serif'
    fontSize: 'md',                 // 'sm' | 'md' | 'lg' | 'xl'
    density: 'cozy',                // 'cozy' | 'compact'
    language: 'en',                 // 'en' | 'hi'
    soundEnabled: true,
    notificationsEnabled: true,
    hapticsEnabled: true,
    reducedMotion: false,
    performanceSaver: false,
    bandwidthSaver: false,
    showTimestamps: true,
    use24HourClock: false,
    showAvatars: true,
    sendOnEnter: true,
    autoDownloadEnabled: false,
    autoDownloadMaxMB: 25,
    imageCompressDefault: false,
    blockDangerousPreviews: true,
    maxIncomingFileMB: 0,
    blurPreviewMode: false,
    lockOnTabHide: false,
    antiScreenshotDeterrent: false,
    autoClearClipboard: false,
    incognitoMode: false,
    retentionDays: 5,
    quickReactions: ['👍', '❤️', '😂', '🔥', '😮', '👏'],
    wallpaperDataUrl: '',
    wallpaperOpacity: 0.18,
    customCss: '',
    cannedResponses: [
      { cmd: '/brb', label: 'Be right back', text: '⏳ Be right back in a couple of minutes!' },
      { cmd: '/done', label: 'Task completed', text: '✅ Done! Please verify on your end.' },
      { cmd: '/wifi', label: 'Switch to Hotspot', text: '📶 Turn on mobile hotspot & connect both devices for 50MB/s+ LAN transfer!' }
    ],
    statusPresets: [
      { icon: '🟢', label: 'Available' },
      { icon: '💻', label: 'Coding' },
      { icon: '📁', label: 'Transferring' },
      { icon: '🔕', label: 'Busy' }
    ]
  },

  /**
   * Bilingual Localization Dictionary: English & Hindi/Hinglish (Feature 167)
   */
  I18N: {
    en: {
      appName: 'ZeroChat',
      newChat: 'New Chat',
      searchPlaceholder: 'Search messages, files, rooms...',
      typeMessage: 'Type a message, /command, or paste files...',
      scanQrToJoin: 'Scan QR Code to Join Instantly',
      waitingForGuests: 'Waiting for first guest to scan & connect...',
      copyLink: 'Copy Room Link',
      shareRoom: 'Share',
      scanCamera: 'Scan QR Camera',
      directLan: 'Direct LAN Wi-Fi',
      internetP2p: 'Internet P2P',
      roomLocked: 'Room Locked',
      roomUnlocked: 'Room Open',
      clipboardSync: 'Universal Clipboard Sync',
      vaultTitle: 'Media & Files Vault',
      settingsTitle: 'Preferences & Security',
      nukeData: 'Burn / Nuke All Data',
      incognitoActive: 'Incognito RAM-Only Mode Active',
      dropFilesHere: 'Drop Any Files or Folders Here (Unlimited Size)',
      e2eeActive: 'AES-256-GCM Encrypted',
      leaveWipe: 'Leave & Wipe'
    },
    hi: {
      appName: 'ZeroChat (ज़िरोचैट)',
      newChat: 'नई चैट शुरू करें',
      searchPlaceholder: 'मैसेज, फ़ाइल या रूम खोजें...',
      typeMessage: 'मैसेज लिखें, /command या फ़ाइल पेस्ट करें...',
      scanQrToJoin: 'तुरंत जुड़ने के लिए QR कोड स्कैन करें',
      waitingForGuests: 'पहले गेस्ट के स्कैन करके जुड़ने का इंतज़ार है...',
      copyLink: 'रूम लिंक कॉपी करें',
      shareRoom: 'शेयर करें',
      scanCamera: 'कैमरा से QR स्कैन करें',
      directLan: 'डायरेक्ट LAN Wi-Fi (तेज़)',
      internetP2p: 'इंटरनेट P2P',
      roomLocked: 'रूम लॉक है',
      roomUnlocked: 'रूम खुला है',
      clipboardSync: 'यूनिवर्सल क्लिपबोर्ड सिंक',
      vaultTitle: 'मीडिया और फ़ाइल वॉल्ट',
      settingsTitle: 'सेटिंग्स और सुरक्षा',
      nukeData: 'सारा डेटा तुरंत मिटाएं (Nuke)',
      incognitoActive: 'इनकॉग्निटो मोड चालू (कोई डेटा सेव नहीं होगा)',
      dropFilesHere: 'कोई भी फ़ाइल या फ़ोल्डर यहाँ छोड़ें (असीमित साइज़)',
      e2eeActive: 'AES-256 एन्क्रिप्शन चालू',
      leaveWipe: 'बाहर निकलें और डेटा मिटाएं'
    }
  }
});

/**
 * Helper to generate a collision-resistant Room ID or Peer ID
 * @param {string} prefix - Optional prefix (e.g. 'ZC' or 'User')
 * @param {number} length - Random alphanumeric suffix length
 * @returns {string}
 */
export function generateSafeId(prefix = 'ZC', length = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Ambiguity-free charset (no 0/O/1/I)
  const array = new Uint32Array(length);
  crypto.getRandomValues(array);
  let suffix = '';
  for (let i = 0; i < length; i++) {
    suffix += chars[array[i] % chars.length];
  }
  return `${prefix}-${suffix}`;
}
