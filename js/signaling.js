/*
 * SpeakAdda signaling + matchmaking over a public MQTT-over-WebSocket broker.
 *
 * Prototype signaling only: messages travel through a public broker topic
 * namespace, so treat display names and room codes as non-secret. Audio and
 * chat themselves are peer-to-peer WebRTC and never pass through the broker.
 *
 * Reliability measures:
 * - Presence heartbeat every 2.5 s; peers expire after 8 s of silence.
 * - Deterministic claim rule (lower client ID claims) plus first-claim-wins
 *   acceptance, so one user cannot be matched twice.
 * - Claim timeout with per-peer cooldown, stale queue cleanup.
 * - Match preference widens over time: exact level+topic, then partial,
 *   then anyone, so the queue does not deadlock on a rare combination.
 */
(function (global) {
  'use strict';

  var NS = 'speakadda-english/v1';
  var HEARTBEAT_MS = 2500;
  var PEER_EXPIRY_MS = 8000;
  var CLAIM_TIMEOUT_MS = 6000;
  var CLAIM_COOLDOWN_MS = 10000;

  function sanitize(value, max) {
    return String(value == null ? '' : value).replace(/[<>"'&]/g, '').trim().slice(0, max);
  }

  function randomHex(bytes) {
    var arr = new Uint8Array(bytes);
    global.crypto.getRandomValues(arr);
    return Array.from(arr).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  }

  function Matchmaker(options) {
    this.mqtt = options.mqtt;
    this.clientId = options.clientId;
    this.profile = {
      name: sanitize(options.profile.name || 'Learner', 24) || 'Learner',
      level: sanitize(options.profile.level || 'any', 16),
      topic: sanitize(options.profile.topic || 'any', 24)
    };
    this.mode = options.mode === 'room' ? 'room' : 'random';
    this.roomCode = sanitize(options.roomCode || '', 12).toUpperCase();
    this.blocked = options.blocked || new Set();
    this.onMatched = options.onMatched || function () {};
    this.onSignal = options.onSignal || function () {};
    this.onStatus = options.onStatus || function () {};

    this.state = 'idle'; // idle | seeking | claiming | matched
    this.peers = new Map(); // id -> {profile, lastSeen}
    this.cooldowns = new Map(); // id -> until timestamp
    this.claimTarget = null;
    this.claimMatchId = null;
    this.claimTimer = null;
    this.matchedPeer = null; // {id, profile}
    this.matchId = null;
    this.startedAt = 0;
    this.heartbeatTimer = null;
    this.sweepTimer = null;
    this.boundMessage = this.handleMessage.bind(this);
    this.boundConnect = this.handleConnect.bind(this);
  }

  Matchmaker.prototype.inboxTopic = function (id) {
    return NS + '/inbox/' + id;
  };

  Matchmaker.prototype.queueTopics = function () {
    if (this.mode === 'room') return [NS + '/room/' + this.roomCode];
    return [
      NS + '/queue/' + this.profile.level + '/' + this.profile.topic,
      NS + '/queue/' + this.profile.level + '/any',
      NS + '/queue/any/any'
    ];
  };

  Matchmaker.prototype.start = function () {
    if (this.state !== 'idle') return;
    this.state = 'seeking';
    this.startedAt = Date.now();
    this.mqtt.on('message', this.boundMessage);
    this.mqtt.on('connect', this.boundConnect);
    this.mqtt.subscribe(this.inboxTopic(this.clientId), 1);
    var self = this;
    this.queueTopics().forEach(function (t) { self.mqtt.subscribe(t, 0); });
    this.publishSeek();
    this.heartbeatTimer = setInterval(function () { self.publishSeek(); }, HEARTBEAT_MS);
    this.sweepTimer = setInterval(function () { self.sweep(); }, 1000);
    this.onStatus(this.mqtt.connected ? 'searching' : 'connecting-signaling');
  };

  Matchmaker.prototype.handleConnect = function () {
    if (this.state === 'seeking') {
      this.publishSeek();
      this.onStatus('searching');
    }
  };

  Matchmaker.prototype.publishSeek = function () {
    if (this.state !== 'seeking') return;
    var msg = JSON.stringify({
      t: 'seek', id: this.clientId, profile: this.profile, ts: Date.now()
    });
    var self = this;
    this.queueTopics().forEach(function (t) { self.mqtt.publish(t, msg, 0); });
  };

  Matchmaker.prototype.scoreFor = function (peerProfile) {
    if (this.mode === 'room') return 3;
    var score = 0;
    if (peerProfile.level === this.profile.level) score += 2;
    if (peerProfile.topic === this.profile.topic) score += 1;
    return score;
  };

  Matchmaker.prototype.minScore = function () {
    if (this.mode === 'room') return 0;
    var elapsed = Date.now() - this.startedAt;
    if (elapsed < 12000) return 3; // exact level + topic first
    if (elapsed < 30000) return 2; // then same level
    return 0; // then anyone waiting
  };

  Matchmaker.prototype.sweep = function () {
    var now = Date.now();
    var self = this;
    this.peers.forEach(function (peer, id) {
      if (now - peer.lastSeen > PEER_EXPIRY_MS) self.peers.delete(id);
    });
    this.cooldowns.forEach(function (until, id) {
      if (until < now) self.cooldowns.delete(id);
    });
    if (this.state === 'seeking') this.tryClaim();
  };

  Matchmaker.prototype.tryClaim = function () {
    if (this.state !== 'seeking') return;
    var now = Date.now();
    var min = this.minScore();
    var candidates = [];
    var self = this;
    this.peers.forEach(function (peer, id) {
      if (id === self.clientId) return;
      if (self.blocked.has(id)) return;
      if ((self.cooldowns.get(id) || 0) > now) return;
      if (now - peer.lastSeen > PEER_EXPIRY_MS) return;
      var score = self.scoreFor(peer.profile);
      if (score < min) return;
      candidates.push({ id: id, profile: peer.profile, score: score });
    });
    if (!candidates.length) return;
    candidates.sort(function (a, b) {
      return b.score - a.score || (a.id < b.id ? -1 : 1);
    });
    var target = candidates[0];
    // Deterministic rule: only the lower client ID sends the claim.
    // The other side waits and accepts, which prevents claim glare.
    if (this.clientId > target.id) return;
    this.state = 'claiming';
    this.claimTarget = target;
    this.claimMatchId = randomHex(8);
    this.sendTo(target.id, {
      t: 'claim', matchId: this.claimMatchId, profile: this.profile
    });
    this.onStatus('connecting');
    var self2 = this;
    this.claimTimer = setTimeout(function () {
      if (self2.state === 'claiming' && self2.claimTarget &&
          self2.claimTarget.id === target.id) {
        self2.cooldowns.set(target.id, Date.now() + CLAIM_COOLDOWN_MS);
        self2.claimTarget = null;
        self2.claimMatchId = null;
        self2.state = 'seeking';
        self2.onStatus('searching');
        self2.publishSeek();
      }
    }, CLAIM_TIMEOUT_MS);
  };

  Matchmaker.prototype.sendTo = function (peerId, obj) {
    obj.from = this.clientId;
    obj.ts = Date.now();
    return this.mqtt.publish(this.inboxTopic(peerId), JSON.stringify(obj), 1);
  };

  Matchmaker.prototype.acceptMatch = function (peer, matchId, isClaimant) {
    if (this.claimTimer) clearTimeout(this.claimTimer);
    this.claimTimer = null;
    this.state = 'matched';
    this.matchedPeer = peer;
    this.matchId = matchId;
    this.claimTarget = null;
    this.claimMatchId = null;
    // Stop announcing ourselves in the queue.
    var self = this;
    this.queueTopics().forEach(function (t) { self.mqtt.unsubscribe(t); });
    this.onMatched(peer, matchId, isClaimant);
  };

  Matchmaker.prototype.handleMessage = function (topic, payload) {
    var msg;
    try { msg = JSON.parse(payload); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'seek') {
      if (!msg.id || msg.id === this.clientId) return;
      if (this.state !== 'seeking' && this.state !== 'claiming') return;
      var p = msg.profile || {};
      this.peers.set(msg.id, {
        profile: {
          name: sanitize(p.name || 'Learner', 24) || 'Learner',
          level: sanitize(p.level || 'any', 16),
          topic: sanitize(p.topic || 'any', 24)
        },
        lastSeen: Date.now()
      });
      if (this.state === 'seeking') this.tryClaim();
      return;
    }

    if (topic !== this.inboxTopic(this.clientId)) return;
    if (!msg.from || msg.from === this.clientId) return;

    if (msg.t === 'claim') {
      if (this.blocked.has(msg.from)) {
        this.sendTo(msg.from, { t: 'reject', matchId: msg.matchId });
        return;
      }
      var canAccept = this.state === 'seeking' ||
        (this.state === 'claiming' && msg.from < this.clientId);
      if (!canAccept) {
        this.sendTo(msg.from, { t: 'reject', matchId: msg.matchId });
        return;
      }
      var peerProfile = {
        name: sanitize((msg.profile || {}).name || 'Learner', 24) || 'Learner',
        level: sanitize((msg.profile || {}).level || 'any', 16),
        topic: sanitize((msg.profile || {}).topic || 'any', 24)
      };
      this.sendTo(msg.from, { t: 'accept', matchId: msg.matchId, profile: this.profile });
      this.acceptMatch({ id: msg.from, profile: peerProfile }, msg.matchId, false);
      return;
    }

    if (msg.t === 'accept') {
      if (this.state === 'claiming' && this.claimTarget &&
          msg.from === this.claimTarget.id && msg.matchId === this.claimMatchId) {
        var target = this.claimTarget;
        this.acceptMatch(target, msg.matchId, true);
      }
      return;
    }

    if (msg.t === 'reject') {
      if (this.state === 'claiming' && this.claimTarget &&
          msg.from === this.claimTarget.id) {
        if (this.claimTimer) clearTimeout(this.claimTimer);
        this.cooldowns.set(msg.from, Date.now() + CLAIM_COOLDOWN_MS);
        this.claimTarget = null;
        this.claimMatchId = null;
        this.state = 'seeking';
        this.onStatus('searching');
        this.publishSeek();
      }
      return;
    }

    // WebRTC signaling + call control: only from the matched peer.
    if (this.state === 'matched' && this.matchedPeer &&
        msg.from === this.matchedPeer.id && msg.matchId === this.matchId) {
      this.onSignal(msg);
    }
  };

  Matchmaker.prototype.sendSignal = function (type, data) {
    if (this.state !== 'matched' || !this.matchedPeer) return false;
    var obj = { t: type, matchId: this.matchId };
    if (data) {
      Object.keys(data).forEach(function (k) { obj[k] = data[k]; });
    }
    return this.sendTo(this.matchedPeer.id, obj);
  };

  Matchmaker.prototype.stop = function (sendBye) {
    if (sendBye && this.state === 'matched') this.sendSignal('bye');
    if (this.claimTimer) clearTimeout(this.claimTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.claimTimer = this.heartbeatTimer = this.sweepTimer = null;
    var self = this;
    this.queueTopics().forEach(function (t) { self.mqtt.unsubscribe(t); });
    this.mqtt.unsubscribe(this.inboxTopic(this.clientId));
    // Remove our handlers so a fresh Matchmaker can reuse the socket.
    ['message', 'connect'].forEach(function (event) {
      var list = self.mqtt.handlers[event];
      var bound = event === 'message' ? self.boundMessage : self.boundConnect;
      var idx = list.indexOf(bound);
      if (idx >= 0) list.splice(idx, 1);
    });
    this.state = 'idle';
    this.matchedPeer = null;
    this.matchId = null;
    this.peers.clear();
  };

  global.Matchmaker = Matchmaker;
  global.SpeakAddaSignaling = { NS: NS, randomHex: randomHex, sanitize: sanitize };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Matchmaker: Matchmaker, NS: NS, randomHex: randomHex };
  }
})(typeof window !== 'undefined' ? window : globalThis);
