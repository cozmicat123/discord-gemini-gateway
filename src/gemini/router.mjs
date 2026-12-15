import { ACTION_JSON_SCHEMA, parseStructuredAction } from "./schema.mjs";

export const DEFAULT_GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

const HEAVY_PATTERN = new RegExp(
  "\\x60{3}|stack\\s*trace|traceback|exception|compile|algorithm|architecture|explain\\s+why|compare\\s+",
  "i"
);

export const SAFETY_SETTINGS_OFF = Object.freeze([
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
]);

export function parseModelSpec(spec, defaultLevel = "MINIMAL") {
  const raw = String(spec || "").trim();
  const idx = raw.lastIndexOf(":");
  if (idx > 0) {
    return {
      model: raw.slice(0, idx).trim(),
      thinkingLevel: raw.slice(idx + 1).trim().toUpperCase() || defaultLevel,
    };
  }
  return { model: raw, thinkingLevel: defaultLevel };
}

// Google AI Studio free-tier daily quotas reset at midnight Pacific time (America/Los_Angeles).
export function msUntilNextPacificMidnight(nowMs = Date.now()) {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
    const h = Number.parseInt(parts.hour, 10) % 24;
    const m = Number.parseInt(parts.minute, 10) || 0;
    const s = Number.parseInt(parts.second, 10) || 0;
    const elapsedSec = h * 3600 + m * 60 + s;
    // Add 5-minute buffer past midnight to avoid boundary race.
    const remSec = Math.max(300, 86400 - elapsedSec + 300);
    return remSec * 1000;
  } catch {
    return 6 * 60 * 60 * 1000;
  }
}

export function classifyGeminiError(status, bodyText = "", retryAfterHeader = null, nowMs = Date.now()) {
  const lower = String(bodyText || "").toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && (lower.includes("api_key_invalid") || lower.includes("api key not valid")))
  ) {
    return { kind: "invalid_key", scope: "key", cooldownMs: 60 * 60 * 1000 };
  }

  if (status === 404) {
    return { kind: "model_not_found", scope: "model", cooldownMs: 12 * 60 * 60 * 1000 };
  }

  if (status === 429) {
    const isDaily =
      lower.includes("perday") ||
      lower.includes("per_day") ||
      lower.includes("requests per day") ||
      lower.includes("generaterequestsperday");
    if (isDaily) {
      return {
        kind: "daily_quota",
        scope: "key_model",
        cooldownMs: msUntilNextPacificMidnight(nowMs),
      };
    }

    let waitMs = 45_000;
    if (retryAfterHeader) {
      const secs = Number.parseFloat(retryAfterHeader);
      if (Number.isFinite(secs) && secs > 0) waitMs = Math.ceil(secs * 1000);
    } else {
      const m = String(bodyText || "").match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
      if (m) {
        const secs = Number.parseFloat(m[1]);
        if (Number.isFinite(secs) && secs > 0) waitMs = Math.ceil(secs * 1000);
      }
    }
    return {
      kind: "rate_limit",
      scope: "key_model",
      cooldownMs: Math.max(10_000, Math.min(waitMs, 15 * 60 * 1000)),
    };
  }

  if (status === 503 || status === 500 || status === 502 || status === 504) {
    return { kind: "transient_server", scope: "key_model", cooldownMs: 25_000 };
  }

  return { kind: "other_http", scope: "key_model", cooldownMs: 15_000 };
}

export function isHeavyTurn(snapshot, inlineImages = []) {
  if (!snapshot) return false;
  const combined = (snapshot.batchEntries || []).map((m) => m.text || "").join("\n");
  if (inlineImages.length > 0 && combined.length >= 60) return true;
  if (combined.length >= 260) return true;
  if (HEAVY_PATTERN.test(combined)) return true;
  const qMarks = (combined.match(/\?/g) || []).length;
  if (qMarks >= 2 && combined.length >= 120) return true;
  return false;
}

