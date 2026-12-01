// All tunable settings live here.
window.CONFIG = {
  APP_NAME: 'LocalDrop Chat',
  PEER_PREFIX: 'ldchat-',            // namespace for room IDs on the public PeerJS broker
  CHUNK_SIZE: 64 * 1024,             // 64 KB per DataChannel message
  BUFFER_HIGH: 1024 * 1024,          // pause sending above 1 MB queued
  BUFFER_LOW: 256 * 1024,            // resume when queue drops below 256 KB
  RETENTION_DAYS: 5,                 // default auto-delete age (0 = manual wipe only)
  RETENTION_OPTIONS: [1, 5, 6, 0],   // choices shown in Settings (0 = manual)
  MAX_PEERS: 15,                     // max users in a room, including the host
  INLINE_STORE_LIMIT: 256 * 1024 * 1024, // files larger than this are not cached in IndexedDB
  PEER_OPTIONS: {
    debug: 1,
    config: {
      iceCandidatePoolSize: 4,
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:global.stun.twilio.com:3478' }
      ]
    }
  }
};
