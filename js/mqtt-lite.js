/*
 * MqttLite - a tiny MQTT 3.1.1 client over WebSocket.
 * Written for SpeakAdda English so the app needs no CDN, no build step,
 * and no third-party JavaScript dependency for signaling.
 * Supports: CONNECT, SUBSCRIBE, PUBLISH (QoS 0 and 1), PING, DISCONNECT,
 * automatic reconnect with backoff, and re-subscription after reconnect.
 * Works in browsers and in Node 22+ (global WebSocket).
 */
(function (global) {
  'use strict';

  var enc = new TextEncoder();
  var dec = new TextDecoder();

  function encodeRemainingLength(len) {
    var out = [];
    do {
      var b = len % 128;
      len = Math.floor(len / 128);
      if (len > 0) b |= 0x80;
      out.push(b);
    } while (len > 0);
    return out;
  }

  function encodeString(str) {
    var bytes = enc.encode(str);
    var out = new Uint8Array(2 + bytes.length);
    out[0] = (bytes.length >> 8) & 0xff;
    out[1] = bytes.length & 0xff;
    out.set(bytes, 2);
    return out;
  }

  function concat(parts) {
    var total = 0;
    parts.forEach(function (p) { total += p.length; });
    var out = new Uint8Array(total);
    var off = 0;
    parts.forEach(function (p) { out.set(p, off); off += p.length; });
    return out;
  }

  function packet(typeFlags, body) {
    var head = [typeFlags].concat(encodeRemainingLength(body.length));
    return concat([new Uint8Array(head), body]);
  }

  function randomId(prefix) {
    var bytes = new Uint8Array(8);
    (global.crypto || require('crypto').webcrypto).getRandomValues(bytes);
    var hex = Array.from(bytes).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
    return prefix + hex;
  }

  function MqttLite(urls, options) {
    options = options || {};
    this.urls = Array.isArray(urls) ? urls.slice() : [urls];
    this.urlIndex = 0;
    this.clientId = options.clientId || randomId('sa-');
    this.keepAliveSec = options.keepAliveSec || 30;
    this.ws = null;
    this.connected = false;
    this.closedByUser = false;
    this.subscriptions = new Map(); // topic -> qos
    this.handlers = { connect: [], message: [], close: [], error: [] };
    this.buffer = new Uint8Array(0);
    this.packetId = 1;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.lastPacketAt = 0;
  }

  MqttLite.prototype.on = function (event, fn) {
    this.handlers[event].push(fn);
    return this;
  };

  MqttLite.prototype.emit = function (event) {
    var args = Array.prototype.slice.call(arguments, 1);
    this.handlers[event].forEach(function (fn) {
      try { fn.apply(null, args); } catch (e) { /* handler errors must not kill the socket */ }
    });
  };

  MqttLite.prototype.connect = function () {
    var self = this;
    this.closedByUser = false;
    var url = this.urls[this.urlIndex % this.urls.length];
    var ws;
    try {
      ws = new WebSocket(url, ['mqtt']);
    } catch (e) {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';

    ws.onopen = function () {
      // CONNECT packet: protocol "MQTT", level 4, clean session, keepalive.
      var variable = concat([
        encodeString('MQTT'),
        new Uint8Array([4, 0x02, (self.keepAliveSec >> 8) & 0xff, self.keepAliveSec & 0xff])
      ]);
      var payload = encodeString(self.clientId);
      self.sendRaw(packet(0x10, concat([variable, payload])));
    };

    ws.onmessage = function (ev) {
      var chunk = new Uint8Array(ev.data);
      self.buffer = concat([self.buffer, chunk]);
      self.drainBuffer();
    };

    ws.onerror = function () {
      self.emit('error', new Error('WebSocket error for ' + url));
    };

    ws.onclose = function () {
      var wasConnected = self.connected;
      self.connected = false;
      self.stopPing();
      self.emit('close', wasConnected);
      if (!self.closedByUser) {
        // Rotate to the next broker URL on every failed/dropped connection.
        self.urlIndex += 1;
        self.scheduleReconnect();
      }
    };
  };

  MqttLite.prototype.scheduleReconnect = function () {
    var self = this;
    if (this.reconnectTimer || this.closedByUser) return;
    var delay = Math.min(15000, 800 * Math.pow(1.7, this.reconnectAttempt));
    delay += Math.random() * 400;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(function () {
      self.reconnectTimer = null;
      self.connect();
    }, delay);
  };

  MqttLite.prototype.sendRaw = function (bytes) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(bytes);
      this.lastPacketAt = Date.now();
      return true;
    }
    return false;
  };

  MqttLite.prototype.startPing = function () {
    var self = this;
    this.stopPing();
    this.pingTimer = setInterval(function () {
      if (Date.now() - self.lastPacketAt > (self.keepAliveSec * 1000) / 2) {
        self.sendRaw(new Uint8Array([0xc0, 0x00])); // PINGREQ
      }
    }, 5000);
  };

  MqttLite.prototype.stopPing = function () {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  };

  MqttLite.prototype.subscribe = function (topic, qos) {
    qos = qos == null ? 1 : qos;
    this.subscriptions.set(topic, qos);
    if (this.connected) this.sendSubscribe(topic, qos);
  };

  MqttLite.prototype.unsubscribe = function (topic) {
    this.subscriptions.delete(topic);
    if (!this.connected) return;
    var id = this.nextPacketId();
    var body = concat([
      new Uint8Array([(id >> 8) & 0xff, id & 0xff]),
      encodeString(topic)
    ]);
    this.sendRaw(packet(0xa2, body));
  };

  MqttLite.prototype.sendSubscribe = function (topic, qos) {
    var id = this.nextPacketId();
    var body = concat([
      new Uint8Array([(id >> 8) & 0xff, id & 0xff]),
      encodeString(topic),
      new Uint8Array([qos])
    ]);
    this.sendRaw(packet(0x82, body));
  };

  MqttLite.prototype.nextPacketId = function () {
    this.packetId = (this.packetId % 65535) + 1;
    return this.packetId;
  };

  MqttLite.prototype.publish = function (topic, payload, qos) {
    qos = qos == null ? 1 : qos;
    if (!this.connected) return false;
    var payloadBytes = typeof payload === 'string' ? enc.encode(payload) : payload;
    var parts = [encodeString(topic)];
    if (qos > 0) {
      var id = this.nextPacketId();
      parts.push(new Uint8Array([(id >> 8) & 0xff, id & 0xff]));
    }
    parts.push(payloadBytes);
    return this.sendRaw(packet(0x30 | (qos << 1), concat(parts)));
  };

  MqttLite.prototype.disconnect = function () {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopPing();
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(new Uint8Array([0xe0, 0x00])); } catch (e) { /* ignore */ }
    }
    if (this.ws) {
      try { this.ws.close(); } catch (e) { /* ignore */ }
    }
    this.connected = false;
  };

  MqttLite.prototype.drainBuffer = function () {
    for (;;) {
      if (this.buffer.length < 2) return;
      // Decode remaining length.
      var multiplier = 1;
      var remaining = 0;
      var pos = 1;
      var digit;
      do {
        if (pos >= this.buffer.length) return; // incomplete header
        digit = this.buffer[pos++];
        remaining += (digit & 0x7f) * multiplier;
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) { this.buffer = new Uint8Array(0); return; }
      } while ((digit & 0x80) !== 0);
      if (this.buffer.length < pos + remaining) return; // incomplete packet
      var header = this.buffer[0];
      var body = this.buffer.slice(pos, pos + remaining);
      this.buffer = this.buffer.slice(pos + remaining);
      this.handlePacket(header, body);
    }
  };

  MqttLite.prototype.handlePacket = function (header, body) {
    var type = header >> 4;
    this.lastPacketAt = Date.now();
    if (type === 2) { // CONNACK
      var returnCode = body.length > 1 ? body[1] : 0;
      if (returnCode !== 0) {
        this.emit('error', new Error('Broker refused connection, code ' + returnCode));
        if (this.ws) this.ws.close();
        return;
      }
      this.connected = true;
      this.reconnectAttempt = 0;
      this.startPing();
      var self = this;
      this.subscriptions.forEach(function (qos, topic) { self.sendSubscribe(topic, qos); });
      this.emit('connect', this.urls[this.urlIndex % this.urls.length]);
    } else if (type === 3) { // PUBLISH
      var qos = (header >> 1) & 0x03;
      if (body.length < 2) return;
      var topicLen = (body[0] << 8) | body[1];
      var topic = dec.decode(body.slice(2, 2 + topicLen));
      var offset = 2 + topicLen;
      var packetId = null;
      if (qos > 0) {
        packetId = (body[offset] << 8) | body[offset + 1];
        offset += 2;
      }
      var payload = dec.decode(body.slice(offset));
      if (qos === 1 && packetId != null) {
        this.sendRaw(packet(0x40, new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff])));
      }
      this.emit('message', topic, payload);
    }
    // SUBACK (9), PUBACK (4), PINGRESP (13) need no action.
  };

  global.MqttLite = MqttLite;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { MqttLite: MqttLite, randomId: randomId };
  }
})(typeof window !== 'undefined' ? window : globalThis);
