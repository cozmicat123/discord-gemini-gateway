import {
  USER_AGENT,
  getSuperPropertiesBase64,
  getTimezone,
} from "./super_properties.mjs";

const MAX_RETRY_WAIT_MS = 8000;
const DISCORD_EPOCH_MS = 1420070400000n;
let nonceSeq = 0n;

export function generateNonce(nowMs = Date.now()) {
  const ts = BigInt(Math.max(0, Math.floor(nowMs)));
  const rel = ts > DISCORD_EPOCH_MS ? ts - DISCORD_EPOCH_MS : 0n;
  nonceSeq = (nonceSeq + 1n) & 0x3fffffn;
  return ((rel << 22n) | nonceSeq).toString();
}
const MAX_GET_ATTEMPTS = 4;
const MAX_WRITE_CONNECT_ATTEMPTS = 3;
const PRECONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function retryBackoffMs(attempt) {
  const base = Math.min(6000, 500 << Math.min(attempt, 4));
  return base + Math.floor(Math.random() * 300);
}

function safeToRetryWrite(err) {
  const code = err?.cause?.code || err?.code;
  return Boolean(code && PRECONNECT_ERROR_CODES.has(code));
}

function parseRetryAfterMs(res, bodyText) {
  const h = res.headers.get("retry-after");
  if (h) {
    const v = Number.parseFloat(h);
    if (Number.isFinite(v)) return Math.ceil(v * 1000);
  }
  if (bodyText) {
    try {
      const obj = JSON.parse(bodyText);
      if (typeof obj.retry_after === "number" && Number.isFinite(obj.retry_after)) {
        return Math.ceil(obj.retry_after * 1000);
      }
    } catch {}
  }
  const reset = res.headers.get("x-ratelimit-reset-after");
  if (reset) {
    const v = Number.parseFloat(reset);
    if (Number.isFinite(v)) return Math.ceil(v * 1000);
  }
  return 1000;
}