export function buildGenerateContentPayload({
  personaPrompt = "",
  contents,
  maxOutputTokens = 512,
  thinkingLevel = "MINIMAL",
  schema = ACTION_JSON_SCHEMA,
}) {
  const generationConfig = {
    responseMimeType: "application/json",
    responseJsonSchema: schema,
    maxOutputTokens,
  };
  if (thinkingLevel && thinkingLevel !== "NONE") {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  // Note: temperature is intentionally omitted (ignored/unsupported on Gemini 3.6 Flash+).
  const payload = {
    contents,
    safetySettings: SAFETY_SETTINGS_OFF,
    generationConfig,
  };

  if (personaPrompt && personaPrompt.trim()) {
    payload.systemInstruction = {
      parts: [{ text: personaPrompt.trim() }],
    };
  }
  return payload;
}

export function extractResponseText(data) {
  const cand = data?.candidates?.[0];
  const parts = cand?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p && typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("")
    .trim();
}

export class GeminiRouter {
  constructor(cfg, { fetchImpl = fetch, nowFn = () => Date.now() } = {}) {
    this.apiBase = (cfg.gemini.apiBase || DEFAULT_GEMINI_API_BASE).replace(/\/+$/, "");
    this.keys = (cfg.gemini.apiKeys || []).map((k) => ({ ...k }));
    this.personaPrompt = cfg.gemini.personaPrompt || "";
    this.fastSpecs = (cfg.gemini.models.fast || []).map((s) => parseModelSpec(s, "MINIMAL"));
    this.heavySpecs = (cfg.gemini.models.heavy || []).map((s) => parseModelSpec(s, "LOW"));
    this.fastMaxTokens = cfg.gemini.fastMaxTokens || 512;
    this.heavyMaxTokens = cfg.gemini.heavyMaxTokens || 1536;
    this.timeoutMs = cfg.gemini.timeoutMs || 35000;
    this.deadlineMs = cfg.gemini.deadlineMs || 75000;
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;

    this.cooldowns = new Map(); // bucket -> { until, kind }
    this.keyCursor = 0;
  }

  _bucketKey(scope, keyName, model) {
    if (scope === "key") return `key:${keyName}`;
    if (scope === "model") return `model:${model}`;
    return `km:${keyName}:${model}`;
  }

  _pruneCooldowns(now) {
    for (const [b, entry] of this.cooldowns.entries()) {
      if (!entry || entry.until <= now) this.cooldowns.delete(b);
    }
  }

  _isParked(keyName, model, now) {
    for (const b of [`key:${keyName}`, `model:${model}`, `km:${keyName}:${model}`]) {
      const entry = this.cooldowns.get(b);
      if (!entry) continue;
      if (entry.until > now) return entry;
      this.cooldowns.delete(b);
    }
    return null;
  }

  _park(scope, keyName, model, kind, cooldownMs, now) {
    const b = this._bucketKey(scope, keyName, model);
    this.cooldowns.set(b, { until: now + cooldownMs, kind });
  }

  getCooldownSummary() {
    const now = this.nowFn();
    this._pruneCooldowns(now);
    const active = [];
    for (const [bucket, info] of this.cooldowns.entries()) {
      active.push({
        bucket,
        kind: info.kind,
        remaining_sec: Math.ceil((info.until - now) / 1000),
      });
    }
    return active;
  }

  async health() {
    if (this.keys.length === 0) {
      return { ok: false, status: 0, body: "No Gemini API keys configured" };
    }
    let last = { ok: false, status: 0, body: "unreachable" };
    for (const k of this.keys) {
      try {
        const res = await this.fetchImpl(`${this.apiBase}/models?pageSize=1`, {
          headers: { "x-goog-api-key": k.key },
          signal: AbortSignal.timeout(Math.min(10000, this.timeoutMs)),
        });
        if (res.ok) {
          await res.body?.cancel?.().catch(() => {});
          return { ok: true, status: res.status, activeKey: k.name, keyCount: this.keys.length };
        }
        const txt = await res.text();
        last = { ok: false, status: res.status, body: txt.slice(0, 200), activeKey: k.name };
      } catch (err) {
        last = { ok: false, status: 0, body: err.message, activeKey: k.name };
      }
    }
    return last;
  }

  async generateAction({ contents, heavy = false }) {
    if (this.keys.length === 0) {
      throw new Error("No Gemini API keys configured");
    }
    const ladder = heavy
      ? [...this.heavySpecs, ...this.fastSpecs.filter((f) => !this.heavySpecs.some((h) => h.model === f.model))]
      : [...this.fastSpecs];
    const maxOutputTokens = heavy ? this.heavyMaxTokens : this.fastMaxTokens;
    const deadlineAt = this.nowFn() + this.deadlineMs;
    const attempts = [];

    for (const spec of ladder) {
      const keyCount = this.keys.length;
      for (let ki = 0; ki < keyCount; ki++) {
        const now = this.nowFn();
        if (now >= deadlineAt) {
          throw new Error(`Gemini routing deadline exceeded (${attempts.length} attempts)`);
        }
        const keyIdx = (this.keyCursor + ki) % keyCount;
        const keyObj = this.keys[keyIdx];
        const parked = this._isParked(keyObj.name, spec.model, now);
        if (parked) {
          attempts.push({ model: spec.model, key: keyObj.name, skipped: parked.kind });
          continue;
        }

        const payload = buildGenerateContentPayload({
          personaPrompt: this.personaPrompt,
          contents,
          maxOutputTokens,
          thinkingLevel: spec.thinkingLevel,
        });

        const remMs = Math.max(2000, deadlineAt - now);
        const reqTimeout = Math.min(this.timeoutMs, remMs);
        const url = `${this.apiBase}/models/${encodeURIComponent(spec.model)}:generateContent`;
        const t0 = this.nowFn();

        try {
          const res = await this.fetchImpl(url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-goog-api-key": keyObj.key,
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(reqTimeout),
          });
          const bodyText = await res.text();
          const latencyMs = this.nowFn() - t0;

          if (res.ok) {
            const data = JSON.parse(bodyText);
            const text = extractResponseText(data);
            const finishReason = data?.candidates?.[0]?.finishReason || "UNKNOWN";
            if (!text) {
              attempts.push({ model: spec.model, key: keyObj.name, status: 200, err: `empty(${finishReason})` });
              continue;
            }
            if (finishReason === "MAX_TOKENS" && !parseStructuredAction(text)) {
              attempts.push({ model: spec.model, key: keyObj.name, status: 200, err: "truncated(MAX_TOKENS)" });
              continue;
            }
            this.keyCursor = keyIdx;
            return {
              text,
              model: spec.model,
              thinkingLevel: spec.thinkingLevel,
              keyName: keyObj.name,
              latencyMs,
              finishReason,
              usage: data.usageMetadata || null,
              attempts,
            };
          }

          const info = classifyGeminiError(
            res.status,
            bodyText,
            res.headers?.get?.("retry-after") || null,
            this.nowFn()
          );
          this._park(info.scope, keyObj.name, spec.model, info.kind, info.cooldownMs, this.nowFn());
          attempts.push({
            model: spec.model,
            key: keyObj.name,
            status: res.status,
            kind: info.kind,
            latencyMs,
          });
          if (info.scope === "model") break;
        } catch (err) {
          this._park("key_model", keyObj.name, spec.model, "network_or_timeout", 15_000, this.nowFn());
          attempts.push({
            model: spec.model,
            key: keyObj.name,
            err: err?.name === "TimeoutError" ? "timeout" : err?.message || "fetch_error",
          });
        }
      }
    }

    const summary = attempts
      .map((a) => `${a.model}[${a.key}]:${a.skipped || a.kind || a.err || a.status}`)
      .join(", ");
    throw new Error(`All Gemini routes exhausted (${summary || "none"})`);
  }
}
