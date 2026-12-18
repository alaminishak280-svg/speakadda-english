/* SpeakAdda English test peer.
 * Loaded only by test.html (unlinked from the main app). Lets Muse join a
 * room code from a browser with no real microphone: it sends a soft 440 Hz
 * beep so the phone side can hear browser-to-phone audio, and it measures
 * incoming audio level so phone-to-browser audio can be confirmed.
 * State is shown in an on-page overlay and exposed as window.__speakaddaTest.
 */
(function () {
  'use strict';

  var params = new URLSearchParams(window.location.search);
  var room = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  var test = {
    room: room,
    joined: false,
    connectionState: 'new',
    iceConnectionState: 'new',
    incomingLevel: 0,
    peakLevel: 0,
    remoteAudioDetected: false,
    toneStarted: false,
    errors: []
  };
  window.__speakaddaTest = test;

  // ---------- Overlay ----------
  var overlay = document.createElement('div');
  overlay.id = 'test-overlay';
  overlay.style.cssText = [
    'position:fixed', 'top:0', 'left:0', 'right:0', 'z-index:9999',
    'background:#111', 'color:#7CFC9A', 'font:14px/1.5 monospace',
    'padding:8px 12px', 'white-space:pre-wrap', 'word-break:break-word'
  ].join(';');
  function render() {
    overlay.textContent =
      'SPEAKADDA TEST PEER\n' +
      'room: ' + (test.room || '(none)') + '  joined: ' + test.joined + '\n' +
      'connection: ' + test.connectionState +
      '  ice: ' + test.iceConnectionState + '\n' +
      'incoming level: ' + test.incomingLevel.toFixed(4) +
      '  peak: ' + test.peakLevel.toFixed(4) + '\n' +
      'remote audio detected: ' + (test.remoteAudioDetected ? 'YES' : 'no') +
      '  tone sent: ' + (test.toneStarted ? 'yes' : 'no') +
      (test.errors.length ? '\nerrors: ' + test.errors.join(' | ') : '');
  }
  function mountOverlay() {
    if (!overlay.parentNode && document.body) document.body.appendChild(overlay);
    render();
  }
  if (document.body) mountOverlay();
  else document.addEventListener('DOMContentLoaded', mountOverlay);
  setInterval(render, 250);

  // ---------- Fake microphone: soft pulsing 440 Hz beep ----------
  var toneCtx = null;
  function makeToneStream() {
    var Ctx = window.AudioContext || window.webkitAudioContext;
    toneCtx = new Ctx();
    var osc = toneCtx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 440;
    var gain = toneCtx.createGain();
    gain.gain.value = 0.0;
    // Pulse: 0.6 s beep at gain 0.05, then 1.4 s silence, repeating.
    var t0 = toneCtx.currentTime + 0.1;
    for (var i = 0; i < 600; i++) {
      var start = t0 + i * 2;
      gain.gain.setValueAtTime(0.05, start);
      gain.gain.setValueAtTime(0.0, start + 0.6);
    }
    var dest = toneCtx.createMediaStreamDestination();
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    test.toneStarted = true;
    var resume = function () {
      if (toneCtx && toneCtx.state === 'suspended') toneCtx.resume().catch(function () {});
    };
    resume();
    setInterval(resume, 1000);
    document.addEventListener('click', resume);
    return dest.stream;
  }

  if (!navigator.mediaDevices) {
    try {
      Object.defineProperty(navigator, 'mediaDevices', { value: {}, configurable: true });
    } catch (e) { test.errors.push('no mediaDevices: ' + e.message); }
  }
  if (navigator.mediaDevices) {
    navigator.mediaDevices.getUserMedia = function (constraints) {
      // Ignore the app's audio processing constraints; we generate audio.
      void constraints;
      try {
        return Promise.resolve(makeToneStream());
      } catch (e) {
        test.errors.push('tone: ' + e.message);
        return Promise.reject(e);
      }
    };
  }

  // ---------- Wrap RTCPeerConnection to observe the call ----------
  var OrigPC = window.RTCPeerConnection;
  if (OrigPC) {
    var analyserCtx = null;
    function watchRemoteStream(stream) {
      try {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!analyserCtx) analyserCtx = new Ctx();
        var resume = function () {
          if (analyserCtx.state === 'suspended') analyserCtx.resume().catch(function () {});
        };
        resume();
        setInterval(resume, 1000);
        document.addEventListener('click', resume);
        var source = analyserCtx.createMediaStreamSource(stream);
        var analyser = analyserCtx.createAnalyser();
        analyser.fftSize = 2048;
        var sink = analyserCtx.createGain();
        sink.gain.value = 0; // pull audio through without playing it aloud
        source.connect(analyser);
        analyser.connect(sink);
        sink.connect(analyserCtx.destination);
        var buf = new Float32Array(analyser.fftSize);
        setInterval(function () {
          analyser.getFloatTimeDomainData(buf);
          var sum = 0;
          for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          var rms = Math.sqrt(sum / buf.length);
          test.incomingLevel = rms;
          if (rms > test.peakLevel) test.peakLevel = rms;
          if (rms > 0.01) test.remoteAudioDetected = true;
        }, 100);
      } catch (e) {
        test.errors.push('analyser: ' + e.message);
      }
    }

    function WrappedPC(config) {
      var pc = new OrigPC(config);
      pc.addEventListener('connectionstatechange', function () {
        test.connectionState = pc.connectionState;
        render();
      });
      pc.addEventListener('iceconnectionstatechange', function () {
        test.iceConnectionState = pc.iceConnectionState;
        render();
      });
      pc.addEventListener('track', function (ev) {
        if (ev.streams && ev.streams[0]) watchRemoteStream(ev.streams[0]);
      });
      return pc;
    }
    WrappedPC.prototype = OrigPC.prototype;
    if (OrigPC.generateCertificate) {
      WrappedPC.generateCertificate = OrigPC.generateCertificate.bind(OrigPC);
    }
    window.RTCPeerConnection = WrappedPC;
  } else {
    test.errors.push('RTCPeerConnection unsupported');
  }

  // ---------- Auto-fill and join ----------
  function autoJoin() {
    var name = document.getElementById('input-name');
    if (name) {
      name.value = 'Muse Test';
      name.dispatchEvent(new Event('change', { bubbles: true }));
    }
    // Test peer is operated by Muse for a scheduled call test with the app
    // owner, so the 18+/rules confirmation is pre-checked here.
    var age = document.getElementById('check-age');
    if (age) age.checked = true;
    if (room.length >= 4) {
      var roomInput = document.getElementById('input-room');
      var joinBtn = document.getElementById('btn-join-room');
      if (roomInput && joinBtn) {
        roomInput.value = room;
        joinBtn.click();
        test.joined = true;
        render();
      }
    }
  }
  window.addEventListener('load', function () { setTimeout(autoJoin, 400); });
})();
