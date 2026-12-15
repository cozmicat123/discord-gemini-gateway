import { EventEmitter } from "node:events";
import {
  USER_AGENT,
  getGatewayIdentifyProperties,
  getSuperPropertiesBase64,
} from "./super_properties.mjs";
import { GatewayZlibStream } from "./zlib_stream.mjs";

const DEFAULT_URL = "wss://gateway.discord.gg/?v=10&encoding=json&compress=zlib-stream";
const CAPABILITIES = 1734653;
const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;
const OP_GUILD_SUBSCRIBE = 14;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 45000;
const HELLO_TIMEOUT_MS = 15000;
const MAX_BACKOFF_MS = 30000;

// Matches reference/aegires-api/GatewayClient.java (omits unused GUILD_MESSAGE_TYPING).
export const DEFAULT_USER_INTENTS =
  (1 << 0) | // GUILDS
  (1 << 9) | // GUILD_MESSAGES
  (1 << 10) | // GUILD_MESSAGE_REACTIONS
  (1 << 12) | // DIRECT_MESSAGES
  (1 << 13) | // DIRECT_MESSAGE_REACTIONS
  (1 << 15); // MESSAGE_CONTENT

export class UserDiscordGatewayClient extends EventEmitter {
  constructor(token, { url = DEFAULT_URL, intents = DEFAULT_USER_INTENTS, sendIntents = false } = {}) {
    super();
    this.token = token;
    this.defaultUrl = url;
    this.intents = intents;
    this.sendIntents = Boolean(sendIntents);

    this.shouldConnect = false;
    this.running = false;
    this.ready = false;
    this.ws = null;
    this.socketGen = 0;
    this.attempt = 0;
    this.resumeFailures = 0;

    this.lastSeq = -1;
    this.sessionId = null;
    this.resumeUrl = null;

    this.helloTimer = null;
    this.heartbeatTimer = null;
    this.heartbeatJitterTimer = null;
    this.heartbeatAcked = true;
    this.reconnectTimer = null;

    this.activeChannels = new Map();
    this.zlib = new GatewayZlibStream(
      (json) => this._handlePayload(json),
      (err) => this._closeAndReconnect(this.ws, `zlib error: ${err.message}`),
      (err) => this.emit("warn", `dispatch handler error: ${err?.message || err}`)
    );
  }

  connect() {
    if (this.shouldConnect) return;
    this.shouldConnect = true;
    this.attempt = 0;
    this._doConnect();
  }

  shutdown() {
    this.shouldConnect = false;
    this.running = false;
    this.ready = false;
    this.socketGen++;
    this._clearHelloTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._stopHeartbeat();
    if (this.ws) {
      try {
        this.ws.close(1000, "shutdown");
      } catch {}
      this.ws = null;
    }
    this.zlib.end();
  }

  subscribeChannel(guildId, channelId) {
    const group = guildId || "";
    if (channelId) {
      this.activeChannels.delete(channelId);
      this.activeChannels.set(channelId, group);
      while (this.activeChannels.size > 20) {
        const oldest = this.activeChannels.keys().next().value;
        if (!oldest || oldest === channelId) break;
        this.activeChannels.delete(oldest);
      }
    }
    if (this.ready && guildId) {
      this._sendSubscription(guildId);
    }
  }

  _sendSubscription(guildId) {
    if (!this.ready || !guildId) return;
    const channelsObj = {};
    for (const [chId, g] of this.activeChannels.entries()) {
      if (g === guildId) channelsObj[chId] = [[0, 99]];
    }
    if (Object.keys(channelsObj).length === 0) return;
    this._send(OP_GUILD_SUBSCRIBE, {
      guild_id: guildId,
      typing: true,
      activities: true,
      threads: true,
      channels: channelsObj,
    });
  }

  _resubscribeAll() {
    const guilds = new Set();
    for (const group of this.activeChannels.values()) {
      if (group) guilds.add(group);
    }
    for (const guildId of guilds) this._sendSubscription(guildId);
  }

  _clearHelloTimer() {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
  }