export class HttpError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}: ${String(body || "").slice(0, 300)}`);
    this.name = "HttpError";
    this.status = status;
    this.body = String(body || "");
    this.discordCode = null;
    this.discordMessage = null;
    try {
      const parsed = JSON.parse(this.body);
      if (typeof parsed?.code === "number") this.discordCode = parsed.code;
      if (typeof parsed?.message === "string") this.discordMessage = parsed.message;
    } catch {}
  }

  get isUnauthorized() {
    return this.status === 401;
  }

  get isAccountLimited() {
    return this.status === 403 && this.discordCode === 340013;
  }

  get isVerificationRequired() {
    return this.status === 403 && this.discordCode === 40002;
  }

  get isMissingPermissions() {
    return this.status === 403 && (this.discordCode === 50013 || this.discordCode === 50001);
  }

  get isCaptchaRequired() {
    return this.status === 400 && /"captcha_key"/i.test(this.body);
  }

  get isAutoModBlock() {
    return this.discordCode === 200000 || this.discordCode === 200001;
  }

  get isUnknownMessage() {
    return (
      this.discordCode === 10008 ||
      (this.discordCode === 50035 && this.body.includes("MESSAGE_REFERENCE_UNKNOWN_MESSAGE"))
    );
  }
}

export function splitMessage(text, maxLen = 2000) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const parts = [];
  let rem = clean;
  while (rem.length > maxLen) {
    let cut = rem.lastIndexOf("\n", maxLen);
    if (cut < Math.floor(maxLen * 0.5)) cut = rem.lastIndexOf(" ", maxLen);
    if (cut < Math.floor(maxLen * 0.5)) cut = maxLen;
    parts.push(rem.slice(0, cut).trimEnd());
    rem = rem.slice(cut).trimStart();
  }
  if (rem) parts.push(rem);
  return parts;
}

export class UserDiscordApiClient {
  constructor(token, { baseUrl = "https://discord.com/api/v10", timeoutMs = 35000 } = {}) {
    this.token = token;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.routeResetAt = new Map();
  }

  _routeKey(method, path) {
    const base = String(path || "").split("?")[0];
    return `${method}:${base
      .replace(/\/messages\/\d+\/reactions\/[^/]+\/@me$/, "/messages/:id/reactions/:emoji/@me")
      .replace(/\/messages\/\d+$/, "/messages/:id")}`;
  }

  _pruneRouteResets(now) {
    if (this.routeResetAt.size <= 32) return;
    for (const [k, until] of this.routeResetAt.entries()) {
      if (until <= now) this.routeResetAt.delete(k);
    }
  }

  _headers(hasJsonBody) {
    const h = {
      Authorization: this.token,
      "User-Agent": USER_AGENT,
      "X-Super-Properties": getSuperPropertiesBase64(),
      "X-Discord-Locale": "en-US",
      "X-Discord-Timezone": getTimezone(),
      "Accept-Language": "en-US,en;q=0.9",
    };
    if (hasJsonBody) h["Content-Type"] = "application/json; charset=utf-8";
    return h;
  }

  async request(method, path, bodyObj = null) {
    const upper = method.toUpperCase();
    const idempotent = upper === "GET" || upper === "HEAD";
    const maxAttempts = idempotent ? MAX_GET_ATTEMPTS : MAX_WRITE_CONNECT_ATTEMPTS;
    let rateLimitRetries = 0;
    let lastNetErr = null;

    const hasBody = bodyObj !== null;
    const serialized = hasBody ? JSON.stringify(bodyObj) : undefined;

    const rKey = this._routeKey(upper, path);
    this._pruneRouteResets(Date.now());
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await sleep(retryBackoffMs(attempt));
      const waitUntil = this.routeResetAt.get(rKey) || 0;
      if (waitUntil > Date.now()) {
        const waitMs = Math.min(MAX_RETRY_WAIT_MS, waitUntil - Date.now());
        if (waitMs > 0) await sleep(waitMs);
      } else if (waitUntil > 0) {
        this.routeResetAt.delete(rKey);
      }
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method: upper,
          headers: this._headers(hasBody),
          body: serialized,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const rem = res.headers.get("x-ratelimit-remaining");
        const resetAfter = res.headers.get("x-ratelimit-reset-after");
        if (rem !== null && Number.parseInt(rem, 10) <= 0 && resetAfter !== null) {
          const secs = Number.parseFloat(resetAfter);
          if (Number.isFinite(secs) && secs > 0) {
            this.routeResetAt.set(
              rKey,
              Date.now() + Math.min(MAX_RETRY_WAIT_MS, Math.ceil(secs * 1000) + 50)
            );
          }
        }
        const text = await res.text();
        if (res.ok) {
          if (!text) return null;
          try {
            return JSON.parse(text);
          } catch {
            return text;
          }
        }
        if (res.status === 429) {
          const retryAfter = parseRetryAfterMs(res, text);
          const maxRl = idempotent ? 2 : 1;
          if (retryAfter <= MAX_RETRY_WAIT_MS && rateLimitRetries < maxRl) {
            rateLimitRetries++;
            await sleep(retryAfter);
            attempt--;
            continue;
          }
        }
        if (idempotent && res.status >= 500 && attempt + 1 < maxAttempts) {
          continue;
        }
        throw new HttpError(res.status, text);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        lastNetErr = err;
        if (!idempotent && !safeToRetryWrite(err)) throw err;
        if (attempt + 1 >= maxAttempts) throw err;
      }
    }
    throw lastNetErr || new Error("Discord API request failed after retries");
  }

  fetchCurrentUser() {
    return this.request("GET", "/users/@me");
  }

  fetchChannel(channelId) {
    return this.request("GET", `/channels/${encodeURIComponent(channelId)}`);
  }

  fetchGuildEmojis(guildId) {
    return this.request("GET", `/guilds/${encodeURIComponent(guildId)}/emojis`);
  }

  fetchMessages(channelId, limit = 25) {
    const n = Math.max(1, Math.min(50, limit));
    return this.request("GET", `/channels/${encodeURIComponent(channelId)}/messages?limit=${n}`);
  }

  triggerTyping(channelId) {
    return this.request("POST", `/channels/${encodeURIComponent(channelId)}/typing`, {});
  }

  addReaction(channelId, messageId, emoji) {
    return this.request(
      "PUT",
      `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}/@me`,
      null
    );
  }

  removeOwnReaction(channelId, messageId, emoji) {
    return this.request(
      "DELETE",
      `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}/@me`,
      null
    );
  }

  deleteMessage(channelId, messageId) {
    return this.request(
      "DELETE",
      `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
      null
    );
  }

  async sendMessage(
    channelId,
    content,
    { replyToMessageId = null, replyToGuildId = null, allowedMentions = undefined } = {}
  ) {
    const chunks = splitMessage(content, 2000);
    const sent = [];
    for (let i = 0; i < chunks.length; i++) {
      const payload = {
        content: chunks[i],
        nonce: generateNonce(),
        flags: 0,
      };
      if (allowedMentions !== undefined) {
        payload.allowed_mentions = allowedMentions;
      }
      if (i === 0 && replyToMessageId) {
        payload.message_reference = {
          message_id: replyToMessageId,
          channel_id: channelId,
        };
        if (replyToGuildId) payload.message_reference.guild_id = replyToGuildId;
      }
      const res = await this.request(
        "POST",
        `/channels/${encodeURIComponent(channelId)}/messages`,
        payload
      );
      sent.push(res);
    }
    return sent;
  }
}
