/**
 * @fileoverview ZeroChat Main Application Controller & Star-Topology WebRTC Relay
 * @module app
 * @description Orchestrates PeerJS star-topology networking (Host relays to 15+ guests),
 * auto-hiding startup QR lobby, HTML5 Camera QR Scanner (BarcodeDetector + canvas fallback),
 * Web Audio procedural sound synthesizer, Push-to-Talk Walkie-Talkie, Live Screen Share & PiP,
 * P2P Voice Room, Collaborative Whiteboard with Laser Pointer, Live Polls, Shared Notepad,
 * Shared To-Do, Synchronized Pomodoro Timer, Split-Bill Calculator, Dice/Coin, Location Pin,
 * QR Generator, Base64/JSON Utility, Password Generator, Rich Markdown/Code/Spoiler/1x View-Once,
 * Private Whispers, Slash Commands, Host Moderation (Lock/Knock/Kick/Ban/Mute/Slow/Read-Only),
 * PIN Lock + Decoy PIN + Panic Esc-Esc Cover, 10 Themes, Bilingual EN/HI UI, and PWA lifecycle.
 */

'use strict';

import { ZEROCHAT_CONFIG, generateSafeId } from './config.js';
import { ZeroChatDatabase } from './db.js';
import { ZeroChatCryptoEngine } from './crypto.js';
import { FileTransferEngine, formatBytes, formatEta, getFileCategoryBadge } from './transfer.js';

/* ==========================================================================
   1. WEB AUDIO API PROCEDURAL SOUND SYNTHESIZER (Feature 155)
   ========================================================================== */
class WebAudioSynthesizer {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  _ensureContext() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) this.ctx = new AudioCtx();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playTone(freq = 520, duration = 0.09, type = 'sine', gainVal = 0.08, delay = 0) {
    const ctx = this._ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration);
  }

  playSend() {
    this.playTone(640, 0.06, 'triangle', 0.06, 0);
    this.playTone(880, 0.08, 'sine', 0.05, 0.04);
  }

  playReceive() {
    this.playTone(540, 0.08, 'sine', 0.07, 0);
    this.playTone(760, 0.12, 'sine', 0.07, 0.06);
  }

  playJoin() {
    this.playTone(440, 0.09, 'sine', 0.07, 0);
    this.playTone(554, 0.09, 'sine', 0.07, 0.07);
    this.playTone(659, 0.14, 'sine', 0.07, 0.14);
  }

  playFileDone() {
    this.playTone(587.33, 0.09, 'triangle', 0.08, 0);
    this.playTone(880, 0.18, 'triangle', 0.08, 0.08);
  }
}

/* ==========================================================================
   2. MAIN ZEROCHAT APPLICATION CLASS
   ========================================================================== */
class ZeroChatApp {
  constructor() {
    this.db = new ZeroChatDatabase();
    this.crypto = new ZeroChatCryptoEngine();
    this.sound = new WebAudioSynthesizer();

    this.prefs = this._loadPreferences();
    this.profile = this._loadProfile();

    // Room & P2P Star-Topology State
    this.roomId = '';
    this.sessionId = '';
    this.role = 'host'; // 'host' | 'guest'
    this.peer = null;
    /** @type {Map<string, {conn:any, meta:Object, pingMs:number, connType:string, muted:boolean, lastMsgAt:number}>} */
    this.connections = new Map();
    this.bannedPeerIds = new Set();
    this.localMutedPeerIds = new Set();
    this.roomLocked = false;
    this.knockToJoin = false;
    this.slowMode = false;
    this.readOnlyRoom = false;
    this.maxPeers = ZEROCHAT_CONFIG.NETWORK.DEFAULT_MAX_PEERS;
    this.reconnectAttempts = 0;

    // UI & Messaging State
    this.messages = [];
    this.replyToMsg = null;
    this.viewOnceNext = false;
    this.disappearingSeconds = 0;
    this.unreadCount = 0;
    this.typingPeers = new Map();
    this.lastTypingSentAt = 0;
    this.lastSelfSentAt = 0;
    this.unreadTitleInterval = null;
    this.autoLockTimer = null;
    this.lastEscAt = 0;
    this.clipboardClearTimer = null;

    // Collaboration States
    this.sharedNotepadText = '';
    this.sharedTodos = [];
    this.pomodoroState = { running: false, remainingSec: 1500, label: 'Focus Sprint' };
    this.pomodoroInterval = null;
    this.wbTool = 'pen';
    this.wbDrawing = false;
    this.wbLastPoint = null;

    // Media Streams
    this.localScreenStream = null;
    this.localVoiceStream = null;
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.qrScannerStream = null;
    this.qrScannerAnimId = null;

    this.transferEngine = new FileTransferEngine({
      db: this.db,
      cryptoEngine: this.crypto,
      sendJsonControl: (targetId, payload) => this.broadcastOrSend(targetId, payload),
      sendBinaryPacket: (targetId, buf) => this.sendBinaryToPeers(targetId, buf),
      getDataChannels: (targetId) => this._getActiveDataChannels(targetId),
      onQueueUpdated: (queue) => this.renderTransferQueue(queue),
      onFileCompleted: (fileRec, dir, state) => this.handleFileTransferDone(fileRec, dir, state),
      onToast: (msg, level) => this.showToast(msg, level)
    });
  }

  /* ========================================================================
     INITIALIZATION & ENVIRONMENT CHECKS
     ======================================================================== */
  async init() {
    // 1. Check WebRTC support (Feature 197)
    if (!window.RTCPeerConnection) {
      document.getElementById('webrtcUnsupportedScreen')?.classList.remove('hidden');
      return;
    }

    // 2. Register Service Worker for GitHub Pages PWA offline shell (Feature 153)
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // 3. Apply saved UI theme, font, density, language & custom CSS
    this.applyPreferencesToDOM();

    // 4. Initialize IndexedDB & run 5-6 day Auto-Delete Garbage Collector (Features 21, 26)
    await this.db.init();
    this.db.setIncognitoMode(this.prefs.incognitoMode);
    const gcResult = await this.db.runGarbageCollector(this.prefs.retentionDays);
    if (gcResult.purgedSessions > 0) {
      this.showToast(`Auto-cleaned ${gcResult.purgedSessions} expired session(s).`, 'info');
    }

    // 5. Check if 4-digit App PIN Lock is enabled (Feature 121)
    this._setupPinLockIfConfigured();

    // 6. Bind all UI listeners, keyboard shortcuts, drag-and-drop & whiteboard
    this.bindAllEvents();
    this.populateEmojiGrid();
    this.renderProfileCard();
    await this.refreshSessionsSidebar();
    await this.updateStorageQuotaMeter();

    // 7. Determine Room Role from URL hash (`#room=ZC-XXXXXX`) or start new Host room
    await this.bootRoomFromUrl();

    // 8. Start periodic ping/latency probe & disappearing message sweeper
    setInterval(() => this._sendPingProbe(), ZEROCHAT_CONFIG.NETWORK.PING_INTERVAL_MS);
    setInterval(() => this._sweepExpiredMessages(), 1500);
  }