  _doConnect() {
    if (!this.shouldConnect) return;
    this.running = true;
    this.attempt++;
    this._stopHeartbeat();
    this._clearHelloTimer();
    this.zlib.reset();

    if (this.ws) {
      this.socketGen++;
      try {
        this.ws.close(4000, "replacing");
      } catch {}
      this.ws = null;
    }

    if (this.resumeFailures >= 2 && this.resumeUrl) {
      this.resumeUrl = null;
      this.resumeFailures = 0;
    }

    const gen = ++this.socketGen;
    const targetUrl = this.resumeUrl || this.defaultUrl;
    const ws = new WebSocket(targetUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        "X-Super-Properties": getSuperPropertiesBase64(),
      },
    });
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    const live = () => gen === this.socketGen;

    this.helloTimer = setTimeout(() => {
      this.helloTimer = null;
      if (!live()) return;
      if (this.resumeUrl) this.resumeFailures++;
      this._closeAndReconnect(ws, "hello timeout");
    }, HELLO_TIMEOUT_MS);

    ws.addEventListener("open", () => {
      if (!live()) return;
      this.emit("open", targetUrl);
    });

    ws.addEventListener("message", (ev) => {
      if (!live()) return;
      const data = ev.data;
      if (typeof data === "string") {
        this._handlePayload(data);
      } else if (data instanceof ArrayBuffer) {
        this.zlib.feed(Buffer.from(data));
      } else if (ArrayBuffer.isView(data)) {
        this.zlib.feed(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      }
    });

    ws.addEventListener("close", (ev) => {
      if (!live()) return;
      this._clearHelloTimer();
      const code = ev.code;
      const reason = ev.reason || "";
      if (code === 4004 || (code >= 4010 && code <= 4015)) {
        this.shouldConnect = false;
        this._onDisconnected(`fatal close (${code}${reason ? `: ${reason}` : ""})`, true);
        return;
      }
      let minBackoffMs = 0;
      if (code === 4003 || code === 4007 || code === 4009) {
        this._dropSession();
        if (code === 4003) minBackoffMs = 4000;
      } else if (this.resumeUrl && !this.ready) {
        this.resumeFailures++;
      }
      this._onDisconnected(`closed (${code}${reason ? `: ${reason}` : ""})`, false, minBackoffMs);
    });

    ws.addEventListener("error", (ev) => {
      if (!live()) return;
      const msg = ev?.message || ev?.error?.message || "socket error";
      this.emit("warn", `gateway error: ${msg}`);
    });
  }

  _closeAndReconnect(ws, reason) {
    this.socketGen++;
    this._clearHelloTimer();
    if (ws) {
      try {
        ws.close(4000, reason.slice(0, 100));
      } catch {}
    }
    this.ws = null;
    this._onDisconnected(reason, false);
  }

  _onDisconnected(reason, fatal, minBackoffMs = 0) {
    this.running = false;
    this.ready = false;
    this._stopHeartbeat();
    this._clearHelloTimer();
    this.emit("disconnected", { reason, fatal });
    if (fatal || !this.shouldConnect) return;
    const base = Math.max(minBackoffMs, Math.min(MAX_BACKOFF_MS, 1000 << Math.min(this.attempt, 5)));
    const backoff = base + Math.floor(Math.random() * 750);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._doConnect();
    }, backoff);
  }

  _handlePayload(raw) {
    let p;
    try {
      p = JSON.parse(raw);
    } catch {
      return;
    }
    switch (p.op) {
      case OP_HELLO:
        this._clearHelloTimer();
        this._onHello(p.d);
        break;
      case OP_HEARTBEAT:
        this._sendHeartbeat();
        break;
      case OP_HEARTBEAT_ACK:
        this.heartbeatAcked = true;
        break;
      case OP_RECONNECT:
        this._closeAndReconnect(this.ws, "op7 reconnect");
        break;
      case OP_INVALID_SESSION:
        if (!p.d) this._dropSession();
        this._closeAndReconnect(this.ws, "op9 invalid session");
        break;
      case OP_DISPATCH:
        this._onDispatch(p, p.d);
        break;
    }
  }

  _onHello(d) {
    const interval =
      d && typeof d.heartbeat_interval === "number"
        ? d.heartbeat_interval
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
    this._startHeartbeat(interval);

    if (this.sessionId && this.lastSeq >= 0) {
      this._send(OP_RESUME, {
        token: this.token,
        session_id: this.sessionId,
        seq: this.lastSeq,
      });
      return;
    }

    const identify = {
      token: this.token,
      properties: getGatewayIdentifyProperties(),
      capabilities: CAPABILITIES,
      client_state: {
        guild_versions: {},
        api_code_version: 0,
      },
    };
    if (this.sendIntents) identify.intents = this.intents;
    this._send(OP_IDENTIFY, identify);
  }

  _onDispatch(p, d) {
    if (typeof p.s === "number") this.lastSeq = p.s;
    const type = p.t || "";
    if (type === "READY" || type === "RESUMED") {
      if (type === "READY" && d) {
        if (d.session_id) this.sessionId = d.session_id;
        if (d.resume_gateway_url) {
          const base = String(d.resume_gateway_url).replace(/\/+$/, "");
          this.resumeUrl = `${base}/?v=10&encoding=json&compress=zlib-stream`;
        }
      }
      this.ready = true;
      this.attempt = 0;
      this.resumeFailures = 0;
      this._resubscribeAll();
      this.emit("ready", { type, data: d });
    }
    this.emit("dispatch", { type, data: d });
  }

  _dropSession() {
    this.sessionId = null;
    this.resumeUrl = null;
    this.lastSeq = -1;
    this.resumeFailures = 0;
  }

  _sendHeartbeat() {
    this._send(OP_HEARTBEAT, this.lastSeq < 0 ? null : this.lastSeq);
  }

  _startHeartbeat(intervalMs) {
    this._stopHeartbeat();
    this.heartbeatAcked = true;
    const jitter = Math.floor(intervalMs * Math.random());
    const tick = () => {
      if (!this.running) return;
      if (!this.heartbeatAcked) {
        this._closeAndReconnect(this.ws, "heartbeat timeout");
        return;
      }
      this.heartbeatAcked = false;
      this._sendHeartbeat();
    };
    this.heartbeatJitterTimer = setTimeout(() => {
      this.heartbeatJitterTimer = null;
      tick();
      if (this.running) {
        this.heartbeatTimer = setInterval(tick, intervalMs);
      }
    }, jitter);
  }

  _stopHeartbeat() {
    if (this.heartbeatJitterTimer) {
      clearTimeout(this.heartbeatJitterTimer);
      this.heartbeatJitterTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _send(op, d) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ op, d: d === undefined ? null : d }));
  }
}
