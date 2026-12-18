/*
 * SpeakAdda English - free English speaking practice with real partners.
 *
 * Call reliability design:
 * - Perfect negotiation (deterministic polite/impolite roles) so simultaneous
 *   offers never deadlock the call.
 * - Trickle ICE with candidate buffering until the remote description is set.
 * - Multiple free STUN servers plus a free TURN relay (Metered Open Relay
 *   Project, https://www.metered.ca/tools/openrelay/) so calls also connect
 *   across symmetric NATs and restrictive firewalls. Short-lived TURN
 *   credentials are derived in the browser from the static-auth secret that
 *   Metered publishes on that page for public use; no account or payment is
 *   involved. The free relay has a monthly usage cap, so a production launch
 *   should move to its own TURN account/credentials.
 * - ICE restart with bounded retries on disconnected/failed.
 * - Matchmaking heartbeat, presence expiry, and claim-race protection live
 *   in signaling.js.
 */
(function () {
  'use strict';

  var BROKERS = [
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.emqx.io:8084/mqtt'
  ];
  // Developer/testing override: ?broker=ws://127.0.0.1:9001/mqtt
  var brokerOverride = new URLSearchParams(location.search).get('broker');
  if (brokerOverride && /^wss?:\/\//.test(brokerOverride)) BROKERS = [brokerOverride];

  var STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.relay.metered.ca:80' }
  ];

  // Free TURN relay: Metered Open Relay Project. Metered publishes the
  // static-auth host and secret on its official page for public use
  // (https://www.metered.ca/tools/openrelay/, "Static Auth" section).
  // Ephemeral credentials follow the coturn REST API scheme:
  // username = "<expiry-unix-time>:speakadda",
  // credential = base64(HMAC-SHA1(secret, username)).
  var TURN_HOST = 'staticauth.openrelay.metered.ca';
  var TURN_STATIC_SECRET = 'openrelayprojectsecret';
  var iceServersPromise = null;

  function buildIceServers() {
    if (iceServersPromise) return iceServersPromise;
    iceServersPromise = (async function () {
      try {
        if (!window.crypto || !crypto.subtle) return STUN_SERVERS;
        var username = (Math.floor(Date.now() / 1000) + 86400) + ':speakadda';
        var enc = new TextEncoder();
        var key = await crypto.subtle.importKey(
          'raw', enc.encode(TURN_STATIC_SECRET),
          { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
        var sig = await crypto.subtle.sign('HMAC', key, enc.encode(username));
        var credential = btoa(String.fromCharCode.apply(
          null, Array.from(new Uint8Array(sig))));
        var turn = {
          username: username,
          credential: credential,
          urls: [
            'turn:' + TURN_HOST + ':80',
            'turn:' + TURN_HOST + ':80?transport=tcp',
            'turn:' + TURN_HOST + ':443',
            'turn:' + TURN_HOST + ':443?transport=tcp',
            'turns:' + TURN_HOST + ':443?transport=tcp'
          ]
        };
        return STUN_SERVERS.concat([turn]);
      } catch (err) {
        return STUN_SERVERS;
      }
    })();
    return iceServersPromise;
  }
  // Start deriving credentials immediately so they are ready at match time.
  buildIceServers();

  var LEVELS = [
    { id: 'beginner', label: 'Beginner' },
    { id: 'intermediate', label: 'Intermediate' },
    { id: 'advanced', label: 'Advanced' }
  ];

  var TOPICS = [
    { id: 'daily-life', label: 'Daily Life' },
    { id: 'job-interview', label: 'Job Interview' },
    { id: 'travel', label: 'Travel' },
    { id: 'movies', label: 'Movies & Music' },
    { id: 'business', label: 'Business' },
    { id: 'ielts', label: 'IELTS' }
  ];

  var QUESTIONS = {
    'daily-life': [
      'What did you do today, from morning to now?',
      'Describe your hometown. What do you like about it?',
      'What is your favourite food, and how is it made?',
      'How do you spend your weekends?',
      'Tell me about your family or your best friend.',
      'What is one habit you want to change, and why?'
    ],
    'job-interview': [
      'Tell me about yourself in one minute.',
      'Why do you want this job?',
      'What is your biggest strength? Give an example.',
      'Describe a difficult problem you solved at work or study.',
      'Where do you see yourself in five years?',
      'Do you have any questions for the interviewer?'
    ],
    'travel': [
      'Which place do you dream of visiting, and why?',
      'Describe the best trip you have ever taken.',
      'Do you prefer mountains or the sea? Why?',
      'What three things do you always pack when you travel?',
      'Tell me about a famous place in your country.',
      'Would you travel alone or with friends? Why?'
    ],
    'movies': [
      'What is the last movie you watched? Did you like it?',
      'Who is your favourite actor or singer, and why?',
      'Do you prefer watching movies at home or in a cinema?',
      'Tell me the story of a movie you love, in your own words.',
      'What kind of music do you listen to when you are sad?',
      'If you could act in a movie, what role would you choose?'
    ],
    'business': [
      'Describe a small business idea you would like to start.',
      'What makes a good leader?',
      'How has the internet changed business in your country?',
      'Tell me about a product you bought recently. Was it worth it?',
      'Would you rather work in a job or run your own business? Why?',
      'How do you convince a customer to buy something?'
    ],
    'ielts': [
      'Do you think technology makes people less social? Why?',
      'Describe a skill you learned as an adult.',
      'Should children learn a second language at school? Why?',
      'Describe a place you visited that impressed you.',
      'Is it better to live in a city or a village? Give reasons.',
      'Describe a person who influenced your life.'
    ]
  };

  var PHRASES = [
    'Could you repeat that, please?',
    'How do you say this in English?',
    'In my opinion...',
    'For example...',
    'I agree with you because...',
    'Let me think for a moment.',
    'What do you think?',
    'That is interesting. Tell me more.'
  ];

  var WARMUP_TIPS = [
    '"Hi! My name is... I am from... Nice to meet you."',
    '"I am learning English because I want to..."',
    '"Today I want to practice talking about..."',
    '"Please speak slowly. I am still learning."',
    '"What about you? Tell me about yourself."'
  ];

  var REPORT_REASONS = [
    'Abusive or harassing language',
    'Sexual or inappropriate content',
    'Scam, spam, or asking for money',
    'Asking for personal information',
    'Not speaking English / silent',
    'Other rule break'
  ];

  function $(id) { return document.getElementById(id); }
  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch (e) { return null; }
  }

  // Persistent per-install client ID so blocking keeps working across visits.
  var clientId = store('speakadda.clientId');
  if (!clientId) {
    clientId = 'sa-' + window.SpeakAddaSignaling.randomHex(8);
    store('speakadda.clientId', clientId);
  }
  var blocked = new Set();
  try { blocked = new Set(JSON.parse(store('speakadda.blocked') || '[]')); } catch (e) { blocked = new Set(); }

  var profile = { name: '', level: 'beginner', topic: 'daily-life' };
  try {
    var saved = JSON.parse(store('speakadda.profile') || 'null');
    if (saved) profile = Object.assign(profile, saved);
  } catch (e) { /* keep defaults */ }

  var state = {
    screen: 'home',
    mqtt: null,
    matchmaker: null,
    pc: null,
    dc: null,
    localStream: null,
    partner: null,
    polite: true,
    makingOffer: false,
    ignoreOffer: false,
    isSettingRemoteAnswerPending: false,
    iceBuffer: [],
    pendingSignals: [],
    muted: false,
    partnerMuted: false,
    callStartedAt: 0,
    timerInt: null,
    statsInt: null,
    pingInt: null,
    lastPongAt: 0,
    iceRestartAttempts: 0,
    iceRestartTimer: null,
    searchStartedAt: 0,
    searchInt: null,
    questionIndex: 0,
    mode: 'random',
    roomCode: '',
    ending: false
  };

  var toastTimer = null;
  function toast(message, ms) {
    var el = $('toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, ms || 4200);
  }

  function showScreen(name) {
    state.screen = name;
    ['home', 'search', 'call'].forEach(function (s) {
      $('screen-' + s).classList.toggle('hidden', s !== name);
    });
    window.scrollTo(0, 0);
  }

  function saveProfile() {
    profile.name = $('input-name').value.trim().slice(0, 24);
    store('speakadda.profile', JSON.stringify(profile));
  }

  function renderChips(containerId, items, selectedId, onPick) {
    var box = $(containerId);
    box.innerHTML = '';
    items.forEach(function (item) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip' + (item.id === selectedId ? ' selected' : '');
      btn.textContent = item.label;
      btn.addEventListener('click', function () {
        onPick(item.id);
        renderChips(containerId, items, item.id, onPick);
        saveProfile();
      });
      box.appendChild(btn);
    });
  }

  function topicLabel(id) {
    var t = TOPICS.find(function (x) { return x.id === id; });
    return t ? t.label : 'Daily Life';
  }
  function levelLabel(id) {
    var l = LEVELS.find(function (x) { return x.id === id; });
    return l ? l.label : id;
  }

  // ---------- Signaling ----------
  function ensureMqtt() {
    if (state.mqtt) return state.mqtt;
    var mqtt = new window.MqttLite(BROKERS, { clientId: clientId });
    mqtt.on('error', function () { /* reconnect logic handles recovery */ });
    mqtt.on('close', function () {
      if (state.screen === 'search') setSearchStatus('Connection lost. Reconnecting...');
      if (state.screen === 'call' && state.pc &&
          state.pc.connectionState !== 'connected') {
        setCallStatus('Signaling reconnecting...', '');
      }
    });
    state.mqtt = mqtt;
    mqtt.connect();
    return mqtt;
  }

  function setSearchStatus(text) { $('search-status').textContent = text; }
  function setCallStatus(text, kind) {
    var el = $('call-status');
    el.textContent = text;
    el.className = 'call-status' + (kind ? ' ' + kind : '');
  }

  async function ensureMicrophone() {
    if (state.localStream &&
        state.localStream.getAudioTracks().some(function (t) { return t.readyState === 'live'; })) {
      return state.localStream;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('unsupported');
    }
    state.localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });
    return state.localStream;
  }

  function micErrorMessage(err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
      return 'Microphone permission was denied. Allow the microphone in your browser settings, then try again.';
    }
    if (err && err.name === 'NotFoundError') {
      return 'No microphone was found on this device.';
    }
    if (err && err.message === 'unsupported') {
      return 'This browser does not support microphone calls. Please use a recent Chrome on Android.';
    }
    return 'Could not start your microphone. Please check permission and try again.';
  }

  async function startSearch(mode, roomCode) {
    if (!$('check-age').checked) {
      toast('Please confirm you are 18 or older and agree to the community rules first.');
      return;
    }
    saveProfile();
    state.mode = mode;
    state.roomCode = roomCode || '';
    state.ending = false;

    var btn = $('btn-find');
    btn.disabled = true;
    try {
      await ensureMicrophone();
    } catch (err) {
      toast(micErrorMessage(err), 6000);
      btn.disabled = false;
      return;
    }
    btn.disabled = false;

    showScreen('search');
    $('search-initial').textContent = (profile.name || 'S').charAt(0).toUpperCase();
    $('search-title').textContent = mode === 'room'
      ? 'Waiting in room ' + state.roomCode
      : 'Finding your partner';
    $('search-tip').textContent =
      WARMUP_TIPS[Math.floor(Math.random() * WARMUP_TIPS.length)];
    setSearchStatus('Connecting...');
    state.searchStartedAt = Date.now();
    clearInterval(state.searchInt);
    state.searchInt = setInterval(updateSearchMeta, 1000);
    updateSearchMeta();

    var mqtt = ensureMqtt();
    if (state.matchmaker) state.matchmaker.stop(false);
    state.matchmaker = new window.Matchmaker({
      mqtt: mqtt,
      clientId: clientId,
      profile: {
        name: profile.name || 'Learner',
        level: profile.level,
        topic: profile.topic
      },
      mode: mode,
      roomCode: state.roomCode,
      blocked: blocked,
      onStatus: function (status) {
        if (status === 'connecting-signaling') setSearchStatus('Connecting to the matching service...');
        else if (status === 'searching') {
          setSearchStatus(mode === 'room'
            ? 'Share the room code. Waiting for your partner to join...'
            : 'Looking for a ' + levelLabel(profile.level) + ' partner for ' +
              topicLabel(profile.topic) + '...');
        } else if (status === 'connecting') setSearchStatus('Partner found. Connecting your call...');
      },
      onMatched: function (peer, matchId, isClaimant) {
        onMatched(peer, isClaimant);
      },
      onSignal: function (msg) { handleSignal(msg); }
    });
    state.matchmaker.start();
  }

  function updateSearchMeta() {
    var sec = Math.floor((Date.now() - state.searchStartedAt) / 1000);
    var text = 'Searching for ' + sec + 's';
    if (state.mode === 'random' && sec >= 45) {
      text += ' - still looking. A room code with a friend connects instantly.';
    } else if (state.mode === 'random' && sec >= 12) {
      text += ' - widening the search to more partners';
    }
    $('search-meta').textContent = text;
  }

  function stopSearch(toHome) {
    clearInterval(state.searchInt);
    if (state.matchmaker) { state.matchmaker.stop(false); state.matchmaker = null; }
    if (toHome) showScreen('home');
  }

  // ---------- WebRTC call ----------
  function onMatched(peer, isClaimant) {
    clearInterval(state.searchInt);
    state.partner = peer;
    state.polite = clientId > peer.id; // deterministic perfect-negotiation role
    state.iceBuffer = [];
    state.pendingSignals = [];
    state.iceRestartAttempts = 0;
    state.muted = false;
    state.partnerMuted = false;
    state.lastPongAt = Date.now();

    showScreen('call');
    $('partner-name').textContent = peer.profile.name;
    $('partner-avatar').textContent = peer.profile.name.charAt(0).toUpperCase();
    $('partner-meta').textContent =
      levelLabel(peer.profile.level) + ' - ' + topicLabel(peer.profile.topic);
    $('badge-quality').textContent = '--';
    $('badge-quality').className = 'badge';
    $('badge-timer').textContent = '00:00';
    updateMuteButton();
    resetChat();
    renderTopicCard();
    setCallStatus('Partner found. Connecting your call...', '');
    $('btn-retry-call').classList.add('hidden');

    createPeerConnection(isClaimant);
  }

  async function createPeerConnection(isClaimant) {
    closePeerConnection();
    var iceServers = await buildIceServers();
    if (state.ending || !state.partner) return;
    var pc = new RTCPeerConnection({
      iceServers: iceServers,
      iceCandidatePoolSize: 4,
      bundlePolicy: 'max-bundle'
    });
    state.pc = pc;

    state.localStream.getAudioTracks().forEach(function (track) {
      track.enabled = !state.muted;
      pc.addTrack(track, state.localStream);
    });

    pc.ontrack = function (ev) {
      var audio = $('remote-audio');
      if (audio.srcObject !== ev.streams[0]) audio.srcObject = ev.streams[0];
      playRemoteAudio();
    };

    pc.onicecandidate = function (ev) {
      if (ev.candidate && state.matchmaker) {
        state.matchmaker.sendSignal('ice', { candidate: ev.candidate.toJSON() });
      }
    };

    pc.onnegotiationneeded = async function () {
      try {
        state.makingOffer = true;
        await pc.setLocalDescription();
        if (state.matchmaker) {
          state.matchmaker.sendSignal('offer', { sdp: pc.localDescription });
        }
      } catch (err) {
        // Negotiation errors are retried by the ICE restart path.
      } finally {
        state.makingOffer = false;
      }
    };

    pc.ondatachannel = function (ev) { setupDataChannel(ev.channel); };
    if (isClaimant) setupDataChannel(pc.createDataChannel('chat'));

    pc.onconnectionstatechange = function () {
      if (state.pc !== pc) return;
      var cs = pc.connectionState;
      if (cs === 'connected') {
        state.iceRestartAttempts = 0;
        clearTimeout(state.iceRestartTimer);
        if (!state.callStartedAt) {
          state.callStartedAt = Date.now();
          startCallTimers();
        }
        $('btn-retry-call').classList.add('hidden');
        setCallStatus('Connected. Speak English and enjoy!', 'connected');
        playRemoteAudio();
      } else if (cs === 'connecting') {
        setCallStatus('Connecting your call...', '');
      } else if (cs === 'disconnected') {
        setCallStatus('Connection unstable. Reconnecting...', '');
        scheduleIceRestart(3000);
      } else if (cs === 'failed') {
        scheduleIceRestart(300);
      } else if (cs === 'closed') {
        if (!state.ending) partnerLeft('The call ended.');
      }
    };

    pc.oniceconnectionstatechange = function () {
      if (state.pc !== pc) return;
      if (pc.iceConnectionState === 'failed') scheduleIceRestart(300);
    };

    // Signals that arrived while TURN credentials were being derived.
    var pending = state.pendingSignals.splice(0);
    pending.forEach(function (msg) { handleSignal(msg); });
  }

  function scheduleIceRestart(delayMs) {
    if (state.ending || !state.pc) return;
    if (state.iceRestartTimer) return;
    if (state.iceRestartAttempts >= 3) {
      setCallStatus('Could not connect on this network. Tap Retry call, try Next partner, or switch Wi-Fi/mobile data and retry.', 'failed');
      $('btn-retry-call').classList.remove('hidden');
      $('badge-quality').textContent = 'Failed';
      $('badge-quality').className = 'badge weak';
      return;
    }
    setCallStatus('Reconnecting... attempt ' + (state.iceRestartAttempts + 1) + ' of 3', '');
    state.iceRestartTimer = setTimeout(function () {
      state.iceRestartTimer = null;
      if (state.ending || !state.pc) return;
      if (state.pc.connectionState === 'connected') return;
      state.iceRestartAttempts += 1;
      try {
        state.pc.restartIce();
      } catch (err) {
        // Older browsers: force renegotiation by re-adding a track is unsafe;
        // the failed state message above remains the honest outcome.
      }
      // If restart does not recover, schedule the next bounded attempt.
      setTimeout(function () {
        if (!state.ending && state.pc && state.pc.connectionState !== 'connected') {
          scheduleIceRestart(1500 * state.iceRestartAttempts);
        }
      }, 6000);
    }, delayMs);
  }

  async function handleSignal(msg) {
    var pc = state.pc;
    if (msg.t === 'bye') { partnerLeft('Your partner left the call.'); return; }
    if (msg.t === 'mute') {
      state.partnerMuted = !!msg.muted;
      addSystemMessage(state.partnerMuted
        ? state.partner.profile.name + ' muted their microphone.'
        : state.partner.profile.name + ' unmuted their microphone.');
      return;
    }
    if (!pc) {
      // Peer connection is still being created; queue instead of dropping.
      if (msg.t === 'offer' || msg.t === 'answer' || msg.t === 'ice') {
        state.pendingSignals.push(msg);
      }
      return;
    }

    try {
      if (msg.t === 'offer' || msg.t === 'answer') {
        var description = msg.sdp;
        var readyForOffer = !state.makingOffer &&
          (pc.signalingState === 'stable' || state.isSettingRemoteAnswerPending);
        var offerCollision = description.type === 'offer' && !readyForOffer;
        state.ignoreOffer = !state.polite && offerCollision;
        if (state.ignoreOffer) return;
        state.isSettingRemoteAnswerPending = description.type === 'answer';
        await pc.setRemoteDescription(description);
        state.isSettingRemoteAnswerPending = false;
        await flushIceBuffer();
        if (description.type === 'offer') {
          await pc.setLocalDescription();
          if (state.matchmaker) {
            state.matchmaker.sendSignal('answer', { sdp: pc.localDescription });
          }
        }
      } else if (msg.t === 'ice' && msg.candidate) {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          try { await pc.addIceCandidate(msg.candidate); }
          catch (err) { if (!state.ignoreOffer) throw err; }
        } else {
          state.iceBuffer.push(msg.candidate);
        }
      }
    } catch (err) {
      // A single bad candidate/description must not kill the call;
      // ICE restart recovery handles persistent failures.
    }
  }

  async function flushIceBuffer() {
    var pc = state.pc;
    if (!pc) return;
    var buffered = state.iceBuffer.splice(0);
    for (var i = 0; i < buffered.length; i++) {
      try { await pc.addIceCandidate(buffered[i]); } catch (err) { /* stale candidate */ }
    }
  }

  function playRemoteAudio() {
    var audio = $('remote-audio');
    var promise = audio.play();
    if (promise && promise.catch) {
      promise.catch(function () {
        $('btn-enable-sound').classList.remove('hidden');
      });
    }
  }

  function setupDataChannel(channel) {
    state.dc = channel;
    channel.onopen = function () { state.lastPongAt = Date.now(); };
    channel.onclose = function () {
      if (!state.ending && state.screen === 'call' &&
          state.pc && state.pc.connectionState !== 'connected') {
        partnerLeft('Your partner disconnected.');
      }
    };
    channel.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.t === 'chat') addChatMessage(msg.text, 'them');
      else if (msg.t === 'ping') {
        state.lastPongAt = Date.now();
        sendData({ t: 'pong' });
      } else if (msg.t === 'pong') {
        state.lastPongAt = Date.now();
      } else if (msg.t === 'mute') {
        state.partnerMuted = !!msg.muted;
      }
    };
  }

  function sendData(obj) {
    if (state.dc && state.dc.readyState === 'open') {
      try { state.dc.send(JSON.stringify(obj)); return true; } catch (e) { return false; }
    }
    return false;
  }

  function startCallTimers() {
    clearInterval(state.timerInt);
    clearInterval(state.statsInt);
    clearInterval(state.pingInt);
    state.timerInt = setInterval(function () {
      var sec = Math.floor((Date.now() - state.callStartedAt) / 1000);
      var mm = String(Math.floor(sec / 60)).padStart(2, '0');
      var ss = String(sec % 60).padStart(2, '0');
      $('badge-timer').textContent = mm + ':' + ss;
    }, 500);
    state.statsInt = setInterval(updateQuality, 3000);
    state.pingInt = setInterval(function () {
      sendData({ t: 'ping' });
      if (state.matchmaker) state.matchmaker.sendSignal('ping');
      // Partner-left detection: no pong and no live media for a while.
      if (state.callStartedAt && Date.now() - state.lastPongAt > 20000 &&
          state.pc && state.pc.connectionState !== 'connected') {
        partnerLeft('Your partner disconnected.');
      }
    }, 5000);
  }

  async function updateQuality() {
    if (!state.pc || state.pc.connectionState !== 'connected') return;
    try {
      var stats = await state.pc.getStats();
      var rtt = null, jitter = null, lostRatio = 0;
      stats.forEach(function (report) {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' &&
            report.currentRoundTripTime != null) {
          rtt = report.currentRoundTripTime * 1000;
        }
        if (report.type === 'inbound-rtp' && report.kind === 'audio') {
          if (report.jitter != null) jitter = report.jitter * 1000;
          var received = report.packetsReceived || 0;
          var lost = report.packetsLost || 0;
          if (received + lost > 0) lostRatio = lost / (received + lost);
        }
      });
      var badge = $('badge-quality');
      if (rtt == null) { badge.textContent = 'Connected'; badge.className = 'badge good'; return; }
      var label, cls;
      if (rtt < 180 && lostRatio < 0.03 && (jitter == null || jitter < 30)) {
        label = 'Excellent'; cls = 'badge good';
      } else if (rtt < 400 && lostRatio < 0.08) {
        label = 'Good'; cls = 'badge good';
      } else {
        label = 'Weak'; cls = 'badge weak';
      }
      badge.textContent = label + ' ' + Math.round(rtt) + 'ms';
      badge.className = cls;
    } catch (err) { /* stats are best-effort */ }
  }

  function closePeerConnection() {
    clearTimeout(state.iceRestartTimer);
    state.iceRestartTimer = null;
    if (state.dc) { try { state.dc.close(); } catch (e) { /* ignore */ } state.dc = null; }
    if (state.pc) { try { state.pc.close(); } catch (e) { /* ignore */ } state.pc = null; }
    var audio = $('remote-audio');
    if (audio.srcObject) audio.srcObject = null;
  }

  function cleanupCall(sendBye) {
    state.ending = true;
    clearInterval(state.timerInt);
    clearInterval(state.statsInt);
    clearInterval(state.pingInt);
    state.callStartedAt = 0;
    closePeerConnection();
    if (state.matchmaker) { state.matchmaker.stop(sendBye); state.matchmaker = null; }
    state.partner = null;
  }

  function partnerLeft(message) {
    if (state.ending) return;
    cleanupCall(false);
    toast(message + ' Finding you a new partner...');
    startSearch('random', '');
  }

  function endCallToHome(message) {
    cleanupCall(true);
    if (state.localStream) {
      state.localStream.getTracks().forEach(function (t) { t.stop(); });
      state.localStream = null;
    }
    showScreen('home');
    if (message) toast(message);
  }

  // ---------- Chat + topic card ----------
  function resetChat() {
    $('chat-messages').innerHTML =
      '<p class="chat-empty">Say hello! Use chat only if you get stuck.<br>Never share personal information.</p>';
  }
  function addChatMessage(text, who) {
    var box = $('chat-messages');
    var empty = box.querySelector('.chat-empty');
    if (empty) empty.remove();
    var div = document.createElement('div');
    div.className = 'msg ' + who;
    div.textContent = String(text).slice(0, 300);
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }
  function addSystemMessage(text) { addChatMessage(text, 'system'); }

  function renderTopicCard() {
    var topicId = profile.topic;
    var questions = QUESTIONS[topicId] || QUESTIONS['daily-life'];
    state.questionIndex = Math.floor(Math.random() * questions.length);
    $('topic-label').textContent = topicLabel(topicId);
    $('topic-question').textContent = questions[state.questionIndex];
    var box = $('phrases');
    box.innerHTML = '';
    PHRASES.slice(0, 6).forEach(function (phrase) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'phrase';
      btn.textContent = phrase;
      btn.addEventListener('click', function () {
        $('chat-input').value = phrase;
        $('chat-input').focus();
      });
      box.appendChild(btn);
    });
  }

  function updateMuteButton() {
    var btn = $('btn-mute');
    btn.classList.toggle('active', state.muted);
    btn.querySelector('span').textContent = state.muted ? 'Unmute' : 'Mute';
    btn.setAttribute('aria-label', state.muted ? 'Unmute microphone' : 'Mute microphone');
  }

  // ---------- Wiring ----------
  function init() {
    $('input-name').value = profile.name || '';
    renderChips('chips-level', LEVELS, profile.level, function (id) { profile.level = id; });
    renderChips('chips-topic', TOPICS, profile.topic, function (id) { profile.topic = id; });
    $('input-name').addEventListener('change', saveProfile);

    if (!window.RTCPeerConnection || !navigator.mediaDevices) {
      toast('This browser does not support live audio calls. Please open SpeakAdda in a recent Chrome on Android.', 8000);
    } else if (!window.isSecureContext) {
      toast('Microphone calls need a secure HTTPS page (or localhost).', 8000);
    }

    $('btn-find').addEventListener('click', function () { startSearch('random', ''); });
    $('btn-cancel-search').addEventListener('click', function () {
      stopSearch(true);
      toast('Search cancelled.');
    });

    $('btn-create-room').addEventListener('click', function () {
      var code = window.SpeakAddaSignaling.randomHex(3).toUpperCase();
      $('input-room').value = code;
      var display = $('room-code-display');
      display.textContent = code;
      display.classList.remove('hidden');
      toast('Room code created. Share it with your friend, then tap Join on both phones.');
    });
    $('btn-join-room').addEventListener('click', function () {
      var code = $('input-room').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length < 4) { toast('Enter a room code of at least 4 characters.'); return; }
      startSearch('room', code);
    });

    $('btn-enable-sound').addEventListener('click', function () {
      $('remote-audio').play().then(function () {
        $('btn-enable-sound').classList.add('hidden');
      }).catch(function () {
        toast('Sound is still blocked. Check your media volume and try again.');
      });
    });

    $('btn-mute').addEventListener('click', function () {
      state.muted = !state.muted;
      if (state.localStream) {
        state.localStream.getAudioTracks().forEach(function (t) { t.enabled = !state.muted; });
      }
      updateMuteButton();
      sendData({ t: 'mute', muted: state.muted });
      if (state.matchmaker) state.matchmaker.sendSignal('mute', { muted: state.muted });
    });

    $('btn-retry-call').addEventListener('click', function () {
      if (!state.pc || state.ending) return;
      $('btn-retry-call').classList.add('hidden');
      state.iceRestartAttempts = 0;
      clearTimeout(state.iceRestartTimer);
      state.iceRestartTimer = null;
      setCallStatus('Reconnecting your call...', '');
      try { state.pc.restartIce(); } catch (err) { scheduleIceRestart(300); }
      setTimeout(function () {
        if (!state.ending && state.pc && state.pc.connectionState !== 'connected') {
          scheduleIceRestart(1000);
        }
      }, 8000);
    });
    $('btn-next').addEventListener('click', function () {
      cleanupCall(true);
      toast('Finding your next partner...');
      startSearch('random', '');
    });
    $('btn-end').addEventListener('click', function () {
      endCallToHome('Call ended. Great practice!');
    });
    $('btn-block').addEventListener('click', function () {
      if (state.partner) {
        blocked.add(state.partner.id);
        store('speakadda.blocked', JSON.stringify(Array.from(blocked)));
      }
      endCallToHome('Partner blocked. You will not be matched with them again on this device.');
    });

    var reportBox = $('report-reasons');
    REPORT_REASONS.forEach(function (reason) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = reason;
      btn.addEventListener('click', function () {
        var reports = [];
        try { reports = JSON.parse(store('speakadda.reports') || '[]'); } catch (e) { reports = []; }
        reports.push({
          reason: reason,
          partnerId: state.partner ? state.partner.id : null,
          at: new Date().toISOString()
        });
        store('speakadda.reports', JSON.stringify(reports.slice(-50)));
        if (state.partner) {
          blocked.add(state.partner.id);
          store('speakadda.blocked', JSON.stringify(Array.from(blocked)));
        }
        $('modal-report').classList.add('hidden');
        endCallToHome('Report saved on this device and partner blocked. Thank you for keeping SpeakAdda safe.');
      });
      reportBox.appendChild(btn);
    });
    $('btn-report').addEventListener('click', function () {
      $('modal-report').classList.remove('hidden');
    });
    $('btn-cancel-report').addEventListener('click', function () {
      $('modal-report').classList.add('hidden');
    });

    $('btn-next-question').addEventListener('click', function () {
      var questions = QUESTIONS[profile.topic] || QUESTIONS['daily-life'];
      state.questionIndex = (state.questionIndex + 1) % questions.length;
      $('topic-question').textContent = questions[state.questionIndex];
    });

    $('chat-form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var input = $('chat-input');
      var text = input.value.trim();
      if (!text) return;
      if (sendData({ t: 'chat', text: text })) {
        addChatMessage(text, 'me');
        input.value = '';
      } else {
        toast('Chat is still connecting. Wait a moment and try again.');
      }
    });

    function openRules(ev) {
      if (ev) ev.preventDefault();
      $('modal-rules').classList.remove('hidden');
    }
    $('btn-rules-1').addEventListener('click', openRules);
    $('btn-rules-2').addEventListener('click', openRules);
    $('btn-close-rules').addEventListener('click', function () {
      $('modal-rules').classList.add('hidden');
    });
    document.querySelectorAll('.modal-backdrop').forEach(function (backdrop) {
      backdrop.addEventListener('click', function (ev) {
        if (ev.target === backdrop) backdrop.classList.add('hidden');
      });
    });

    var installPrompt = null;
    window.addEventListener('beforeinstallprompt', function (ev) {
      ev.preventDefault();
      installPrompt = ev;
      $('btn-install').classList.remove('hidden');
    });
    $('btn-install').addEventListener('click', async function () {
      if (!installPrompt) return;
      installPrompt.prompt();
      await installPrompt.userChoice;
      installPrompt = null;
      $('btn-install').classList.add('hidden');
    });

    window.addEventListener('beforeunload', function () {
      if (state.matchmaker && state.partner) state.matchmaker.sendSignal('bye');
    });

    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch(function () { /* PWA is progressive */ });
    }

    // Small hook for automated tests and debugging. No user data exposed.
    window.__speakAdda = {
      getState: function () {
        return {
          screen: state.screen,
          signaling: state.matchmaker ? state.matchmaker.state : 'idle',
          connection: state.pc ? state.pc.connectionState : 'none',
          ice: state.pc ? state.pc.iceConnectionState : 'none',
          dataChannel: state.dc ? state.dc.readyState : 'none',
          partner: state.partner ? state.partner.profile.name : null
        };
      }
    };
  }

  document.addEventListener('DOMContentLoaded', init);
})();