  _loadPreferences() {
    try {
      const raw = localStorage.getItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}prefs`);
      return { ...ZEROCHAT_CONFIG.DEFAULT_PREFS, ...(raw ? JSON.parse(raw) : {}) };
    } catch (_e) {
      return { ...ZEROCHAT_CONFIG.DEFAULT_PREFS };
    }
  }

  _savePreferences() {
    try {
      localStorage.setItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}prefs`, JSON.stringify(this.prefs));
    } catch (_e) {}
    this.applyPreferencesToDOM();
  }

  _loadProfile() {
    try {
      const raw = localStorage.getItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}profile`);
      if (raw) return JSON.parse(raw);
    } catch (_e) {}
    const id = generateSafeId('User', 4);
    const colors = ['#00f0ff', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899', '#38bdf8'];
    const profile = {
      id,
      nickname: id,
      bio: 'Direct P2P Peer',
      color: colors[Math.floor(Math.random() * colors.length)],
      statusIcon: '🟢',
      statusLabel: 'Available'
    };
    this._saveProfile(profile);
    return profile;
  }

  _saveProfile(profile = this.profile) {
    this.profile = profile;
    try {
      localStorage.setItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}profile`, JSON.stringify(profile));
    } catch (_e) {}
    this.renderProfileCard();
  }

  applyPreferencesToDOM() {
    const root = document.documentElement;
    root.setAttribute('data-theme', this.prefs.theme);
    root.setAttribute('data-font', this.prefs.fontFamily);
    root.setAttribute('data-size', this.prefs.fontSize);
    root.setAttribute('data-density', this.prefs.density);
    root.setAttribute('data-bubble', this.prefs.bubbleStyle);
    root.setAttribute('data-perf', this.prefs.performanceSaver ? 'saver' : 'normal');
    root.setAttribute('data-reduced-motion', String(Boolean(this.prefs.reducedMotion)));
    root.setAttribute('data-hide-avatars', String(!this.prefs.showAvatars));
    root.setAttribute('data-hide-timestamps', String(!this.prefs.showTimestamps));
    root.setAttribute('data-blur-previews', String(Boolean(this.prefs.blurPreviewMode)));

    if (this.prefs.accentColor) {
      root.style.setProperty('--accent', this.prefs.accentColor);
      const hex = this.prefs.accentColor.replace('#', '');
      if (hex.length === 6) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        root.style.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);
      }
    }

    document.body.classList.toggle('allow-select', !this.prefs.antiScreenshotDeterrent);
    this.sound.enabled = Boolean(this.prefs.soundEnabled);
    this.transferEngine.bandwidthSaver = Boolean(this.prefs.bandwidthSaver);
    this.transferEngine.maxIncomingMB = Number(this.prefs.maxIncomingFileMB || 0);

    // Custom Wallpaper & Custom CSS (Features 148, 173)
    const wpLayer = document.getElementById('wallpaperLayer');
    if (wpLayer) {
      wpLayer.style.backgroundImage = this.prefs.wallpaperDataUrl ? `url("${this.prefs.wallpaperDataUrl}")` : 'none';
      wpLayer.style.opacity = String(this.prefs.wallpaperOpacity ?? 0.18);
    }
    const customCssEl = document.getElementById('customUserCss');
    if (customCssEl) customCssEl.textContent = this.prefs.customCss || '';

    // Incognito visual indicator
    document.getElementById('incognitoBadge')?.classList.toggle('hidden', !this.prefs.incognitoMode);
    document.getElementById('toggleIncognitoBtn')?.classList.toggle('active', Boolean(this.prefs.incognitoMode));

    // Bilingual i18n update (Feature 167)
    const dict = ZEROCHAT_CONFIG.I18N[this.prefs.language] || ZEROCHAT_CONFIG.I18N.en;
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (dict[key]) el.textContent = dict[key];
    });
    const searchEl = document.getElementById('globalSearchInput');
    if (searchEl) searchEl.placeholder = dict.searchPlaceholder;
    const msgEl = document.getElementById('messageInput');
    if (msgEl) msgEl.placeholder = dict.typeMessage;
  }

  /* ========================================================================
     WEBRTC & PEERJS STAR-TOPOLOGY NETWORKING (Features 1-20)
     ======================================================================== */
  async bootRoomFromUrl() {
    const hash = window.location.hash || '';
    const match = hash.match(/room=([A-Za-z0-9_-]+)/);

    if (hash === '#new' || !match) {
      this.role = 'host';
      this.roomId = generateSafeId('ZC', 6);
      history.replaceState(null, '', `#room=${this.roomId}`);
      await this.startRoomSession(true);
    } else {
      this.role = 'guest';
      this.roomId = match[1];
      await this.startRoomSession(false);
    }
  }

  async startRoomSession(isHost) {
    this._cleanupPeerInstance();
    this.connections.clear();
    this.messages = [];
    this.sessionId = `${this.roomId}_${Date.now()}`;

    await this.db.saveSession({
      id: this.sessionId,
      roomId: this.roomId,
      title: `Room #${this.roomId}`,
      role: isHost ? 'host' : 'guest',
      createdAt: Date.now()
    });

    document.getElementById('activeRoomTitle').textContent = `Room #${this.roomId}`;
    const fp = await this.crypto.generateEmojiFingerprint(this.roomId);
    document.getElementById('lobbyFingerprintBadge').textContent = `🛡️ ${fp}`;

    const shareUrl = `${window.location.origin}${window.location.pathname}#room=${this.roomId}`;
    document.getElementById('startupRoomUrlText').textContent = shareUrl;
    document.getElementById('modalRoomLinkBox').textContent = shareUrl;
    this.renderQrCode('startupQrCanvas', shareUrl, 210);
    this.renderQrCode('modalQrCanvas', shareUrl, 220);

    // Show central QR on Host startup; hide immediately on Guest join (Features 3-4)
    if (isHost) {
      this.showQrLobby(true);
    } else {
      this.showQrLobby(false);
      this.appendSystemEvent(`Connecting to Host room #${this.roomId}...`);
    }

    await this.refreshSessionsSidebar();
    this._initPeerJsNode(isHost);
  }

  _cleanupPeerInstance() {
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch (_e) {}
      this.peer = null;
    }
  }

  _initPeerJsNode(isHost) {
    if (typeof window.Peer === 'undefined') {
      this.showToast('PeerJS library still loading. Retrying...', 'warn');
      setTimeout(() => this._initPeerJsNode(isHost), 600);
      return;
    }

    // Host claims exact Room ID; Guest uses unique client Peer ID (Feature 18 collision auto-resolver)
    const desiredPeerId = isHost ? this.roomId : `${this.roomId}-${generateSafeId('G', 5)}`;
    const peer = new window.Peer(desiredPeerId, ZEROCHAT_CONFIG.PEER_CONFIG);
    this.peer = peer;

    peer.on('open', (assignedId) => {
      this.reconnectAttempts = 0;
      this._updateConnBadge(isHost ? 'Host Ready' : 'Connecting...', 'wan');

      if (!isHost) {
        const conn = peer.connect(this.roomId, {
          reliable: true,
          serialization: 'binary',
          metadata: {
            userId: this.profile.id,
            nickname: this.profile.nickname,
            color: this.profile.color,
            os: this._detectClientDeviceBadge()
          }
        });
        this._bindDataConnection(conn, true);
      }
      this.renderPeersList();
    });

    // Host receives incoming Guest DataConnections
    peer.on('connection', (conn) => {
      if (!isHost) {
        conn.close();
        return;
      }
      const remoteMeta = conn.metadata || {};
      const guestUserId = remoteMeta.userId || conn.peer;

      if (this.bannedPeerIds.has(guestUserId) || this.bannedPeerIds.has(conn.peer)) {
        conn.on('open', () => {
          conn.send({ type: 'room-rejected', reason: 'You have been banned from this room.' });
          setTimeout(() => conn.close(), 200);
        });
        return;
      }

      if (this.roomLocked) {
        conn.on('open', () => {
          conn.send({ type: 'room-rejected', reason: 'Room is currently locked by the Host.' });
          setTimeout(() => conn.close(), 200);
        });
        return;
      }

      if (this.connections.size >= this.maxPeers - 1) {
        conn.on('open', () => {
          conn.send({ type: 'room-rejected', reason: `Room capacity full (${this.maxPeers} max).` });
          setTimeout(() => conn.close(), 200);
        });
        return;
      }

      // Knock-to-Join Approval Mode (Feature 15)
      if (this.knockToJoin) {
        this._promptKnockApproval(conn, remoteMeta);
      } else {
        this._bindDataConnection(conn, false);
      }
    });

    // Incoming WebRTC Media Calls (Screen Share / P2P Voice Room)
    peer.on('call', (mediaCall) => {
      mediaCall.answer();
      mediaCall.on('stream', (remoteStream) => {
        const hasVideo = remoteStream.getVideoTracks().length > 0;
        if (hasVideo) {
          this._displayIncomingScreenStream(remoteStream, mediaCall.peer);
        } else {
          const audio = new Audio();
          audio.srcObject = remoteStream;
          audio.play().catch(() => {});
          this.showToast('Incoming P2P voice audio stream connected.', 'info');
        }
      });
    });

    peer.on('disconnected', () => {
      this._updateConnBadge('Reconnecting...', 'wan');
      this._scheduleAutoReconnect();
    });

    peer.on('error', (err) => {
      console.warn('[ZeroChat PeerJS]', err.type, err.message);
      if (err.type === 'unavailable-id' && isHost) {
        // ID collision: generate fresh Room ID automatically (Feature 18)
        this.roomId = generateSafeId('ZC', 6);
        history.replaceState(null, '', `#room=${this.roomId}`);
        this.startRoomSession(true);
      } else if (err.type === 'peer-unavailable') {
        this.showToast('Host room not found or offline. Starting a new Host room...', 'warn');
        this.role = 'host';
        this.roomId = generateSafeId('ZC', 6);
        history.replaceState(null, '', `#room=${this.roomId}`);
        this.startRoomSession(true);
      } else {
        this.showToast(`P2P Notice: ${err.message || err.type}`, 'warn');
      }
    });
  }

  _scheduleAutoReconnect() {
    if (!this.peer || this.peer.destroyed) return;
    if (this.reconnectAttempts >= ZEROCHAT_CONFIG.NETWORK.RECONNECT_MAX_ATTEMPTS) return;
    const delay = Math.min(
      ZEROCHAT_CONFIG.NETWORK.RECONNECT_MAX_DELAY_MS,
      ZEROCHAT_CONFIG.NETWORK.RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts)
    );
    this.reconnectAttempts++;
    setTimeout(() => {
      if (this.peer && this.peer.disconnected && !this.peer.destroyed) {
        this.peer.reconnect();
      }
    }, delay);
  }

  _bindDataConnection(conn, isHostPeer) {
    conn.on('open', async () => {
      const peerEntry = {
        conn,
        meta: {
          peerId: conn.peer,
          userId: conn.metadata?.userId || conn.peer,
          nickname: conn.metadata?.nickname || conn.peer.slice(-6),
          color: conn.metadata?.color || '#38bdf8',
          os: conn.metadata?.os || 'Web',
          isHost: isHostPeer
        },
        pingMs: 0,
        connType: 'Internet P2P',
        muted: false,
        lastMsgAt: 0
      };

      this.connections.set(conn.peer, peerEntry);

      // Feature 4: Auto-hide central QR the instant Guest #1 connects!
      if (this.role === 'host' && this.connections.size >= 1) {
        this.showQrLobby(false);
      }

      // Send handshake profile & current room state
      conn.send({
        type: 'peer-hello',
        profile: {
          peerId: this.peer.id,
          userId: this.profile.id,
          nickname: this.profile.nickname,
          color: this.profile.color,
          statusIcon: this.profile.statusIcon,
          statusLabel: this.profile.statusLabel,
          os: this._detectClientDeviceBadge(),
          isHost: this.role === 'host'
        },
        roomState:
          this.role === 'host'
            ? {
                title: document.getElementById('activeRoomTitle').textContent,
                topic: document.getElementById('activeRoomTopic').textContent,
                slowMode: this.slowMode,
                readOnlyRoom: this.readOnlyRoom,
                notepad: this.sharedNotepadText,
                todos: this.sharedTodos
              }
            : null
      });

      this.sound.playJoin();
      this._haptic([25, 40, 25]);
      this.appendSystemEvent(`${peerEntry.meta.nickname} joined the room.`);
      this._detectLanVsWan(conn);
      this.renderPeersList();

      if (this.role === 'host') {
        this._broadcastRosterUpdate();
      }
    });

    conn.on('data', async (rawData) => {
      // Host star-topology relay: forward packets from Guest A to all other Guests (Feature 1)
      if (this.role === 'host') {
        this._relayFromHost(conn.peer, rawData);
      }
      await this._handleIncomingPacket(conn.peer, rawData);
    });

    conn.on('close', () => {
      const leaving = this.connections.get(conn.peer);
      this.connections.delete(conn.peer);
      this.renderPeersList();

      if (leaving) {
        this.appendSystemEvent(`${leaving.meta.nickname} disconnected.`);
      }

      // Feature 12: Host Migration / Backup Host Alert if primary Host drops
      if (this.role === 'guest' && isHostPeer) {
        this._updateConnBadge('Host Offline', 'wan');
        this.appendSystemEvent('⚠️ Primary Host disconnected. Click "New Chat" or refresh to promote a new Host room.');
        this.showToast('Primary Host disconnected!', 'error');
      } else if (this.role === 'host') {
        this._broadcastRosterUpdate();
      }
    });
  }

  /**
   * Star-topology relay executed on Host so all guests see messages/files from other guests
   */
  _relayFromHost(sourcePeerId, rawData) {
    if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
      for (const [peerId, entry] of this.connections.entries()) {
        if (peerId !== sourcePeerId && entry.conn.open) {
          entry.conn.send(rawData);
        }
      }
      return;
    }

    if (rawData && typeof rawData === 'object') {
      const nonRelayTypes = new Set(['ping', 'pong', 'peer-hello', 'roster-sync']);
      if (nonRelayTypes.has(rawData.type)) return;

      // Enforce Host Slow-Mode & Read-Only Room controls (Features 128-129)
      const senderEntry = this.connections.get(sourcePeerId);
      if (senderEntry) {
        if (senderEntry.muted || (this.readOnlyRoom && rawData.type === 'chat-msg')) {
          senderEntry.conn.send({
            type: 'system-notice',
            text: 'Room is currently in Read-Only or Muted mode.'
          });
          return;
        }
        if (this.slowMode && rawData.type === 'chat-msg') {
          const now = Date.now();
          if (now - senderEntry.lastMsgAt < ZEROCHAT_CONFIG.NETWORK.DEFAULT_SLOW_MODE_SEC * 1000) {
            senderEntry.conn.send({
              type: 'system-notice',
              text: `Slow-mode active: please wait ${ZEROCHAT_CONFIG.NETWORK.DEFAULT_SLOW_MODE_SEC}s between messages.`
            });
            return;
          }
          senderEntry.lastMsgAt = now;
        }
      }

      const target = rawData.targetPeerId || null;
      for (const [peerId, entry] of this.connections.entries()) {
        if (peerId === sourcePeerId || !entry.conn.open) continue;
        if (!target || target === peerId || rawData.whisperToUserId === entry.meta.userId) {
          entry.conn.send(rawData);
        }
      }
    }
  }

  /**
   * Inspect underlying RTCPeerConnection ICE candidate pair to detect Direct LAN Wi-Fi vs Internet P2P (Feature 10)
   */
  async _detectLanVsWan(conn) {
    const pc = conn.peerConnection;
    if (!pc || typeof pc.getStats !== 'function') return;
    setTimeout(async () => {
      try {
        const stats = await pc.getStats();
        let isLocalLan = false;
        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            const localCand = stats.get(report.localCandidateId);
            if (localCand && localCand.candidateType === 'host') {
              isLocalLan = true;
            }
          }
        });
        const entry = this.connections.get(conn.peer);
        if (entry) {
          entry.connType = isLocalLan ? 'Direct LAN Wi-Fi' : 'Internet P2P';
        }
        this._updateConnBadge(
          isLocalLan ? 'Direct LAN Wi-Fi' : 'Internet P2P',
          isLocalLan ? 'lan' : 'wan'
        );
        this.renderPeersList();
      } catch (_e) {}
    }, 1200);
  }

  _updateConnBadge(label, modeClass) {
    const badge = document.getElementById('connModeBadge');
    if (!badge) return;
    badge.textContent = label;
    badge.className = `badge ${modeClass}`;
  }

  _sendPingProbe() {
    const ts = Date.now();
    for (const [, entry] of this.connections.entries()) {
      if (entry.conn.open) {
        entry.conn.send({ type: 'ping', ts });
      }
    }
  }

  broadcastOrSend(targetPeerId, payload) {
    if (targetPeerId) {
      const entry = this.connections.get(targetPeerId);
      if (entry && entry.conn.open) entry.conn.send(payload);
      return;
    }
    for (const [, entry] of this.connections.entries()) {
      if (entry.conn.open) entry.conn.send(payload);
    }
  }

  sendBinaryToPeers(targetPeerId, arrayBuffer) {
    if (targetPeerId) {
      const entry = this.connections.get(targetPeerId);
      if (entry && entry.conn.open) entry.conn.send(arrayBuffer);
      return;
    }
    for (const [, entry] of this.connections.entries()) {
      if (entry.conn.open) entry.conn.send(arrayBuffer);
    }
  }

  _getActiveDataChannels(targetPeerId = null) {
    const list = [];
    for (const [peerId, entry] of this.connections.entries()) {
      if ((!targetPeerId || targetPeerId === peerId) && entry.conn?.dataChannel) {
        list.push(entry.conn.dataChannel);
      }
    }
    return list;
  }

  /* ========================================================================
     INCOMING PACKET ROUTER
     ======================================================================== */
  async _handleIncomingPacket(fromPeerId, rawData) {
    // 1. Binary File Chunk Packet
    if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
      const buf = rawData instanceof ArrayBuffer ? rawData : rawData.buffer;
      const unpacked = this.transferEngine.unpackBinaryChunk(buf);
      if (unpacked) {
        await this.transferEngine.handleIncomingBinaryChunk(unpacked);
      }
      return;
    }

    if (!rawData || typeof rawData !== 'object') return;

    // 2. Decrypt AES-256-GCM envelope if Room E2EE is active (Feature 122)
    let msg = rawData;
    if (msg.type === 'e2ee-envelope') {
      try {
        msg = await this.crypto.decryptJsonPayload(msg.envelope);
      } catch (err) {
        this.showToast('Encrypted message received — set matching Room E2EE Password in Settings!', 'warn');
        return;
      }
    }

    // 3. Respect personal local peer mute/blocklist (Feature 139)
    if (msg.senderId && this.localMutedPeerIds.has(msg.senderId)) return;

    switch (msg.type) {
      case 'ping': {
        this.broadcastOrSend(fromPeerId, { type: 'pong', ts: msg.ts });
        break;
      }
      case 'pong': {
        const entry = this.connections.get(fromPeerId);
        if (entry && msg.ts) {
          entry.pingMs = Math.max(1, Date.now() - msg.ts);
          this.renderPeersList();
        }
        break;
      }
      case 'peer-hello': {
        const entry = this.connections.get(fromPeerId);
        if (entry && msg.profile) {
          entry.meta = { ...entry.meta, ...msg.profile };
          this.renderPeersList();
        }
        if (msg.roomState) {
          document.getElementById('activeRoomTitle').textContent = msg.roomState.title;
          document.getElementById('activeRoomTopic').textContent = msg.roomState.topic || 'Direct P2P Workspace';
          this.slowMode = Boolean(msg.roomState.slowMode);
          this.readOnlyRoom = Boolean(msg.roomState.readOnlyRoom);
          if (msg.roomState.notepad) this.sharedNotepadText = msg.roomState.notepad;
          if (Array.isArray(msg.roomState.todos)) this.sharedTodos = msg.roomState.todos;
        }
        break;
      }
      case 'roster-sync': {
        this.renderPeersList(msg.peers);
        break;
      }
      case 'room-rejected': {
        this.showToast(msg.reason || 'Connection declined by Host.', 'error');
        this.appendSystemEvent(`⛔ ${msg.reason || 'Connection declined.'}`);
        break;
      }
      case 'kicked-by-host': {
        this.showToast('You were removed from the room by the Host.', 'error');
        this.appendSystemEvent('⛔ You were kicked by the Host.');
        this._cleanupPeerInstance();
        break;
      }
      case 'system-notice': {
        this.showToast(msg.text, 'warn');
        break;
      }
      case 'chat-msg': {
        // Private Whisper DM filter (Feature 75)
        if (msg.whisperToUserId && msg.whisperToUserId !== this.profile.id && msg.senderId !== this.profile.id) {
          return;
        }
        const record = {
          ...msg.message,
          sessionId: this.sessionId,
          status: 'delivered'
        };
        await this.receiveChatMessage(record);
        // Send Read Receipt back
        this.broadcastOrSend(null, {
          type: 'read-receipt',
          messageId: record.id,
          readerId: this.profile.id
        });
        break;
      }
      case 'msg-edit': {
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (target) {
          target.text = msg.newText;
          target.edited = true;
          await this.db.saveMessage(target);
          this.renderMessagesFeed();
        }
        break;
      }
      case 'msg-delete': {
        this.messages = this.messages.filter((m) => m.id !== msg.messageId);
        await this.db.deleteMessage(msg.messageId);
        this.renderMessagesFeed();
        break;
      }
      case 'msg-react': {
        this._applyReactionLocal(msg.messageId, msg.emoji, msg.userId);
        break;
      }
      case 'msg-pin': {
        this._showPinnedBanner(msg.text);
        break;
      }
      case 'read-receipt': {
        const target = this.messages.find((m) => m.id === msg.messageId);
        if (target) {
          target.seenBy = Array.from(new Set([...(target.seenBy || []), msg.readerId]));
          this.renderMessagesFeed();
        }
        break;
      }
      case 'typing': {
        if (msg.isTyping) {
          this.typingPeers.set(msg.senderId, { name: msg.senderName, expires: Date.now() + 3000 });
        } else {
          this.typingPeers.delete(msg.senderId);
        }
        this.renderTypingIndicator();
        break;
      }
      case 'clipboard-sync': {
        const cbInput = document.getElementById('universalClipboardInput');
        if (cbInput) cbInput.value = msg.text || '';
        this.showToast(`Clipboard synced from ${msg.senderName}`, 'info');
        break;
      }
      case 'file-meta': {
        await this.transferEngine.handleIncomingFileMeta({ ...msg, sessionId: this.sessionId });
        break;
      }
      case 'file-complete': {
        await this.transferEngine.handleIncomingFileComplete(msg);
        break;
      }
      case 'file-control': {
        this.transferEngine.handleRemoteFileControl(msg);
        break;
      }
      case 'wb-stroke': {
        this._drawWhiteboardStroke(msg.stroke, false);
        break;
      }
      case 'wb-clear': {
        this._clearWhiteboardCanvas(false);
        break;
      }
      case 'poll-vote': {
        this._applyPollVote(msg.messageId, msg.optionIndex, msg.voterId);
        break;
      }
      case 'notepad-sync': {
        this.sharedNotepadText = msg.text || '';
        const npArea = document.getElementById('liveNotepadTextarea');
        if (npArea && document.activeElement !== npArea) {
          npArea.value = this.sharedNotepadText;
        }
        break;
      }
      case 'todo-sync': {
        this.sharedTodos = msg.todos || [];
        this._renderSharedTodosInModal();
        break;
      }
      case 'pomodoro-sync': {
        this._applyRemotePomodoro(msg.state);
        break;
      }
      case 'room-meta-update': {
        if (msg.title) document.getElementById('activeRoomTitle').textContent = msg.title;
        if (msg.topic !== undefined) document.getElementById('activeRoomTopic').textContent = msg.topic;
        if (msg.slowMode !== undefined) this.slowMode = msg.slowMode;
        if (msg.readOnlyRoom !== undefined) this.readOnlyRoom = msg.readOnlyRoom;
        break;
      }
      case 'party-confetti': {
        this.triggerConfettiBurst();
        break;
      }
    }
  }

  /* ========================================================================
     MESSAGING, MARKDOWN, VIEW-ONCE (1x), SLASH COMMANDS & REACTIONS
     ======================================================================== */
  async sendUserMessage() {
    const input = document.getElementById('messageInput');
    const rawText = input.value.trim();
    if (!rawText) return;

    if (this.readOnlyRoom && this.role !== 'host') {
      this.showToast('Room is currently in Read-Only Announcement mode.', 'warn');
      return;
    }

    if (this.slowMode && this.role !== 'host') {
      const waitMs = ZEROCHAT_CONFIG.NETWORK.DEFAULT_SLOW_MODE_SEC * 1000 - (Date.now() - this.lastSelfSentAt);
      if (waitMs > 0) {
        this.showToast(`Slow-mode active: wait ${Math.ceil(waitMs / 1000)}s.`, 'warn');
        return;
      }
    }

    // Handle Slash Commands (Feature 94)
    if (rawText.startsWith('/')) {
      const handled = await this._handleSlashCommand(rawText);
      if (handled) {
        input.value = '';
        this._updateCharCounter();
        return;
      }
    }

    // Check Private Whisper syntax: `/w @User-1234 secret text` (Feature 75)
    let whisperToUserId = null;
    let finalText = rawText;
    const whisperMatch = rawText.match(/^\/w\s+@?([A-Za-z0-9_-]+)\s+([\s\S]+)$/i);
    if (whisperMatch) {
      whisperToUserId = whisperMatch[1];
      finalText = whisperMatch[2];
    }

    const now = Date.now();
    this.lastSelfSentAt = now;
    const msgObj = {
      id: generateSafeId('MSG', 8),
      sessionId: this.sessionId,
      type: 'text',
      text: finalText,
      senderId: this.profile.id,
      senderName: this.profile.nickname,
      senderColor: this.profile.color,
      timestamp: now,
      replyTo: this.replyToMsg ? { ...this.replyToMsg } : null,
      viewOnce: this.viewOnceNext,
      whisperToUserId,
      expiresAt: this.disappearingSeconds > 0 ? now + this.disappearingSeconds * 1000 : null,
      reactions: {},
      starred: false,
      seenBy: []
    };

    input.value = '';
    this.replyToMsg = null;
    this.viewOnceNext = false;
    document.getElementById('replyPreviewStrip')?.classList.add('hidden');
    document.getElementById('viewOnceToggleBtn')?.classList.remove('active');
    this._updateCharCounter();
    await this.db.saveSessionDraft(this.sessionId, '');

    await this.receiveChatMessage(msgObj, true);
    await this._transmitPacket({
      type: 'chat-msg',
      whisperToUserId,
      message: msgObj
    });

    this.sound.playSend();
    this._haptic(15);
  }

  async _transmitPacket(payloadObj, targetPeerId = null) {
    if (this.crypto.e2eeActive) {
      const envelope = await this.crypto.encryptJsonPayload(payloadObj);
      this.broadcastOrSend(targetPeerId, { type: 'e2ee-envelope', envelope });
    } else {
      this.broadcastOrSend(targetPeerId, payloadObj);
    }
  }

  async receiveChatMessage(msgObj, isLocalSelf = false) {
    this.showQrLobby(false);
    this.messages.push(msgObj);
    await this.db.saveMessage(msgObj);
    await this.refreshSessionsSidebar();
    this.renderMessagesFeed();

    if (!isLocalSelf) {
      this.sound.playReceive();
      this._notifyBackgroundAlert(msgObj.senderName, msgObj.text || 'Sent an attachment');
    }
  }

  async handleFileTransferDone(fileRecord, direction, state) {
    this.showQrLobby(false);
    const msgObj = {
      id: generateSafeId('FMSG', 8),
      sessionId: this.sessionId,
      type: 'file',
      fileId: fileRecord.id,
      fileName: fileRecord.name,
      fileSize: fileRecord.size,
      mimeType: fileRecord.mimeType,
      checksum: fileRecord.checksum,
      thumbnailDataUrl: fileRecord.thumbnailDataUrl,
      senderId: fileRecord.senderId,
      senderName: fileRecord.senderName,
      senderColor: direction === 'send' ? this.profile.color : '#10b981',
      timestamp: Date.now(),
      viewOnce: Boolean(state?.viewOnce),
      reactions: {},
      starred: false
    };

    this.messages.push(msgObj);
    await this.db.saveMessage(msgObj);
    this.renderMessagesFeed();
    await this.refreshVaultTab();
    await this.updateStorageQuotaMeter();

    if (direction === 'receive') {
      this.sound.playFileDone();
      this.showToast(`Received ${fileRecord.name} (${formatBytes(fileRecord.size)})`, 'success');
      // Auto-download toggle check (Feature 56)
      if (
        this.prefs.autoDownloadEnabled &&
        fileRecord.blob &&
        fileRecord.size <= (this.prefs.autoDownloadMaxMB || 25) * 1024 * 1024
      ) {
        this._triggerBlobDownload(fileRecord.blob, fileRecord.name);
      }
    }
  }

  async _handleSlashCommand(cmdText) {
    const parts = cmdText.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(' ');

    // Canned snippets check (Feature 86)
    const canned = (this.prefs.cannedResponses || []).find((c) => c.cmd.toLowerCase() === cmd);
    if (canned) {
      document.getElementById('messageInput').value = canned.text;
      await this.sendUserMessage();
      return true;
    }

    switch (cmd) {
      case '/nick': {
        if (!arg) {
          this.showToast('Usage: /nick YourNewName', 'warn');
          return true;
        }
        this.profile.nickname = arg.slice(0, 28);
        this._saveProfile();
        this.appendSystemEvent(`You changed your nickname to ${this.profile.nickname}`);
        return true;
      }
      case '/clear': {
        this.messages = [];
        this.renderMessagesFeed();
        this.showToast('Cleared active message view.', 'info');
        return true;
      }
      case '/roll': {
        const val = Math.floor(Math.random() * 6) + 1;
        document.getElementById('messageInput').value = `🎲 Rolled a **${val}** (1–6)`;
        await this.sendUserMessage();
        return true;
      }
      case '/flip': {
        const side = Math.random() < 0.5 ? 'HEADS 🪙' : 'TAILS 🪙';
        document.getElementById('messageInput').value = `Coin Flip Result: **${side}**`;
        await this.sendUserMessage();
        return true;
      }
      case '/time': {
        this.appendSystemEvent(`Local Time: ${new Date().toLocaleString()}`);
        return true;
      }
      case '/party': {
        this.triggerConfettiBurst();
        await this._transmitPacket({ type: 'party-confetti' });
        this.appendSystemEvent(`🎉 ${this.profile.nickname} triggered a celebration!`);
        return true;
      }
      case '/kick': {
        if (this.role !== 'host') {
          this.showToast('Only the Room Host can use /kick.', 'error');
          return true;
        }
        const targetEntry = Array.from(this.connections.values()).find(
          (e) => e.meta.userId === arg || e.meta.nickname === arg
        );
        if (targetEntry) {
          this.kickPeer(targetEntry.meta.peerId, false);
        } else {
          this.showToast(`Peer "${arg}" not found.`, 'warn');
        }
        return true;
      }
      case '/help': {
        this.appendSystemEvent(
          'Commands: /nick <name>, /w @UserId <msg>, /roll, /flip, /party, /clear, /time, /kick <UserId>, /brb, /done'
        );
        return true;
      }
      default:
        return false;
    }
  }

  /* ========================================================================
     SAFE MARKDOWN, CODE BLOCKS, SPOILERS & LINKIFIER (Features 82-84, 93, 130)
     ======================================================================== */
  renderFormattedMessageHtml(rawText) {
    let safe = this.crypto.escapeHtml(rawText || '');

    // Multi-line fenced code blocks ```lang ... ```
    safe = safe.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const label = lang || 'code';
      return `<div class="code-block"><div class="code-block-header"><span>${label}</span><button type="button" class="btn copy-code-btn" style="min-height:22px;padding:1px 7px;font-size:0.68rem;">Copy</button></div><pre><code>${code}</code></pre></div>`;
    });

    // Inline code `...`
    safe = safe.replace(/`([^`\n]+)`/g, '<code style="background:rgba(255,255,255,0.1);padding:1px 5px;border-radius:4px;font-family:var(--font-mono);font-size:0.86em;">$1</code>');

    // Bold, Italic, Strikethrough, Spoiler ||...||
    safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    safe = safe.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    safe = safe.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    safe = safe.replace(/\|\|([^|]+)\|\|/g, '<span class="spoiler-tag" title="Click to reveal spoiler">$1</span>');

    // @Mentions highlight
    safe = safe.replace(/(@[A-Za-z0-9_-]+)/g, '<span style="color:var(--accent);font-weight:700;">$1</span>');

    // Safe HTTP/HTTPS Linkifier
    safe = safe.replace(/(https?:\/\/[^\s<]+)/g, (url) => {
      if (!this.crypto.isSafeExternalUrl(url)) return url;
      return `<a href="${url}" class="safe-ext-link" target="_blank" rel="noopener noreferrer" style="color:var(--accent);text-decoration:underline;">${url}</a>`;
    });

    return safe.replace(/\n/g, '<br>');
  }

  /* ========================================================================
     RENDERING: MESSAGES FEED, SESSIONS SIDEBAR, PEERS & TRANSFER QUEUE
     ======================================================================== */
  renderMessagesFeed() {
    const viewport = document.getElementById('messagesViewport');
    if (!viewport) return;

    const keyword = (document.getElementById('inChatSearchInput')?.value || '').trim().toLowerCase();
    const filterType = document.getElementById('inChatFilterSelect')?.value || 'all';

    const filtered = this.messages.filter((m) => {
      if (filterType === 'text' && m.type !== 'text') return false;
      if (filterType === 'files' && m.type !== 'file' && m.type !== 'voice') return false;
      if (filterType === 'links' && !(m.text && /https?:\/\//i.test(m.text))) return false;
      if (filterType === 'starred' && !m.starred) return false;
      if (keyword) {
        const hay = `${m.text || ''} ${m.fileName || ''} ${m.senderName || ''}`.toLowerCase();
        if (!hay.includes(keyword)) return false;
      }
      return true;
    });

    const frag = document.createDocumentFragment();
    let lastDateStr = '';

    for (const msg of filtered) {
      const dateStr = new Date(msg.timestamp).toDateString();
      if (dateStr !== lastDateStr) {
        lastDateStr = dateStr;
        const div = document.createElement('div');
        div.className = 'date-divider';
        div.textContent = this._formatFriendlyDate(msg.timestamp);
        frag.appendChild(div);
      }

      if (msg.type === 'system') {
        const sys = document.createElement('div');
        sys.className = 'system-event';
        sys.textContent = msg.text;
        frag.appendChild(sys);
        continue;
      }

      const isSelf = msg.senderId === this.profile.id;
      const row = document.createElement('div');
      row.className = `msg-row ${isSelf ? 'self' : 'peer'} ${msg.whisperToUserId ? 'whisper' : ''}`;
      row.dataset.msgId = msg.id;

      const initials = (msg.senderName || 'ZC').slice(0, 2).toUpperCase();
      const timeStr = new Date(msg.timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        hour12: !this.prefs.use24HourClock
      });

      const quoteHtml = msg.replyTo
        ? `<div class="msg-quote-box"><strong>${this.crypto.escapeHtml(msg.replyTo.senderName)}</strong>: ${this.crypto.escapeHtml((msg.replyTo.text || '').slice(0, 80))}</div>`
        : '';

      let bodyContentHtml = '';
      if (msg.type === 'view-once-burned') {
        bodyContentHtml = `<em style="color:var(--text-muted);">🔥 View-once message self-destructed</em>`;
      } else if (msg.viewOnce && !isSelf && !msg.openedOnce) {
        bodyContentHtml = `<button type="button" class="btn btn-primary open-view-once-btn" data-msg-id="${msg.id}">🔥 Tap to View Once (5s timer)</button>`;
      } else if (msg.type === 'poll') {
        bodyContentHtml = this._buildPollHtml(msg);
      } else if (msg.type === 'voice') {
        bodyContentHtml = `<div style="display:flex;align-items:center;gap:8px;">
          <audio controls src="${msg.audioUrl || ''}" style="height:32px;max-width:220px;"></audio>
          <button type="button" class="btn audio-speed-btn" style="min-height:26px;padding:2px 7px;font-size:0.72rem;">1x</button>
        </div>`;
      } else if (msg.type === 'file') {
        const cat = getFileCategoryBadge(msg.fileName, msg.mimeType);
        const thumbHtml = msg.thumbnailDataUrl
          ? `<img src="${msg.thumbnailDataUrl}" class="media-thumb" alt="Preview" style="max-width:220px;max-height:150px;border-radius:8px;margin-bottom:6px;display:block;cursor:pointer;" data-preview-file="${msg.fileId}" />`
          : '';
        bodyContentHtml = `
          ${thumbHtml}
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
            <div style="min-width:0;">
              <span class="badge" style="color:${cat.color};border-color:${cat.color};">${cat.tag}</span>
              <strong style="margin-left:5px;">${this.crypto.escapeHtml(msg.fileName)}</strong>
              <div style="font-size:0.74rem;color:var(--text-secondary);margin-top:2px;">
                ${formatBytes(msg.fileSize)} ${msg.checksum ? `• ${this.crypto.escapeHtml(msg.checksum)}` : ''}
              </div>
            </div>
            <div style="display:flex;gap:5px;">
              <button type="button" class="btn preview-file-btn" data-file-id="${msg.fileId}" style="min-height:30px;padding:4px 8px;font-size:0.74rem;">View</button>
              <button type="button" class="btn btn-primary download-file-btn" data-file-id="${msg.fileId}" style="min-height:30px;padding:4px 9px;font-size:0.74rem;">Save</button>
            </div>
          </div>`;
      } else {
        const formatted = this.renderFormattedMessageHtml(msg.text || '');
        const stegoSecret = this.crypto.decodeSteganography(msg.text || '');
        const stegoBadge = stegoSecret
          ? `<div style="margin-top:5px;font-size:0.72rem;color:#c084fc;">🕵️ Hidden Stego Note: ${this.crypto.escapeHtml(stegoSecret)}</div>`
          : '';
        bodyContentHtml = `<div class="msg-body">${formatted}${stegoBadge}</div>`;
      }

      const reactionsEntries = Object.entries(msg.reactions || {}).filter(([, users]) => users.length > 0);
      const reactionsHtml = reactionsEntries.length
        ? `<div class="msg-reactions">${reactionsEntries
            .map(
              ([emoji, users]) =>
                `<button type="button" class="reaction-chip ${users.includes(this.profile.id) ? 'active' : ''}" data-react-msg="${msg.id}" data-emoji="${emoji}">${emoji} ${users.length}</button>`
            )
            .join('')}</div>`
        : '';

      const receiptText = isSelf
        ? msg.seenBy && msg.seenBy.length > 0
          ? `Seen by ${msg.seenBy.length}`
          : 'Delivered ✓✓'
        : '';

      row.innerHTML = `
        <div class="msg-avatar" style="background:${msg.senderColor || 'var(--accent-soft)'}22;color:${msg.senderColor || 'var(--accent)'};">${this.crypto.escapeHtml(initials)}</div>
        <div class="msg-content-col">
          <div class="msg-header">
            <span>${this.crypto.escapeHtml(msg.senderName || 'Peer')}</span>
            ${msg.whisperToUserId ? '<span class="badge e2ee">Whisper DM</span>' : ''}
            <span class="msg-time">${timeStr}</span>
            ${msg.edited ? '<span>(edited)</span>' : ''}
            ${msg.starred ? '<span style="color:var(--warning);">★</span>' : ''}
            ${receiptText ? `<span>• ${receiptText}</span>` : ''}
          </div>
          <div class="msg-bubble">
            ${quoteHtml}
            ${bodyContentHtml}
          </div>
          ${reactionsHtml}
          <div class="msg-toolbar">
            ${(this.prefs.quickReactions || ['👍', '❤️', '😂', '🔥'])
              .slice(0, 4)
              .map((em) => `<button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.82rem;" data-react-msg="${msg.id}" data-emoji="${em}">${em}</button>`)
              .join('')}
            <button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.75rem;" data-action="reply" data-msg-id="${msg.id}" title="Reply">↩</button>
            <button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.75rem;" data-action="star" data-msg-id="${msg.id}" title="Bookmark">★</button>
            <button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.75rem;" data-action="pin" data-msg-id="${msg.id}" title="Pin">📌</button>
            <button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.75rem;" data-action="tts" data-msg-id="${msg.id}" title="Read Aloud">🔊</button>
            ${isSelf && Date.now() - msg.timestamp < ZEROCHAT_CONFIG.SECURITY.EDIT_WINDOW_MS ? `<button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.75rem;" data-action="edit" data-msg-id="${msg.id}" title="Edit">✎</button>` : ''}
            <button type="button" class="icon-btn" style="width:24px;height:24px;font-size:0.75rem;" data-action="delete" data-msg-id="${msg.id}" title="Delete">🗑</button>
          </div>
        </div>
      `;

      frag.appendChild(row);
    }

    viewport.innerHTML = '';
    viewport.appendChild(frag);
    viewport.scrollTop = viewport.scrollHeight;
  }

  renderTransferQueue(queue) {
    const panel = document.getElementById('transferQueuePanel');
    if (!panel) return;
    const activeItems = queue.filter((t) => t.status !== 'cancelled');
    if (activeItems.length === 0) {
      panel.classList.add('hidden');
      panel.innerHTML = '';
      return;
    }

    panel.classList.remove('hidden');
    panel.innerHTML = activeItems
      .map((t) => {
        const pct = t.fileSize > 0 ? Math.min(100, Math.round((t.bytesTransferred / t.fileSize) * 100)) : 100;
        const speedStr = t.status === 'active' ? `${formatBytes(t.speedBps)}/s • ETA ${formatEta(t.etaSec)}` : t.status.toUpperCase();
        return `
          <div class="transfer-item">
            <div class="transfer-item-top">
              <span style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                ${t.direction === 'send' ? '⬆️' : '⬇️'} ${this.crypto.escapeHtml(t.fileName)}
              </span>
              <div style="display:flex;gap:4px;">
                ${t.status === 'active' ? `<button type="button" class="btn" data-tr-pause="${t.id}" style="min-height:24px;padding:1px 7px;font-size:0.7rem;">Pause</button>` : ''}
                ${t.status === 'paused' ? `<button type="button" class="btn btn-primary" data-tr-resume="${t.id}" style="min-height:24px;padding:1px 7px;font-size:0.7rem;">Resume</button>` : ''}
                ${t.status === 'error' && t.direction === 'send' ? `<button type="button" class="btn btn-primary" data-tr-retry="${t.id}" style="min-height:24px;padding:1px 7px;font-size:0.7rem;">Retry</button>` : ''}
                ${t.status !== 'completed' ? `<button type="button" class="btn btn-danger" data-tr-cancel="${t.id}" style="min-height:24px;padding:1px 7px;font-size:0.7rem;">✕</button>` : ''}
              </div>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${pct}%;"></div></div>
            <div class="transfer-stats">
              <span>${formatBytes(t.bytesTransferred)} / ${formatBytes(t.fileSize)} (${pct}%)</span>
              <span>${speedStr}</span>
            </div>
          </div>`;
      })
      .join('');
  }

  async refreshSessionsSidebar() {
    const listEl = document.getElementById('sessionsList');
    if (!listEl) return;
    const sessions = await this.db.getAllSessions();
    if (sessions.length === 0) {
      listEl.innerHTML = `<div class="system-event">No saved sessions yet.</div>`;
      return;
    }

    const groups = { Pinned: [], Today: [], Yesterday: [], Earlier: [] };
    const todayStr = new Date().toDateString();
    const yestStr = new Date(Date.now() - 86400000).toDateString();

    for (const s of sessions) {
      if (s.pinned) groups.Pinned.push(s);
      else if (new Date(s.updatedAt).toDateString() === todayStr) groups.Today.push(s);
      else if (new Date(s.updatedAt).toDateString() === yestStr) groups.Yesterday.push(s);
      else groups.Earlier.push(s);
    }

    let html = '';
    for (const [label, items] of Object.entries(groups)) {
      if (items.length === 0) continue;
      html += `<div class="session-group-label">${label}</div>`;
      for (const s of items) {
        const activeClass = s.id === this.sessionId ? 'active' : '';
        const timeText = new Date(s.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        html += `
          <div class="session-item ${activeClass}" data-session-id="${s.id}">
            <div class="session-item-top">
              <span class="session-title">${s.pinned ? '📌 ' : ''}${this.crypto.escapeHtml(s.title)}</span>
              <span class="session-time">${timeText}</span>
            </div>
            <div class="session-preview">${this.crypto.escapeHtml(s.lastPreview || '')}</div>
            <div class="session-meta-row">
              <span>#${this.crypto.escapeHtml(s.roomId)}</span>
              <div class="session-actions">
                <button type="button" class="icon-btn" style="width:22px;height:22px;font-size:0.7rem;" data-pin-session="${s.id}" title="Pin">📌</button>
                <button type="button" class="icon-btn" style="width:22px;height:22px;font-size:0.7rem;" data-rename-session="${s.id}" title="Rename">✎</button>
                <button type="button" class="icon-btn" style="width:22px;height:22px;font-size:0.7rem;" data-del-session="${s.id}" title="Delete">🗑</button>
              </div>
            </div>
          </div>`;
      }
    }
    listEl.innerHTML = html;
  }

  renderPeersList() {
    const container = document.getElementById('peersListContainer');
    const countBadge = document.getElementById('peerCountBadge');
    if (!container) return;

    const totalOnline = 1 + this.connections.size;
    if (countBadge) countBadge.textContent = String(totalOnline);

    let html = `
      <div class="peer-card">
        <div>
          <strong>${this.crypto.escapeHtml(this.profile.nickname)} (You)</strong>
          <div style="font-size:0.72rem;color:var(--text-secondary);">${this.role.toUpperCase()} • ${this._detectClientDeviceBadge()}</div>
        </div>
        <span class="badge lan">0 ms</span>
      </div>`;

    for (const [peerId, entry] of this.connections.entries()) {
      const m = entry.meta;
      const hostModButtons =
        this.role === 'host'
          ? `<div style="display:flex;gap:4px;margin-top:5px;">
              <button type="button" class="btn" data-mute-peer="${peerId}" style="min-height:24px;padding:1px 7px;font-size:0.68rem;">${entry.muted ? 'Unmute' : 'Mute'}</button>
              <button type="button" class="btn btn-danger" data-kick-peer="${peerId}" style="min-height:24px;padding:1px 7px;font-size:0.68rem;">Kick</button>
              <button type="button" class="btn btn-danger" data-ban-peer="${peerId}" style="min-height:24px;padding:1px 7px;font-size:0.68rem;">Ban</button>
            </div>`
          : '';

      html += `
        <div class="peer-card" style="flex-direction:column;align-items:stretch;">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <div>
              <strong>${this.crypto.escapeHtml(m.nickname)}</strong>
              <div style="font-size:0.7rem;color:var(--text-secondary);">${this.crypto.escapeHtml(m.os || 'Web')} • ${entry.connType}</div>
            </div>
            <span class="badge ${entry.connType.includes('LAN') ? 'lan' : 'wan'}">${entry.pingMs || '--'} ms</span>
          </div>
          ${hostModButtons}
        </div>`;
    }

    container.innerHTML = html;
  }

  /* ========================================================================
     QR GENERATOR & HTML5 CAMERA QR SCANNER (Features 3-7, 17, 184)
     ======================================================================== */
  renderQrCode(containerId, text, size = 210) {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = '';
    if (typeof window.QRCode !== 'undefined') {
      new window.QRCode(el, {
        text,
        width: size,
        height: size,
        colorDark: '#000000',
        colorLight: '#ffffff',
        correctLevel: window.QRCode.CorrectLevel.M
      });
    } else {
      el.textContent = text;
    }
  }

  showQrLobby(visible) {
    document.getElementById('qrStartupLobby')?.classList.toggle('hidden', !visible);
    document.getElementById('messagesViewport')?.classList.toggle('hidden', visible);
  }

  async startCameraQrScanner() {
    const video = document.getElementById('qrScannerVideo');
    const statusEl = document.getElementById('qrScannerStatus');
    if (!video || !navigator.mediaDevices?.getUserMedia) {
      if (statusEl) statusEl.textContent = 'Camera access unavailable in this browser.';
      return;
    }

    try {
      this.qrScannerStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }
      });
      video.srcObject = this.qrScannerStream;
      await video.play();
      if (statusEl) statusEl.textContent = 'Scanning for ZeroChat QR code...';

      const detector = 'BarcodeDetector' in window ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;

      const scanFrame = async () => {
        if (!this.qrScannerStream) return;
        if (detector && video.readyState === video.HAVE_ENOUGH_DATA) {
          try {
            const barcodes = await detector.detect(video);
            if (barcodes && barcodes.length > 0) {
              const rawVal = barcodes[0].rawValue;
              this.stopCameraQrScanner();
              this._joinRoomFromScannedString(rawVal);
              return;
            }
          } catch (_e) {}
        }
        this.qrScannerAnimId = requestAnimationFrame(scanFrame);
      };
      this.qrScannerAnimId = requestAnimationFrame(scanFrame);
    } catch (err) {
      if (statusEl) statusEl.textContent = `Camera permission denied: ${err.message}`;
    }
  }

  stopCameraQrScanner() {
    if (this.qrScannerAnimId) {
      cancelAnimationFrame(this.qrScannerAnimId);
      this.qrScannerAnimId = null;
    }
    if (this.qrScannerStream) {
      this.qrScannerStream.getTracks().forEach((t) => t.stop());
      this.qrScannerStream = null;
    }
  }

  _joinRoomFromScannedString(rawInput) {
    const str = String(rawInput || '').trim();
    if (!str) return;
    const match = str.match(/room=([A-Za-z0-9_-]+)/);
    const extractedRoomId = match ? match[1] : str.replace(/[^A-Za-z0-9_-]/g, '');
    if (!extractedRoomId) {
      this.showToast('Invalid Room QR or ID.', 'error');
      return;
    }
    document.getElementById('qrModal')?.classList.add('hidden');
    this.role = 'guest';
    this.roomId = extractedRoomId;
    history.replaceState(null, '', `#room=${this.roomId}`);
    this.startRoomSession(false);
  }

  /* ========================================================================
     COLLABORATION TOOLS: WHITEBOARD, POLLS, NOTEPAD, TO-DO, TIMER, SCREEN SHARE
     ======================================================================== */
  async toggleScreenShare() {
    if (this.localScreenStream) {
      this.localScreenStream.getTracks().forEach((t) => t.stop());
      this.localScreenStream = null;
      document.getElementById('screenShareStage')?.classList.add('hidden');
      document.getElementById('screenShareBtn')?.classList.remove('active');
      this.appendSystemEvent('Screen sharing stopped.');
      return;
    }

    try {
      this.localScreenStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: true
      });
      this._displayIncomingScreenStream(this.localScreenStream, 'You');
      document.getElementById('screenShareBtn')?.classList.add('active');

      for (const [peerId] of this.connections.entries()) {
        this.peer?.call(peerId, this.localScreenStream);
      }

      this.localScreenStream.getVideoTracks()[0].onended = () => {
        if (this.localScreenStream) this.toggleScreenShare();
      };
    } catch (err) {
      this.showToast(`Screen share cancelled: ${err.message}`, 'warn');
    }
  }

  _displayIncomingScreenStream(stream, presenterName) {
    const stage = document.getElementById('screenShareStage');
    const video = document.getElementById('remoteScreenVideo');
    const label = document.getElementById('screenShareLabel');
    if (!stage || !video) return;
    video.srcObject = stream;
    if (label) label.textContent = `🖥️ Live Screen: ${presenterName}`;
    stage.classList.remove('hidden');
  }

  async toggleWalkieTalkieRecording(start) {
    const btn = document.getElementById('walkieTalkieBtn');
    if (start) {
      if (this.mediaRecorder) return;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.recordedChunks = [];
        this.mediaRecorder = new MediaRecorder(stream);
        this.mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) this.recordedChunks.push(e.data);
        };
        this.mediaRecorder.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          const audioBlob = new Blob(this.recordedChunks, { type: 'audio/webm' });
          this.mediaRecorder = null;
          if (audioBlob.size < 400) return;

          const audioUrl = this.transferEngine.registerObjectUrl(audioBlob);
          const msgObj = {
            id: generateSafeId('VMSG', 8),
            sessionId: this.sessionId,
            type: 'voice',
            audioUrl,
            senderId: this.profile.id,
            senderName: this.profile.nickname,
            senderColor: this.profile.color,
            timestamp: Date.now(),
            reactions: {}
          };
          await this.receiveChatMessage(msgObj, true);

          // Also transfer audio blob over P2P file engine
          const voiceFile = new File([audioBlob], `VoiceNote_${Date.now()}.webm`, { type: 'audio/webm' });
          await this.transferEngine.enqueueFilesForSending([voiceFile], {
            sessionId: this.sessionId,
            senderId: this.profile.id,
            senderName: this.profile.nickname
          });
        };
        this.mediaRecorder.start();
        btn?.classList.add('active');
        this.showToast('🎙️ Recording Walkie-Talkie... Release to send', 'info');
      } catch (_e) {
        this.showToast('Microphone permission denied.', 'error');
      }
    } else if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
      btn?.classList.remove('active');
    }
  }

  _initWhiteboardCanvas() {
    const canvas = document.getElementById('whiteboardCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const getCoords = (e) => {
      const rect = canvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return {
        x: ((clientX - rect.left) / rect.width) * canvas.width,
        y: ((clientY - rect.top) / rect.height) * canvas.height
      };
    };

    const startDraw = (e) => {
      this.wbDrawing = true;
      this.wbLastPoint = getCoords(e);
    };

    const moveDraw = (e) => {
      if (!this.wbDrawing || !this.wbLastPoint) return;
      e.preventDefault();
      const pt = getCoords(e);
      const color = this.wbTool === 'eraser' ? '#000000' : document.getElementById('wbColorPicker').value;
      const size = this.wbTool === 'eraser' ? 24 : Number(document.getElementById('wbBrushSize').value || 4);
      const stroke = { x0: this.wbLastPoint.x, y0: this.wbLastPoint.y, x1: pt.x, y1: pt.y, color, size };
      this._drawWhiteboardStroke(stroke, true);
      this.wbLastPoint = pt;
    };

    const endDraw = () => {
      this.wbDrawing = false;
      this.wbLastPoint = null;
    };

    canvas.addEventListener('mousedown', startDraw);
    canvas.addEventListener('mousemove', moveDraw);
    window.addEventListener('mouseup', endDraw);
    canvas.addEventListener('touchstart', startDraw, { passive: false });
    canvas.addEventListener('touchmove', moveDraw, { passive: false });
    canvas.addEventListener('touchend', endDraw);
  }

  _drawWhiteboardStroke(stroke, broadcast = false) {
    const canvas = document.getElementById('whiteboardCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.size;
    ctx.beginPath();
    ctx.moveTo(stroke.x0, stroke.y0);
    ctx.lineTo(stroke.x1, stroke.y1);
    ctx.stroke();

    if (broadcast) {
      this._transmitPacket({ type: 'wb-stroke', stroke });
    }
  }

  _clearWhiteboardCanvas(broadcast = false) {
    const canvas = document.getElementById('whiteboardCanvas');
    if (!canvas) return;
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    if (broadcast) {
      this._transmitPacket({ type: 'wb-clear' });
    }
  }

  openCollaborationTool(toolName) {
    if (toolName === 'whiteboard') {
      document.getElementById('whiteboardModal')?.classList.remove('hidden');
      return;
    }

    const modal = document.getElementById('dynamicToolModal');
    const titleEl = document.getElementById('dynamicToolTitle');
    const bodyEl = document.getElementById('dynamicToolBody');
    const footerEl = document.getElementById('dynamicToolFooter');
    if (!modal || !bodyEl) return;
    footerEl.classList.add('hidden');
    footerEl.innerHTML = '';

    if (toolName === 'poll') {
      titleEl.textContent = '📊 Create Live Group Poll';
      bodyEl.innerHTML = `
        <input type="text" id="pollQuestionInput" class="search-input" style="padding-left:12px;" placeholder="Ask a question..." />
        <input type="text" id="pollOpt1" class="search-input" style="padding-left:12px;" placeholder="Option 1" />
        <input type="text" id="pollOpt2" class="search-input" style="padding-left:12px;" placeholder="Option 2" />
        <input type="text" id="pollOpt3" class="search-input" style="padding-left:12px;" placeholder="Option 3 (optional)" />
        <button type="button" id="publishPollBtn" class="btn btn-primary">Publish Live Poll</button>`;
      bodyEl.querySelector('#publishPollBtn').onclick = async () => {
        const q = bodyEl.querySelector('#pollQuestionInput').value.trim();
        const opts = [
          bodyEl.querySelector('#pollOpt1').value.trim(),
          bodyEl.querySelector('#pollOpt2').value.trim(),
          bodyEl.querySelector('#pollOpt3').value.trim()
        ].filter(Boolean);
        if (!q || opts.length < 2) return this.showToast('Enter a question and at least 2 options.', 'warn');
        const pollMsg = {
          id: generateSafeId('POLL', 8),
          sessionId: this.sessionId,
          type: 'poll',
          question: q,
          options: opts.map((label) => ({ label, votes: [] })),
          senderId: this.profile.id,
          senderName: this.profile.nickname,
          timestamp: Date.now(),
          reactions: {}
        };
        modal.classList.add('hidden');
        await this.receiveChatMessage(pollMsg, true);
        await this._transmitPacket({ type: 'chat-msg', message: pollMsg });
      };
    } else if (toolName === 'notepad') {
      titleEl.textContent = '📝 Shared Live Collaborative Notepad';
      bodyEl.innerHTML = `<textarea id="liveNotepadTextarea" style="width:100%;height:260px;background:var(--bg-surface-2);color:var(--text-primary);border:1px solid var(--border-subtle);border-radius:10px;padding:12px;font-family:var(--font-mono);">${this.crypto.escapeHtml(this.sharedNotepadText)}</textarea>`;
      bodyEl.querySelector('#liveNotepadTextarea').oninput = (e) => {
        this.sharedNotepadText = e.target.value;
        this._transmitPacket({ type: 'notepad-sync', text: this.sharedNotepadText });
      };
    } else if (toolName === 'todo') {
      titleEl.textContent = '✅ Shared Group To-Do Checklist';
      bodyEl.innerHTML = `
        <div style="display:flex;gap:6px;">
          <input type="text" id="newTodoInput" class="search-input" style="padding-left:12px;" placeholder="Add shared task..." />
          <button type="button" id="addTodoBtn" class="btn btn-primary">Add</button>
        </div>
        <div id="sharedTodosContainer" style="display:flex;flex-direction:column;gap:6px;"></div>`;
      this._renderSharedTodosInModal();
      bodyEl.querySelector('#addTodoBtn').onclick = () => {
        const val = bodyEl.querySelector('#newTodoInput').value.trim();
        if (!val) return;
        this.sharedTodos.push({ id: generateSafeId('TD', 5), text: val, done: false });
        bodyEl.querySelector('#newTodoInput').value = '';
        this._renderSharedTodosInModal();
        this._transmitPacket({ type: 'todo-sync', todos: this.sharedTodos });
      };
    } else if (toolName === 'pomodoro') {
      titleEl.textContent = '⏱️ Synchronized Group Pomodoro Timer';
      bodyEl.innerHTML = `
        <div id="pomodoroDisplay" style="font-size:2.4rem;font-family:var(--font-mono);font-weight:800;text-align:center;color:var(--accent);">25:00</div>
        <div style="display:flex;gap:8px;justify-content:center;">
          <button type="button" id="pomoStartBtn" class="btn btn-primary">Start 25m</button>
          <button type="button" id="pomoBreakBtn" class="btn">Break 5m</button>
          <button type="button" id="pomoStopBtn" class="btn btn-danger">Stop</button>
        </div>`;
      bodyEl.querySelector('#pomoStartBtn').onclick = () => this._startSyncedPomodoro(1500);
      bodyEl.querySelector('#pomoBreakBtn').onclick = () => this._startSyncedPomodoro(300);
      bodyEl.querySelector('#pomoStopBtn').onclick = () => this._startSyncedPomodoro(0);
    } else if (toolName === 'splitbill') {
      titleEl.textContent = '💸 Group Expense Splitter';
      bodyEl.innerHTML = `
        <input type="text" id="sbDesc" class="search-input" style="padding-left:12px;" placeholder="Expense description (e.g. Dinner, Cab)" />
        <input type="number" id="sbAmount" class="search-input" style="padding-left:12px;" placeholder="Total Amount" />
        <input type="number" id="sbPeople" class="search-input" style="padding-left:12px;" value="${1 + this.connections.size}" min="1" />
        <button type="button" id="sbShareBtn" class="btn btn-primary">Calculate & Post in Chat</button>`;
      bodyEl.querySelector('#sbShareBtn').onclick = async () => {
        const desc = bodyEl.querySelector('#sbDesc').value.trim() || 'Shared Expense';
        const amt = Number(bodyEl.querySelector('#sbAmount').value || 0);
        const ppl = Math.max(1, Number(bodyEl.querySelector('#sbPeople').value || 1));
        const perPerson = (amt / ppl).toFixed(2);
        modal.classList.add('hidden');
        document.getElementById('messageInput').value = `💸 **Split Bill (${desc}):** Total **${amt}** ÷ ${ppl} peers = **${perPerson} each**`;
        await this.sendUserMessage();
      };
    } else if (toolName === 'dice') {
      titleEl.textContent = '🎲 Verifiable Dice & Coin';
      bodyEl.innerHTML = `
        <div style="display:flex;gap:10px;justify-content:center;">
          <button type="button" id="toolRollBtn" class="btn btn-primary">Roll D6 Dice</button>
          <button type="button" id="toolFlipBtn" class="btn">Flip Coin</button>
        </div>`;
      bodyEl.querySelector('#toolRollBtn').onclick = () => {
        modal.classList.add('hidden');
        this._handleSlashCommand('/roll');
      };
      bodyEl.querySelector('#toolFlipBtn').onclick = () => {
        modal.classList.add('hidden');
        this._handleSlashCommand('/flip');
      };
    } else if (toolName === 'location') {
      titleEl.textContent = '📍 Share GPS Location Pin';
      bodyEl.innerHTML = `<p style="font-size:0.84rem;color:var(--text-secondary);">Share your current coordinates as an OpenStreetMap link in chat.</p>
        <button type="button" id="sendGpsBtn" class="btn btn-primary">Share My Location</button>`;
      bodyEl.querySelector('#sendGpsBtn').onclick = () => {
        navigator.geolocation?.getCurrentPosition(
          async (pos) => {
            const { latitude, longitude } = pos.coords;
            modal.classList.add('hidden');
            document.getElementById('messageInput').value = `📍 **Location Pin:** https://www.openstreetmap.org/?mlat=${latitude.toFixed(5)}&mlon=${longitude.toFixed(5)}#map=16/${latitude.toFixed(5)}/${longitude.toFixed(5)}`;
            await this.sendUserMessage();
          },
          (err) => this.showToast(`Location error: ${err.message}`, 'error')
        );
      };
    } else if (toolName === 'qrgen') {
      titleEl.textContent = '🔲 Instant QR Code Generator';
      bodyEl.innerHTML = `
        <input type="text" id="customQrText" class="search-input" style="padding-left:12px;" placeholder="Enter Wi-Fi password, URL, or note..." />
        <div id="customQrPreview" class="qr-frame" style="align-self:center;min-height:180px;min-width:180px;"></div>`;
      bodyEl.querySelector('#customQrText').oninput = (e) => {
        this.renderQrCode('customQrPreview', e.target.value || 'ZeroChat', 180);
      };
      this.renderQrCode('customQrPreview', 'ZeroChat', 180);
    } else if (toolName === 'devutil') {
      titleEl.textContent = '🧩 Base64 & JSON Formatter';
      bodyEl.innerHTML = `
        <textarea id="devUtilInput" rows="5" style="width:100%;background:var(--bg-surface-2);color:var(--text-primary);border:1px solid var(--border-subtle);border-radius:8px;padding:10px;font-family:var(--font-mono);" placeholder="Paste JSON or text..."></textarea>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" id="fmtJsonBtn" class="btn btn-primary">Format JSON</button>
          <button type="button" id="b64EncBtn" class="btn">Base64 Encode</button>
          <button type="button" id="b64DecBtn" class="btn">Base64 Decode</button>
        </div>`;
      const ta = bodyEl.querySelector('#devUtilInput');
      bodyEl.querySelector('#fmtJsonBtn').onclick = () => {
        try { ta.value = JSON.stringify(JSON.parse(ta.value), null, 2); } catch (e) { this.showToast(e.message, 'error'); }
      };
      bodyEl.querySelector('#b64EncBtn').onclick = () => { ta.value = btoa(unescape(encodeURIComponent(ta.value))); };
      bodyEl.querySelector('#b64DecBtn').onclick = () => {
        try { ta.value = decodeURIComponent(escape(atob(ta.value))); } catch (e) { this.showToast('Invalid Base64', 'error'); }
      };
    } else if (toolName === 'passgen') {
      titleEl.textContent = '🔑 Cryptographic Password Generator';
      const initialPass = this.crypto.generateStrongPassword(20, true);
      bodyEl.innerHTML = `
        <div id="genPassOut" class="qr-room-code selectable">${initialPass}</div>
        <div style="display:flex;gap:8px;">
          <button type="button" id="regenPassBtn" class="btn btn-primary">Regenerate</button>
          <button type="button" id="copyPassBtn" class="btn">Copy</button>
        </div>`;
      bodyEl.querySelector('#regenPassBtn').onclick = () => {
        bodyEl.querySelector('#genPassOut').textContent = this.crypto.generateStrongPassword(20, true);
      };
      bodyEl.querySelector('#copyPassBtn').onclick = () => {
        this.copyWithAutoClear(bodyEl.querySelector('#genPassOut').textContent);
      };
    } else if (toolName === 'voicecall') {
      titleEl.textContent = '🎙️ P2P Live Voice Room';
      bodyEl.innerHTML = `<p style="font-size:0.84rem;color:var(--text-secondary);">Stream live bidirectional WebRTC audio to connected peers.</p>
        <button type="button" id="toggleVoiceCallBtn" class="btn btn-primary">${this.localVoiceStream ? 'End Voice Stream' : 'Start Microphone Stream'}</button>`;
      bodyEl.querySelector('#toggleVoiceCallBtn').onclick = async () => {
        if (this.localVoiceStream) {
          this.localVoiceStream.getTracks().forEach((t) => t.stop());
          this.localVoiceStream = null;
          this.showToast('Voice stream ended.', 'info');
        } else {
          this.localVoiceStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          for (const [peerId] of this.connections.entries()) {
            this.peer?.call(peerId, this.localVoiceStream);
          }
          this.showToast('Live P2P microphone stream active.', 'success');
        }
        modal.classList.add('hidden');
      };
    }

    modal.classList.remove('hidden');
  }

  /* ========================================================================
     SETTINGS, THEMES, E2EE PASSWORD, PIN LOCK & BACKUPS MODAL
     ======================================================================== */
  openSettingsModal() {
    const modal = document.getElementById('settingsModal');
    const body = document.getElementById('settingsModalBody');
    if (!modal || !body) return;

    const themeOptions = ZEROCHAT_CONFIG.THEMES.map(
      (t) => `<option value="${t.id}" ${this.prefs.theme === t.id ? 'selected' : ''}>${t.name}</option>`
    ).join('');

    const retentionOptions = ZEROCHAT_CONFIG.STORAGE.RETENTION_OPTIONS.map(
      (d) => `<option value="${d}" ${Number(this.prefs.retentionDays) === d ? 'selected' : ''}>${d === 0 ? 'Never Auto-Delete' : `${d} Days`}</option>`
    ).join('');

    body.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;">
        <div>
          <label style="font-size:0.78rem;color:var(--text-secondary);">Color & AMOLED Theme</label>
          <select id="setThemeSelect" class="btn" style="width:100%;margin-top:4px;">${themeOptions}</select>
        </div>
        <div>
          <label style="font-size:0.78rem;color:var(--text-secondary);">Bubble Style</label>
          <select id="setBubbleSelect" class="btn" style="width:100%;margin-top:4px;">
            <option value="modern" ${this.prefs.bubbleStyle === 'modern' ? 'selected' : ''}>Modern Rounded</option>
            <option value="terminal" ${this.prefs.bubbleStyle === 'terminal' ? 'selected' : ''}>Sharp Terminal</option>
            <option value="irc" ${this.prefs.bubbleStyle === 'irc' ? 'selected' : ''}>Compact IRC</option>
            <option value="classic" ${this.prefs.bubbleStyle === 'classic' ? 'selected' : ''}>Classic Chat</option>
          </select>
        </div>
        <div>
          <label style="font-size:0.78rem;color:var(--text-secondary);">Language / भाषा</label>
          <select id="setLangSelect" class="btn" style="width:100%;margin-top:4px;">
            <option value="en" ${this.prefs.language === 'en' ? 'selected' : ''}>English</option>
            <option value="hi" ${this.prefs.language === 'hi' ? 'selected' : ''}>हिन्दी / Hinglish</option>
          </select>
        </div>
        <div>
          <label style="font-size:0.78rem;color:var(--text-secondary);">Auto-Delete History After</label>
          <select id="setRetentionSelect" class="btn" style="width:100%;margin-top:4px;">${retentionOptions}</select>
        </div>
      </div>

      <div class="glass" style="padding:12px;border-radius:12px;display:flex;flex-direction:column;gap:8px;">
        <strong>🔐 End-to-End Room Encryption (AES-256-GCM)</strong>
        <div style="display:flex;gap:8px;">
          <input type="password" id="setRoomE2eePass" class="search-input" style="padding-left:12px;" placeholder="Shared secret room password (leave blank to disable)..." />
          <button type="button" id="applyE2eePassBtn" class="btn btn-primary">Apply E2EE</button>
        </div>
      </div>

      <div class="glass" style="padding:12px;border-radius:12px;display:flex;flex-direction:column;gap:8px;">
        <strong>🛡️ 4-Digit App PIN Lock & Decoy PIN</strong>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <input type="password" id="setRealPinInput" maxlength="4" pattern="[0-9]*" class="search-input" style="padding-left:12px;max-width:160px;" placeholder="Real 4-digit PIN" />
          <input type="password" id="setDecoyPinInput" maxlength="4" pattern="[0-9]*" class="search-input" style="padding-left:12px;max-width:160px;" placeholder="Decoy PIN (opt)" />
          <button type="button" id="savePinLockBtn" class="btn btn-primary">Save PIN</button>
          <button type="button" id="clearPinLockBtn" class="btn">Disable PIN</button>
        </div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;font-size:0.82rem;">
        <label><input type="checkbox" id="chkSound" ${this.prefs.soundEnabled ? 'checked' : ''} /> Web Audio Sound Effects</label>
        <label><input type="checkbox" id="chkAutoDl" ${this.prefs.autoDownloadEnabled ? 'checked' : ''} /> Auto-Download Files (≤25MB)</label>
        <label><input type="checkbox" id="chkImgComp" ${this.prefs.imageCompressDefault ? 'checked' : ''} /> Compress Sent Images</label>
        <label><input type="checkbox" id="chkBwSaver" ${this.prefs.bandwidthSaver ? 'checked' : ''} /> Bandwidth Saver (32KB chunks)</label>
        <label><input type="checkbox" id="chkPerfSaver" ${this.prefs.performanceSaver ? 'checked' : ''} /> Battery / Blur Saver Mode</label>
        <label><input type="checkbox" id="chkBlurPrev" ${this.prefs.blurPreviewMode ? 'checked' : ''} /> Blur Sensitive Previews</label>
        <label><input type="checkbox" id="chkAutoClip" ${this.prefs.autoClearClipboard ? 'checked' : ''} /> Auto-Clear Clipboard (30s)</label>
        <label><input type="checkbox" id="chk24h" ${this.prefs.use24HourClock ? 'checked' : ''} /> 24-Hour Clock</label>
      </div>

      <div style="display:flex;flex-wrap:wrap;gap:8px;">
        <button type="button" id="exportTxtBtn" class="btn">Export .TXT</button>
        <button type="button" id="exportJsonBtn" class="btn">Backup .JSON</button>
        <label class="btn" style="cursor:pointer;">Restore .JSON <input type="file" id="importJsonInput" accept=".json" class="hidden" /></label>
        <button type="button" id="exportPrintHtmlBtn" class="btn">Print / PDF View</button>
        <button type="button" id="nukeAllDataBtn" class="btn btn-danger">🔥 Burn / Nuke All Data</button>
      </div>
    `;

    body.querySelector('#setThemeSelect').onchange = (e) => {
      this.prefs.theme = e.target.value;
      const found = ZEROCHAT_CONFIG.THEMES.find((t) => t.id === e.target.value);
      if (found) this.prefs.accentColor = found.accent;
      this._savePreferences();
    };
    body.querySelector('#setBubbleSelect').onchange = (e) => { this.prefs.bubbleStyle = e.target.value; this._savePreferences(); };
    body.querySelector('#setLangSelect').onchange = (e) => { this.prefs.language = e.target.value; this._savePreferences(); };
    body.querySelector('#setRetentionSelect').onchange = (e) => {
      this.prefs.retentionDays = Number(e.target.value);
      this._savePreferences();
      this.updateStorageQuotaMeter();
    };

    body.querySelector('#applyE2eePassBtn').onclick = async () => {
      const pass = body.querySelector('#setRoomE2eePass').value;
      const active = await this.crypto.setRoomPassword(pass, this.roomId);
      document.getElementById('e2eeBadge')?.classList.toggle('hidden', !active);
      this.showToast(active ? 'AES-256-GCM Room Encryption Enabled!' : 'Room E2EE Disabled.', active ? 'success' : 'info');
    };

    body.querySelector('#savePinLockBtn').onclick = async () => {
      const realPin = body.querySelector('#setRealPinInput').value.trim();
      const decoyPin = body.querySelector('#setDecoyPinInput').value.trim();
      if (!/^\d{4}$/.test(realPin)) return this.showToast('Enter a valid 4-digit PIN.', 'warn');
      const salt = this.crypto.generateRandomSalt();
      const realHash = await this.crypto.hashPin(realPin, salt);
      const decoyHash = /^\d{4}$/.test(decoyPin) ? await this.crypto.hashPin(decoyPin, salt) : '';
      localStorage.setItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}pin`, JSON.stringify({ salt, realHash, decoyHash }));
      this.showToast('4-Digit App PIN Lock saved!', 'success');
    };

    body.querySelector('#clearPinLockBtn').onclick = () => {
      localStorage.removeItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}pin`);
      this.showToast('App PIN Lock removed.', 'info');
    };

    const bindChk = (id, key) => {
      body.querySelector(id).onchange = (e) => {
        this.prefs[key] = e.target.checked;
        this._savePreferences();
      };
    };
    bindChk('#chkSound', 'soundEnabled');
    bindChk('#chkAutoDl', 'autoDownloadEnabled');
    bindChk('#chkImgComp', 'imageCompressDefault');
    bindChk('#chkBwSaver', 'bandwidthSaver');
    bindChk('#chkPerfSaver', 'performanceSaver');
    bindChk('#chkBlurPrev', 'blurPreviewMode');
    bindChk('#chkAutoClip', 'autoClearClipboard');
    bindChk('#chk24h', 'use24HourClock');

    body.querySelector('#exportTxtBtn').onclick = async () => {
      const txt = await this.db.exportAsText();
      this._triggerBlobDownload(new Blob([txt], { type: 'text/plain' }), `ZeroChat_${Date.now()}.txt`);
    };
    body.querySelector('#exportJsonBtn').onclick = async () => {
      const json = await this.db.exportFullBackupJson();
      this._triggerBlobDownload(new Blob([json], { type: 'application/json' }), `ZeroChat_Backup_${Date.now()}.json`);
    };
    body.querySelector('#importJsonInput').onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const res = await this.db.importBackupJson(await file.text());
      await this.refreshSessionsSidebar();
      this.showToast(`Restored ${res.sessionsRestored} sessions & ${res.messagesRestored} messages!`, 'success');
    };
    body.querySelector('#exportPrintHtmlBtn').onclick = async () => {
      const html = await this.db.exportAsPrintableHtml(this.sessionId);
      const win = window.open('', '_blank');
      if (win) { win.document.write(html); win.document.close(); win.print(); }
    };
    body.querySelector('#nukeAllDataBtn').onclick = async () => {
      if (!confirm('PERMANENTLY WIPE ALL local chats, files, settings, and caches?')) return;
      await this.db.nukeAllData();
      location.reload();
    };

    modal.classList.remove('hidden');
  }

  /* ========================================================================
     EVENT LISTENERS, SHORTCUTS, DRAG-DROP & HELPERS
     ======================================================================== */
  bindAllEvents() {
    // Sidebar & Drawer Toggles
    document.getElementById('toggleLeftSidebarBtn').onclick = () => {
      if (window.innerWidth <= 1024) {
        document.getElementById('sidebarLeft').classList.toggle('mobile-open');
        document.getElementById('mobileBackdrop').classList.toggle('active');
      } else {
        document.getElementById('appShell').classList.toggle('left-collapsed');
      }
    };
    document.getElementById('toggleRightSidebarBtn').onclick = () => {
      if (window.innerWidth <= 1024) {
        document.getElementById('sidebarRight').classList.toggle('mobile-open');
        document.getElementById('mobileBackdrop').classList.toggle('active');
      } else {
        document.getElementById('appShell').classList.toggle('right-collapsed');
      }
    };
    document.getElementById('mobileBackdrop').onclick = () => {
      document.getElementById('sidebarLeft').classList.remove('mobile-open');
      document.getElementById('sidebarRight').classList.remove('mobile-open');
      document.getElementById('mobileBackdrop').classList.remove('active');
    };

    // Resizable Left Sidebar (Feature 175)
    const resizer = document.getElementById('leftSidebarResizer');
    resizer?.addEventListener('mousedown', (e) => {
      e.preventDefault();
      resizer.classList.add('resizing');
      const onMove = (ev) => {
        const w = Math.max(220, Math.min(440, ev.clientX));
        document.documentElement.style.setProperty('--sidebar-left-width', `${w}px`);
      };
      const onUp = () => {
        resizer.classList.remove('resizing');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    // New Chat & Incognito
    document.getElementById('newChatBtn').onclick = () => {
      this.role = 'host';
      this.roomId = generateSafeId('ZC', 6);
      history.replaceState(null, '', `#room=${this.roomId}`);
      this.startRoomSession(true);
    };

    document.getElementById('toggleIncognitoBtn').onclick = () => {
      this.prefs.incognitoMode = !this.prefs.incognitoMode;
      this.db.setIncognitoMode(this.prefs.incognitoMode);
      this._savePreferences();
      this.showToast(
        this.prefs.incognitoMode ? 'Incognito RAM-only mode enabled.' : 'Standard IndexedDB persistence enabled.',
        'info'
      );
    };

    // QR Lobby & Modal Controls
    const shareRoomHandler = async () => {
      const url = `${window.location.origin}${window.location.pathname}#room=${this.roomId}`;
      if (navigator.share) {
        try { await navigator.share({ title: 'Join ZeroChat P2P Room', url }); return; } catch (_e) {}
      }
      this.copyWithAutoClear(url);
    };
    document.getElementById('lobbyCopyLinkBtn').onclick = () =>
      this.copyWithAutoClear(`${window.location.origin}${window.location.pathname}#room=${this.roomId}`);
    document.getElementById('modalCopyLinkBtn').onclick = () =>
      this.copyWithAutoClear(`${window.location.origin}${window.location.pathname}#room=${this.roomId}`);
    document.getElementById('lobbyShareBtn').onclick = shareRoomHandler;
    document.getElementById('lobbySkipToChatBtn').onclick = () => this.showQrLobby(false);

    document.getElementById('cornerQrShareBtn').onclick = () => {
      document.getElementById('qrModal').classList.remove('hidden');
      document.getElementById('modalQrDisplayPane').classList.remove('hidden');
      document.getElementById('modalQrScannerPane').classList.add('hidden');
    };
    document.getElementById('lobbyScanCameraBtn').onclick = () => {
      document.getElementById('qrModal').classList.remove('hidden');
      document.getElementById('modalQrDisplayPane').classList.add('hidden');
      document.getElementById('modalQrScannerPane').classList.remove('hidden');
      this.startCameraQrScanner();
    };
    document.getElementById('tabShowQrBtn').onclick = () => {
      this.stopCameraQrScanner();
      document.getElementById('modalQrDisplayPane').classList.remove('hidden');
      document.getElementById('modalQrScannerPane').classList.add('hidden');
    };
    document.getElementById('tabScanQrBtn').onclick = () => {
      document.getElementById('modalQrDisplayPane').classList.add('hidden');
      document.getElementById('modalQrScannerPane').classList.remove('hidden');
      this.startCameraQrScanner();
    };
    document.getElementById('manualRoomJoinBtn').onclick = () =>
      this._joinRoomFromScannedString(document.getElementById('manualRoomJoinInput').value);

    document.getElementById('modalDownloadQrBtn').onclick = () => {
      const canvas = document.querySelector('#modalQrCanvas canvas');
      if (canvas) {
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = `ZeroChat_${this.roomId}_QR.png`;
        a.click();
      }
    };
    document.getElementById('modalHighContrastQrBtn').onclick = () =>
      document.getElementById('modalQrFrame').classList.toggle('high-contrast-qr');

    // Close Modal Buttons
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-close-modal');
        if (id === 'qrModal') this.stopCameraQrScanner();
        document.getElementById(id)?.classList.add('hidden');
      };
    });

    // Composer, Attach Files, Paste Files & Walkie-Talkie
    const msgInput = document.getElementById('messageInput');
    document.getElementById('sendMessageBtn').onclick = () => this.sendUserMessage();
    msgInput.addEventListener('keydown', (e) => {
      if (this.prefs.sendOnEnter && e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendUserMessage();
      }
    });
    msgInput.addEventListener('input', () => {
      this._updateCharCounter();
      this.db.saveSessionDraft(this.sessionId, msgInput.value);
      if (Date.now() - this.lastTypingSentAt > 1800) {
        this.lastTypingSentAt = Date.now();
        this.broadcastOrSend(null, {
          type: 'typing',
          senderId: this.profile.id,
          senderName: this.profile.nickname,
          isTyping: msgInput.value.length > 0
        });
      }
    });

    // Clipboard Paste Files (Feature 45)
    msgInput.addEventListener('paste', async (e) => {
      const files = Array.from(e.clipboardData?.files || []);
      if (files.length > 0) {
        e.preventDefault();
        await this.transferEngine.enqueueFilesForSending(files, {
          sessionId: this.sessionId,
          senderId: this.profile.id,
          senderName: this.profile.nickname,
          compressImages: this.prefs.imageCompressDefault,
          viewOnce: this.viewOnceNext
        });
      }
    });

    document.getElementById('attachFileBtn').onclick = () => document.getElementById('filePickerInput').click();
    document.getElementById('filePickerInput').onchange = async (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length > 0) {
        await this.transferEngine.enqueueFilesForSending(files, {
          sessionId: this.sessionId,
          senderId: this.profile.id,
          senderName: this.profile.nickname,
          compressImages: this.prefs.imageCompressDefault,
          viewOnce: this.viewOnceNext
        });
        e.target.value = '';
      }
    };

    document.getElementById('viewOnceToggleBtn').onclick = (e) => {
      this.viewOnceNext = !this.viewOnceNext;
      e.currentTarget.classList.toggle('active', this.viewOnceNext);
      this.showToast(this.viewOnceNext ? '🔥 Next message/file set to View-Once (1x)' : 'View-Once disabled', 'info');
    };

    // Walkie-Talkie Hold to Record
    const wtBtn = document.getElementById('walkieTalkieBtn');
    wtBtn.addEventListener('mousedown', () => this.toggleWalkieTalkieRecording(true));
    wtBtn.addEventListener('mouseup', () => this.toggleWalkieTalkieRecording(false));
    wtBtn.addEventListener('touchstart', (e) => { e.preventDefault(); this.toggleWalkieTalkieRecording(true); });
    wtBtn.addEventListener('touchend', () => this.toggleWalkieTalkieRecording(false));

    // Universal Clipboard Sync Bar (Feature 85)
    const cbInput = document.getElementById('universalClipboardInput');
    cbInput.addEventListener('input', () => {
      this._transmitPacket({
        type: 'clipboard-sync',
        senderName: this.profile.nickname,
        text: cbInput.value
      });
    });
    document.getElementById('copySyncedClipboardBtn').onclick = () => this.copyWithAutoClear(cbInput.value);

    // Drag & Drop Full-Window Overlay (Features 44, 63)
    const dropOverlay = document.getElementById('dropOverlay');
    window.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropOverlay?.classList.remove('hidden');
    });
    window.addEventListener('dragleave', (e) => {
      if (e.relatedTarget === null) dropOverlay?.classList.add('hidden');
    });
    window.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropOverlay?.classList.add('hidden');
      const files = e.dataTransfer?.items
        ? await this.transferEngine.extractDroppedFiles(e.dataTransfer.items)
        : Array.from(e.dataTransfer?.files || []);
      if (files.length > 0) {
        await this.transferEngine.enqueueFilesForSending(files, {
          sessionId: this.sessionId,
          senderId: this.profile.id,
          senderName: this.profile.nickname,
          compressImages: this.prefs.imageCompressDefault,
          viewOnce: this.viewOnceNext
        });
      }
    });

    // Right Sidebar Tabs & Collaboration Tiles
    document.querySelectorAll('[data-right-tab]').forEach((tab) => {
      tab.onclick = () => {
        document.querySelectorAll('[data-right-tab]').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        const target = tab.getAttribute('data-right-tab');
        document.getElementById('rightTabPeers').classList.toggle('hidden', target !== 'peers');
        document.getElementById('rightTabTools').classList.toggle('hidden', target !== 'tools');
        document.getElementById('rightTabVault').classList.toggle('hidden', target !== 'vault');
        if (target === 'vault') this.refreshVaultTab();
      };
    });

    document.getElementById('openVaultQuickBtn').onclick = () => {
      document.querySelector('[data-right-tab="vault"]')?.click();
      if (window.innerWidth <= 1024) {
        document.getElementById('sidebarRight').classList.add('mobile-open');
        document.getElementById('mobileBackdrop').classList.add('active');
      }
    };

    document.querySelectorAll('[data-tool]').forEach((tile) => {
      tile.onclick = () => this.openCollaborationTool(tile.getAttribute('data-tool'));
    });

    // Download All Vault Files as .ZIP (Feature 58)
    document.getElementById('downloadAllZipBtn').onclick = async () => {
      try {
        const files = await this.db.getAllVaultFiles();
        const zipBlob = await this.transferEngine.buildZipArchive(files);
        this._triggerBlobDownload(zipBlob, `ZeroChat_Vault_${Date.now()}.zip`);
      } catch (err) {
        this.showToast(err.message, 'warn');
      }
    };

    // Screen Share, Whiteboard, Settings & Host Moderation
    document.getElementById('screenShareBtn').onclick = () => this.toggleScreenShare();
    document.getElementById('stopScreenShareBtn').onclick = () => this.toggleScreenShare();
    document.getElementById('pipScreenBtn').onclick = () => {
      document.getElementById('remoteScreenVideo')?.requestPictureInPicture?.().catch(() => {});
    };

    this._initWhiteboardCanvas();
    document.getElementById('openWhiteboardBtn').onclick = () =>
      document.getElementById('whiteboardModal').classList.remove('hidden');
    document.getElementById('wbEraserBtn').onclick = (e) => {
      this.wbTool = this.wbTool === 'eraser' ? 'pen' : 'eraser';
      e.currentTarget.classList.toggle('active', this.wbTool === 'eraser');
    };
    document.getElementById('wbClearBtn').onclick = () => this._clearWhiteboardCanvas(true);
    document.getElementById('wbExportPngBtn').onclick = () => {
      const c = document.getElementById('whiteboardCanvas');
      const a = document.createElement('a');
      a.href = c.toDataURL('image/png');
      a.download = `ZeroChat_Whiteboard_${Date.now()}.png`;
      a.click();
    };

    document.getElementById('openSettingsBtn').onclick = () => this.openSettingsModal();
    document.getElementById('resetSettingsBtn').onclick = () => {
      this.prefs = { ...ZEROCHAT_CONFIG.DEFAULT_PREFS };
      this._savePreferences();
      this.openSettingsModal();
      this.showToast('Preferences reset to default.', 'info');
    };

    document.getElementById('roomLockToggleBtn').onclick = () => {
      this.roomLocked = !this.roomLocked;
      document.getElementById('roomLockBtnLabel').textContent = this.roomLocked ? 'Unlock Room' : 'Lock Room';
      this.showToast(this.roomLocked ? 'Room locked against new joins.' : 'Room unlocked.', 'info');
    };
    document.getElementById('knockToJoinCheck').onchange = (e) => { this.knockToJoin = e.target.checked; };
    document.getElementById('slowModeCheck').onchange = (e) => {
      this.slowMode = e.target.checked;
      this._transmitPacket({ type: 'room-meta-update', slowMode: this.slowMode });
    };
    document.getElementById('readOnlyRoomCheck').onchange = (e) => {
      this.readOnlyRoom = e.target.checked;
      this._transmitPacket({ type: 'room-meta-update', readOnlyRoom: this.readOnlyRoom });
    };

    document.getElementById('leaveAndWipeBtn').onclick = async () => {
      await this.db.deleteSession(this.sessionId);
      this._cleanupPeerInstance();
      location.hash = '#new';
      location.reload();
    };

    // Edit Profile Nickname & Status
    document.getElementById('editProfileTrigger').onclick = () => {
      const nextNick = prompt('Enter your Nickname:', this.profile.nickname);
      if (nextNick && nextNick.trim()) {
        this.profile.nickname = nextNick.trim().slice(0, 28);
        this._saveProfile();
      }
    };

    // In-Chat Search & Global Search
    document.getElementById('chatFilterToggleBtn').onclick = () =>
      document.getElementById('inChatSearchBar').classList.toggle('hidden');
    document.getElementById('closeInChatSearchBtn').onclick = () =>
      document.getElementById('inChatSearchBar').classList.add('hidden');
    document.getElementById('inChatSearchInput').oninput = () => this.renderMessagesFeed();
    document.getElementById('inChatFilterSelect').onchange = () => this.renderMessagesFeed();
    document.getElementById('cancelReplyBtn').onclick = () => {
      this.replyToMsg = null;
      document.getElementById('replyPreviewStrip').classList.add('hidden');
    };

    // Emoji Picker Toggle
    document.getElementById('emojiPickerToggleBtn').onclick = () =>
      document.getElementById('emojiPickerPopover').classList.toggle('hidden');

    // Delegated Clicks inside Message Viewport, Sessions List, Peers & Transfer Queue
    document.getElementById('messagesViewport').addEventListener('click', (e) => this._handleMessageViewportClick(e));
    document.getElementById('sessionsList').addEventListener('click', (e) => this._handleSessionListClick(e));
    document.getElementById('peersListContainer').addEventListener('click', (e) => this._handlePeersListClick(e));
    document.getElementById('transferQueuePanel').addEventListener('click', (e) => {
      const pauseId = e.target.getAttribute('data-tr-pause');
      const resumeId = e.target.getAttribute('data-tr-resume');
      const cancelId = e.target.getAttribute('data-tr-cancel');
      const retryId = e.target.getAttribute('data-tr-retry');
      if (pauseId) this.transferEngine.pauseTransfer(pauseId);
      if (resumeId) this.transferEngine.resumeTransfer(resumeId);
      if (cancelId) this.transferEngine.cancelTransfer(cancelId);
      if (retryId) this.transferEngine.retryTransfer(retryId);
    });

    // Keyboard Shortcuts: Ctrl+K, Ctrl+N, Esc Twice Panic Cover (Features 124, 162)
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        document.getElementById('inChatSearchBar').classList.remove('hidden');
        document.getElementById('inChatSearchInput').focus();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        document.getElementById('newChatBtn').click();
      } else if (e.key === 'Escape') {
        const now = Date.now();
        if (now - this.lastEscAt < 450) {
          document.getElementById('panicDisguiseScreen').classList.remove('hidden');
        }
        this.lastEscAt = now;
      }
    });
    document.getElementById('exitPanicBtn').onclick = () =>
      document.getElementById('panicDisguiseScreen').classList.add('hidden');
  }

  async _handleMessageViewportClick(e) {
    // Copy code button
    if (e.target.classList.contains('copy-code-btn')) {
      const code = e.target.closest('.code-block')?.querySelector('code')?.textContent || '';
      this.copyWithAutoClear(code);
      return;
    }

    // Spoiler tag reveal
    if (e.target.classList.contains('spoiler-tag')) {
      e.target.classList.toggle('revealed');
      return;
    }

    // View-Once (1x) self-destruct open (Feature 80)
    const viewOnceId = e.target.getAttribute('data-msg-id');
    if (e.target.classList.contains('open-view-once-btn') && viewOnceId) {
      const m = this.messages.find((item) => item.id === viewOnceId);
      if (m) {
        m.openedOnce = true;
        this.renderMessagesFeed();
        setTimeout(async () => {
          m.type = 'view-once-burned';
          m.text = '';
          await this.db.saveMessage(m);
          this.renderMessagesFeed();
        }, ZEROCHAT_CONFIG.SECURITY.VIEW_ONCE_SECONDS * 1000);
      }
      return;
    }

    // Emoji reaction chip
    const reactMsgId = e.target.getAttribute('data-react-msg');
    const emoji = e.target.getAttribute('data-emoji');
    if (reactMsgId && emoji) {
      this._applyReactionLocal(reactMsgId, emoji, this.profile.id);
      await this._transmitPacket({ type: 'msg-react', messageId: reactMsgId, emoji, userId: this.profile.id });
      return;
    }

    // File download / preview buttons
    const dlFileId = e.target.getAttribute('data-file-id');
    if (e.target.classList.contains('download-file-btn') && dlFileId) {
      const rec = await this.db.getFileRecord(dlFileId);
      if (rec?.blob) this._triggerBlobDownload(rec.blob, rec.name);
      return;
    }
    if ((e.target.classList.contains('preview-file-btn') || e.target.hasAttribute('data-preview-file'))) {
      const fid = dlFileId || e.target.getAttribute('data-preview-file');
      const rec = await this.db.getFileRecord(fid);
      if (rec?.blob) this._openMediaLightbox(rec);
      return;
    }

    // Message Toolbar Actions (Reply, Star, Pin, TTS, Edit, Delete)
    const action = e.target.getAttribute('data-action');
    const targetMsgId = e.target.getAttribute('data-msg-id');
    if (!action || !targetMsgId) return;
    const msg = this.messages.find((m) => m.id === targetMsgId);
    if (!msg) return;

    if (action === 'reply') {
      this.replyToMsg = { id: msg.id, senderName: msg.senderName, text: msg.text || msg.fileName || '' };
      document.getElementById('replyTargetAuthor').textContent = msg.senderName;
      document.getElementById('replyTargetSnippet').textContent = this.replyToMsg.text.slice(0, 60);
      document.getElementById('replyPreviewStrip').classList.remove('hidden');
      document.getElementById('messageInput').focus();
    } else if (action === 'star') {
      msg.starred = !msg.starred;
      await this.db.saveMessage(msg);
      this.renderMessagesFeed();
    } else if (action === 'pin') {
      const pinLabel = `📌 ${msg.senderName}: ${(msg.text || msg.fileName || '').slice(0, 80)}`;
      this._showPinnedBanner(pinLabel);
      await this._transmitPacket({ type: 'msg-pin', text: pinLabel });
    } else if (action === 'tts' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(new SpeechSynthesisUtterance(msg.text || msg.fileName || ''));
    } else if (action === 'edit') {
      const edited = prompt('Edit message:', msg.text || '');
      if (edited && edited.trim()) {
        msg.text = edited.trim();
        msg.edited = true;
        await this.db.saveMessage(msg);
        this.renderMessagesFeed();
        await this._transmitPacket({ type: 'msg-edit', messageId: msg.id, newText: msg.text });
      }
    } else if (action === 'delete') {
      this.messages = this.messages.filter((m) => m.id !== msg.id);
      await this.db.deleteMessage(msg.id);
      this.renderMessagesFeed();
      if (msg.senderId === this.profile.id) {
        await this._transmitPacket({ type: 'msg-delete', messageId: msg.id });
      }
    }
  }

  async _handleSessionListClick(e) {
    const pinId = e.target.getAttribute('data-pin-session');
    const renId = e.target.getAttribute('data-rename-session');
    const delId = e.target.getAttribute('data-del-session');
    if (pinId) {
      await this.db.togglePinSession(pinId);
      await this.refreshSessionsSidebar();
      return;
    }
    if (renId) {
      const title = prompt('Enter new session title:');
      if (title) {
        await this.db.renameSession(renId, title);
        await this.refreshSessionsSidebar();
      }
      return;
    }
    if (delId) {
      await this.db.deleteSession(delId);
      await this.refreshSessionsSidebar();
      await this.updateStorageQuotaMeter();
      return;
    }

    const row = e.target.closest('[data-session-id]');
    if (row) {
      const sid = row.getAttribute('data-session-id');
      const session = await this.db.getSession(sid);
      if (session) {
        this.sessionId = session.id;
        this.roomId = session.roomId;
        this.messages = await this.db.getMessagesBySession(sid);
        document.getElementById('activeRoomTitle').textContent = session.title;
        document.getElementById('messageInput').value = session.draft || '';
        this.showQrLobby(false);
        this.renderMessagesFeed();
        await this.refreshSessionsSidebar();
      }
    }
  }

  _handlePeersListClick(e) {
    const muteId = e.target.getAttribute('data-mute-peer');
    const kickId = e.target.getAttribute('data-kick-peer');
    const banId = e.target.getAttribute('data-ban-peer');
    if (muteId) {
      const entry = this.connections.get(muteId);
      if (entry) {
        entry.muted = !entry.muted;
        this.renderPeersList();
      }
    } else if (kickId) {
      this.kickPeer(kickId, false);
    } else if (banId) {
      this.kickPeer(banId, true);
    }
  }

  kickPeer(peerId, ban = false) {
    const entry = this.connections.get(peerId);
    if (!entry) return;
    if (ban) {
      this.bannedPeerIds.add(peerId);
      this.bannedPeerIds.add(entry.meta.userId);
    }
    if (entry.conn.open) {
      entry.conn.send({ type: 'kicked-by-host' });
      setTimeout(() => entry.conn.close(), 150);
    }
    this.connections.delete(peerId);
    this.renderPeersList();
    this.appendSystemEvent(`${entry.meta.nickname} was ${ban ? 'banned' : 'kicked'} by Host.`);
  }

  /* ========================================================================
     UTILITY METHODS (PIN LOCK, TOASTS, STORAGE METER, VAULT, CONFETTI)
     ======================================================================== */
  _setupPinLockIfConfigured() {
    const raw = localStorage.getItem(`${ZEROCHAT_CONFIG.STORAGE_PREFIX}pin`);
    if (!raw) return;
    const pinData = JSON.parse(raw);
    const lockScreen = document.getElementById('pinLockScreen');
    const dots = document.querySelectorAll('#pinDots .pin-dot');
    let entered = '';

    const updateDots = () => dots.forEach((d, idx) => d.classList.toggle('filled', idx < entered.length));
    lockScreen.classList.remove('hidden');

    document.getElementById('lockAppNowBtn').onclick = () => {
      entered = '';
      updateDots();
      lockScreen.classList.remove('hidden');
    };

    document.getElementById('pinKeypad').onclick = async (e) => {
      const digit = e.target.getAttribute('data-digit');
      const act = e.target.getAttribute('data-action');
      if (act === 'clear') entered = '';
      else if (act === 'back') entered = entered.slice(0, -1);
      else if (digit && entered.length < 4) entered += digit;
      updateDots();

      if (entered.length === 4) {
        const hash = await this.crypto.hashPin(entered, pinData.salt);
        if (hash === pinData.realHash) {
          entered = '';
          updateDots();
          lockScreen.classList.add('hidden');
        } else if (pinData.decoyHash && hash === pinData.decoyHash) {
          // Decoy PIN shows empty incognito workspace (Feature 123)
          entered = '';
          updateDots();
          this.db.setIncognitoMode(true);
          this.messages = [];
          this.renderMessagesFeed();
          await this.refreshSessionsSidebar();
          lockScreen.classList.add('hidden');
        } else {
          entered = '';
          updateDots();
          await this.db.logSecurityEvent('FAILED_PIN', 'Incorrect 4-digit PIN attempt');
          this.showToast('Incorrect PIN!', 'error');
        }
      }
    };
  }

  async updateStorageQuotaMeter() {
    const q = await this.db.getStorageQuota();
    const textEl = document.getElementById('storageMeterText');
    const fillEl = document.getElementById('storageProgressFill');
    const cdEl = document.getElementById('autoCleanCountdown');
    if (textEl) textEl.textContent = `${q.usedMB} MB / ${q.quotaMB} MB`;
    if (fillEl) fillEl.style.width = `${Math.max(2, q.percent)}%`;
    if (cdEl) cdEl.textContent = this.prefs.retentionDays > 0 ? `Auto-clean: ${this.prefs.retentionDays}d` : 'Auto-clean: Off';
  }

  async refreshVaultTab() {
    const container = document.getElementById('vaultFilesList');
    if (!container) return;
    const files = await this.db.getAllVaultFiles();
    if (files.length === 0) {
      container.innerHTML = `<div class="system-event">No files transferred yet.</div>`;
      return;
    }
    container.innerHTML = files
      .map(
        (f) => `
      <div class="peer-card">
        <div style="min-width:0;">
          <strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${this.crypto.escapeHtml(f.name)}</strong>
          <span style="font-size:0.72rem;color:var(--text-secondary);">${formatBytes(f.size)} • ${this.crypto.escapeHtml(f.senderName || '')}</span>
        </div>
        <button type="button" class="btn btn-primary" data-vault-dl="${f.id}" style="min-height:28px;padding:3px 9px;font-size:0.74rem;">Save</button>
      </div>`
      )
      .join('');

    container.querySelectorAll('[data-vault-dl]').forEach((btn) => {
      btn.onclick = async () => {
        const rec = await this.db.getFileRecord(btn.getAttribute('data-vault-dl'));
        if (rec?.blob) this._triggerBlobDownload(rec.blob, rec.name);
      };
    });
  }

  _openMediaLightbox(fileRec) {
    const modal = document.getElementById('mediaPreviewModal');
    const title = document.getElementById('mediaPreviewTitle');
    const body = document.getElementById('mediaPreviewBody');
    const dlBtn = document.getElementById('mediaPreviewDownloadBtn');
    const url = this.transferEngine.registerObjectUrl(fileRec.blob);

    title.textContent = fileRec.name;
    dlBtn.href = url;
    dlBtn.download = fileRec.name;

    if (fileRec.mimeType.startsWith('image/')) {
      body.innerHTML = `<img src="${url}" style="max-width:100%;max-height:70dvh;border-radius:10px;" />`;
    } else if (fileRec.mimeType.startsWith('video/')) {
      body.innerHTML = `<video controls autoplay src="${url}" style="max-width:100%;max-height:70dvh;border-radius:10px;"></video>`;
    } else if (fileRec.mimeType.startsWith('audio/')) {
      body.innerHTML = `<audio controls autoplay src="${url}" style="width:100%;"></audio>`;
    } else if (fileRec.mimeType === 'application/pdf') {
      body.innerHTML = `<iframe src="${url}" style="width:100%;height:68dvh;border:none;border-radius:8px;"></iframe>`;
    } else {
      fileRec.blob.text().then((txt) => {
        body.innerHTML = `<pre class="selectable" style="width:100%;max-height:66dvh;overflow:auto;background:#05070a;padding:12px;border-radius:8px;font-family:var(--font-mono);font-size:0.8rem;">${this.crypto.escapeHtml(txt.slice(0, 50000))}</pre>`;
      });
    }
    modal.classList.remove('hidden');
  }

  _triggerBlobDownload(blob, fileName) {
    const url = this.transferEngine.registerObjectUrl(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => this.transferEngine.revokeObjectUrl(url), 15000);
  }

  copyWithAutoClear(text) {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => {
      this.showToast('Copied to clipboard!', 'success');
      if (this.prefs.autoClearClipboard) {
        clearTimeout(this.clipboardClearTimer);
        this.clipboardClearTimer = setTimeout(() => {
          navigator.clipboard?.writeText('').catch(() => {});
        }, ZEROCHAT_CONFIG.STORAGE.CLIPBOARD_AUTO_CLEAR_SEC * 1000);
      }
    });
  }

  appendSystemEvent(text) {
    this.messages.push({
      id: generateSafeId('SYS', 6),
      sessionId: this.sessionId,
      type: 'system',
      text,
      timestamp: Date.now()
    });
    this.renderMessagesFeed();
  }

  showToast(message, level = 'info') {
    const stack = document.getElementById('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast ${level}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  renderProfileCard() {
    document.getElementById('myNicknameDisplay').textContent = this.profile.nickname;
    document.getElementById('myStatusDisplay').textContent = `${this.profile.statusIcon} ${this.profile.statusLabel}`;
    document.getElementById('myAvatarInitials').textContent = this.profile.nickname.slice(0, 2).toUpperCase();
  }

  populateEmojiGrid() {
    const grid = document.getElementById('emojiGrid');
    if (!grid) return;
    const emojis = ['👍', '❤️', '😂', '🔥', '😮', '👏', '🎉', '🚀', '💻', '📁', '🔒', '⚡', '✅', '❌', '🤔', '🙌', '😎', '🥳', '💡', '📌', '🛡️', '🌐', '🎧', '📷'];
    grid.innerHTML = emojis.map((em) => `<button type="button" class="icon-btn" style="font-size:1.2rem;">${em}</button>`).join('');
    grid.onclick = (e) => {
      if (e.target.tagName === 'BUTTON') {
        const inp = document.getElementById('messageInput');
        inp.value += e.target.textContent;
        inp.focus();
        document.getElementById('emojiPickerPopover').classList.add('hidden');
      }
    };
  }

  _applyReactionLocal(messageId, emoji, userId) {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) return;
    msg.reactions = msg.reactions || {};
    const arr = new Set(msg.reactions[emoji] || []);
    if (arr.has(userId)) arr.delete(userId);
    else arr.add(userId);
    msg.reactions[emoji] = Array.from(arr);
    this.db.saveMessage(msg);
    this.renderMessagesFeed();
  }

  _showPinnedBanner(text) {
    const banner = document.getElementById('pinnedMessageBanner');
    const txt = document.getElementById('pinnedMessageText');
    if (!banner || !txt) return;
    txt.textContent = text;
    banner.classList.remove('hidden');
    document.getElementById('unpinMessageBtn').onclick = () => banner.classList.add('hidden');
  }

  renderTypingIndicator() {
    const bar = document.getElementById('typingIndicatorBar');
    if (!bar) return;
    const now = Date.now();
    const activeNames = [];
    for (const [id, info] of this.typingPeers.entries()) {
      if (info.expires > now) activeNames.push(info.name);
      else this.typingPeers.delete(id);
    }
    bar.textContent = activeNames.length ? `${activeNames.join(', ')} is typing...` : '';
  }

  _buildPollHtml(msg) {
    const total = msg.options.reduce((sum, o) => sum + o.votes.length, 0);
    return `<div><strong>📊 ${this.crypto.escapeHtml(msg.question)}</strong><div style="display:flex;flex-direction:column;gap:5px;margin-top:6px;">` +
      msg.options
        .map((opt, idx) => {
          const pct = total > 0 ? Math.round((opt.votes.length / total) * 100) : 0;
          return `<button type="button" class="btn" style="justify-content:space-between;width:100%;" onclick="window.zeroChatApp._votePoll('${msg.id}', ${idx})">
            <span>${this.crypto.escapeHtml(opt.label)}</span><span>${pct}% (${opt.votes.length})</span>
          </button>`;
        })
        .join('') +
      `</div></div>`;
  }

  async _votePoll(messageId, optionIndex) {
    this._applyPollVote(messageId, optionIndex, this.profile.id);
    await this._transmitPacket({ type: 'poll-vote', messageId, optionIndex, voterId: this.profile.id });
  }

  _applyPollVote(messageId, optionIndex, voterId) {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg || !msg.options?.[optionIndex]) return;
    msg.options.forEach((o) => { o.votes = o.votes.filter((v) => v !== voterId); });
    msg.options[optionIndex].votes.push(voterId);
    this.db.saveMessage(msg);
    this.renderMessagesFeed();
  }

  _renderSharedTodosInModal() {
    const box = document.getElementById('sharedTodosContainer');
    if (!box) return;
    box.innerHTML = this.sharedTodos
      .map(
        (t, idx) => `
      <label style="display:flex;align-items:center;gap:8px;padding:6px;background:var(--bg-surface-2);border-radius:8px;">
        <input type="checkbox" ${t.done ? 'checked' : ''} onchange="window.zeroChatApp._toggleTodo(${idx})" />
        <span style="${t.done ? 'text-decoration:line-through;color:var(--text-muted);' : ''}">${this.crypto.escapeHtml(t.text)}</span>
      </label>`
      )
      .join('');
  }

  _toggleTodo(idx) {
    if (!this.sharedTodos[idx]) return;
    this.sharedTodos[idx].done = !this.sharedTodos[idx].done;
    this._renderSharedTodosInModal();
    this._transmitPacket({ type: 'todo-sync', todos: this.sharedTodos });
  }

  _startSyncedPomodoro(seconds) {
    this.pomodoroState = { running: seconds > 0, remainingSec: seconds };
    this._applyRemotePomodoro(this.pomodoroState);
    this._transmitPacket({ type: 'pomodoro-sync', state: this.pomodoroState });
  }

  _applyRemotePomodoro(state) {
    clearInterval(this.pomodoroInterval);
    this.pomodoroState = state;
    if (!state.running) return;
    this.pomodoroInterval = setInterval(() => {
      if (this.pomodoroState.remainingSec <= 0) {
        clearInterval(this.pomodoroInterval);
        this.sound.playFileDone();
        this.showToast('⏱️ Group Pomodoro Timer Finished!', 'success');
        return;
      }
      this.pomodoroState.remainingSec--;
      const disp = document.getElementById('pomodoroDisplay');
      if (disp) {
        const m = String(Math.floor(this.pomodoroState.remainingSec / 60)).padStart(2, '0');
        const s = String(this.pomodoroState.remainingSec % 60).padStart(2, '0');
        disp.textContent = `${m}:${s}`;
      }
    }, 1000);
  }

  _promptKnockApproval(conn, remoteMeta) {
    const name = remoteMeta.nickname || conn.peer;
    if (confirm(`🚪 Knock-to-Join Request: "${name}" wants to enter this room. Allow?`)) {
      this._bindDataConnection(conn, false);
    } else {
      conn.on('open', () => {
        conn.send({ type: 'room-rejected', reason: 'Host declined your knock request.' });
        setTimeout(() => conn.close(), 150);
      });
    }
  }

  _broadcastRosterUpdate() {
    const peers = Array.from(this.connections.values()).map((e) => e.meta);
    this.broadcastOrSend(null, { type: 'roster-sync', peers });
  }

  _sweepExpiredMessages() {
    const now = Date.now();
    const before = this.messages.length;
    this.messages = this.messages.filter((m) => !m.expiresAt || m.expiresAt > now);
    if (this.messages.length !== before) this.renderMessagesFeed();
  }

  _updateCharCounter() {
    const len = document.getElementById('messageInput')?.value.length || 0;
    const el = document.getElementById('charCounterText');
    if (el) el.textContent = `${len} chars`;
  }

  _formatFriendlyDate(ts) {
    const d = new Date(ts);
    if (d.toDateString() === new Date().toDateString()) return 'Today';
    if (d.toDateString() === new Date(Date.now() - 86400000).toDateString()) return 'Yesterday';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  _detectClientDeviceBadge() {
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'Android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
    if (/Windows/i.test(ua)) return 'Windows';
    if (/Linux/i.test(ua)) return 'Linux';
    if (/Mac/i.test(ua)) return 'macOS';
    return 'Browser';
  }

  _haptic(pattern) {
    if (this.prefs.hapticsEnabled && navigator.vibrate) {
      navigator.vibrate(pattern);
    }
  }

  _notifyBackgroundAlert(title, body) {
    if (!document.hidden) return;
    document.title = `● New Message — ${ZEROCHAT_CONFIG.APP_NAME}`;
    window.addEventListener('focus', () => { document.title = `${ZEROCHAT_CONFIG.APP_NAME} — Zero-Backend P2P Suite`; }, { once: true });
    if (this.prefs.notificationsEnabled && 'Notification' in window && Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  }

  triggerConfettiBurst() {
    const colors = ['#00f0ff', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6'];
    for (let i = 0; i < 36; i++) {
      const dot = document.createElement('div');
      dot.style.cssText = `position:fixed;left:${Math.random() * 100}vw;top:-10px;width:8px;height:8px;border-radius:2px;background:${colors[i % colors.length]};z-index:900;pointer-events:none;transition:transform 1.6s ease-in,opacity 1.6s;`;
      document.body.appendChild(dot);
      requestAnimationFrame(() => {
        dot.style.transform = `translateY(105vh) rotate(${Math.random() * 720}deg)`;
        dot.style.opacity = '0';
      });
      setTimeout(() => dot.remove(), 1700);
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const app = new ZeroChatApp();
  window.zeroChatApp = app;
  app.init();
});
