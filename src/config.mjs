import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

export const DEFAULT_MODELS_FAST = [
  "gemini-3.5-flash-lite:MINIMAL",
  "gemini-3.1-flash-lite:MINIMAL",
  "gemini-3.5-flash:MINIMAL",
];

export const DEFAULT_MODELS_HEAVY = [
  "gemini-3.6-flash:LOW",
  "gemini-3.5-flash:MINIMAL",
  "gemini-3.5-flash-lite:MINIMAL",
];

export function parseEnvFile(filePath) {
  const out = {};
  if (!filePath || !fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function getStr(env, key, def = "") {
  const v = env[key];
  return v !== undefined && v !== "" ? String(v) : def;
}

function getBool(env, key, def = false) {
  const v = env[key];
  if (v === undefined || v === "") return def;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return def;
}

function getInt(env, key, def) {
  const v = env[key];
  if (v === undefined || v === "") return def;
  const n = Number.parseInt(String(v), 10);
  return Number.isFinite(n) ? n : def;
}

function getList(env, key, defList) {
  const raw = env[key];
  if (raw === undefined) return [...defList];
  const s = String(raw).trim();
  if (s === "" || s.toLowerCase() === "none") return [];
  return s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

export const SNOWFLAKE_RE = /^\d{15,22}$/;

function getSnowflakeList(env, key) {
  return getStr(env, key, "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => SNOWFLAKE_RE.test(s));
}

export function getUserIdFromToken(token) {
  if (!token) return null;
  const raw = token.startsWith("Bot ") ? token.slice(4).trim() : token.trim();
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  try {
    const decoded = Buffer.from(raw.slice(0, dot), "base64").toString("utf8").trim();
    return /^\d+$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function maskSecret(value) {
  if (!value) return "<unset>";
  if (value.length <= 10) return "***";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

export function loadApiKeys(rootDir, env = {}, overrides = {}) {
  const keys = [];
  const seen = new Set();
  const pushKey = (name, key) => {
    const clean = String(key || "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    keys.push({ name, key: clean });
  };

  const direct =
    getStr(overrides, "GEMINI_API_KEY", "") || getStr(process.env, "GEMINI_API_KEY", "");
  if (direct) pushKey("env", direct);

  if (rootDir) {
    const keysEnv = parseEnvFile(path.join(rootDir, "keys.env"));
    const active = getStr(keysEnv, "ACTIVE_KEY", "").trim();
    if (active && keysEnv[`KEY_${active}`]) {
      pushKey(active, keysEnv[`KEY_${active}`]);
    }
    for (const [k, v] of Object.entries(keysEnv)) {
      if (!k.startsWith("KEY_")) continue;
      const name = k.slice(4);
      if (name && name !== active) pushKey(name, v);
    }
  }

  const fromEnvFile = getStr(env, "GEMINI_API_KEY", "");
  if (fromEnvFile) pushKey(".env", fromEnvFile);

  return keys;
}

export function loadPersonaPrompt(rootDir, env = {}, overrides = {}) {
  const direct =
    getStr(overrides, "PERSONA_PROMPT", "") || getStr(process.env, "PERSONA_PROMPT", "");
  if (direct) return direct.trim();

  if (rootDir) {
    const promptPath = path.join(rootDir, "prompt.txt");
    if (fs.existsSync(promptPath)) {
      const text = fs.readFileSync(promptPath, "utf8").trim();
      if (text) return text;
    }
  }
  return getStr(env, "PERSONA_PROMPT", "").trim();
}

export function loadConfig({
  rootDir = ROOT_DIR,
  envFile = path.join(ROOT_DIR, ".env"),
  overrides = {},
} = {}) {
  const fileEnv = parseEnvFile(envFile);
  const env = { ...fileEnv, ...process.env, ...overrides };

  const transportMode = getStr(env, "DISCORD_TRANSPORT", "user").toLowerCase();
  if (transportMode !== "user") {
    throw new Error(`Unsupported DISCORD_TRANSPORT: ${transportMode} (currently supported: user)`);
  }

  const token = getStr(env, "DISCORD_TOKEN", "").trim();
  if (transportMode === "user" && token.startsWith("Bot ")) {
    throw new Error("DISCORD_TOKEN has 'Bot ' prefix; user transport expects a raw user token.");
  }

  const channels = getSnowflakeList(env, "DISCORD_CHANNELS");
  const ownerUserIds = getSnowflakeList(env, "OWNER_USER_IDS");
  const ownerPrefix = getStr(env, "OWNER_PREFIX", ".").trim();

  const triggerMode = getStr(env, "DISCORD_TRIGGER_MODE", "all").toLowerCase();
  if (!["all", "mention_or_reply", "prefix"].includes(triggerMode)) {
    throw new Error(`Invalid DISCORD_TRIGGER_MODE: ${triggerMode}`);
  }

  const apiKeys = loadApiKeys(rootDir, fileEnv, overrides);
  const personaPrompt = loadPersonaPrompt(rootDir, fileEnv, overrides);

  return {
    rootDir,
    envFile,
    transportMode,
    token,
    tokenUserId: getUserIdFromToken(token),
    channels,
    channelSet: new Set(channels),
    ownerUserIds,
    ownerUserSet: new Set(ownerUserIds),
    ownerPrefix,
    triggerMode,
    prefix: getStr(env, "DISCORD_PREFIX", "!ai"),
    allowBots: getBool(env, "DISCORD_ALLOW_BOTS", false),
    replyReference: getBool(env, "DISCORD_REPLY_REFERENCE", true),
    typing: getBool(env, "DISCORD_TYPING", true),
    allowMentions: getBool(env, "DISCORD_ALLOW_MENTIONS", true),
    discordApiBase: getStr(env, "DISCORD_API_BASE", "https://discord.com/api/v10").replace(/\/+$/, ""),
    discordGatewayUrl: getStr(
      env,
      "DISCORD_GATEWAY_URL",
      "wss://gateway.discord.gg/?v=10&encoding=json&compress=zlib-stream"
    ),
    debounce: {
      ms: Math.max(0, getInt(env, "DEBOUNCE_MS", 2200)),
      directMs: Math.max(0, getInt(env, "DEBOUNCE_DIRECT_MS", 1400)),
      maxMs: Math.max(200, getInt(env, "DEBOUNCE_MAX_MS", 6000)),
    },
    rate: {
      channelCooldownMs: Math.max(0, getInt(env, "COOLDOWN_CHANNEL_MS", 2000)),
      userCooldownMs: Math.max(0, getInt(env, "COOLDOWN_USER_MS", 2500)),
      ambientCooldownMs: Math.max(0, getInt(env, "AMBIENT_COOLDOWN_MS", 15000)),
      minSendGapMs: Math.max(0, getInt(env, "MIN_SEND_GAP_MS", 4500)),
      maxSendsPerMin: Math.max(0, getInt(env, "MAX_SENDS_PER_MIN", 4)),
      maxSendsPerHour: Math.max(0, getInt(env, "MAX_SENDS_PER_HOUR", 45)),
      limitedPauseMs: Math.max(0, getInt(env, "WRITE_PAUSE_LIMITED_MS", 15 * 60 * 1000)),
      autoModPauseMs: Math.max(0, getInt(env, "AUTOMOD_PAUSE_MS", 10 * 60 * 1000)),
      autoModBurstLimit: Math.max(1, getInt(env, "AUTOMOD_BURST_LIMIT", 3)),
      maxQueueDepth: Math.max(1, getInt(env, "MAX_QUEUE_DEPTH", 6)),
      maxJobAgeMs: Math.max(5000, getInt(env, "MAX_JOB_AGE_MS", 45000)),
    },
    context: {
      maxMessages: Math.max(4, getInt(env, "CONTEXT_MAX_MESSAGES", 28)),
      maxChars: Math.max(1000, getInt(env, "CONTEXT_MAX_CHARS", 8000)),
      maxMsgChars: Math.max(120, getInt(env, "CONTEXT_MAX_MSG_CHARS", 800)),
      ttlMs: Math.max(60000, getInt(env, "CONTEXT_TTL_MS", 900000)),
      seedLimit: Math.max(0, Math.min(50, getInt(env, "CONTEXT_SEED_LIMIT", 25))),
    },
    vision: {
      enabled: getBool(env, "VISION_ENABLED", true),
      maxImages: Math.max(0, Math.min(4, getInt(env, "VISION_MAX_IMAGES", 2))),
      maxBytes: Math.max(65536, getInt(env, "VISION_MAX_BYTES", 4 * 1024 * 1024)),
      timeoutMs: Math.max(2000, getInt(env, "VISION_TIMEOUT_MS", 8000)),
    },
    emoji: {
      enabled: getBool(env, "EMOJIS_ENABLED", true),
      reactionsEnabled: getBool(env, "REACTIONS_ENABLED", true),
      shortlistMax: Math.max(0, getInt(env, "EMOJI_SHORTLIST_MAX", 48)),
      reactCooldownMs: Math.max(0, getInt(env, "REACT_COOLDOWN_MS", 45000)),
    },
    gemini: {
      apiBase: getStr(
        env,
        "GEMINI_API_BASE",
        "https://generativelanguage.googleapis.com/v1beta"
      ).replace(/\/+$/, ""),
      apiKeys,
      personaPrompt,
      models: {
        fast: getList(env, "GEMINI_MODELS_FAST", DEFAULT_MODELS_FAST),
        heavy: getList(env, "GEMINI_MODELS_HEAVY", DEFAULT_MODELS_HEAVY),
      },
      fastMaxTokens: Math.max(128, getInt(env, "GEMINI_MAX_TOKENS_FAST", 512)),
      heavyMaxTokens: Math.max(256, getInt(env, "GEMINI_MAX_TOKENS_HEAVY", 1536)),
      timeoutMs: Math.max(5000, getInt(env, "GEMINI_TIMEOUT_MS", 35000)),
      deadlineMs: Math.max(10000, getInt(env, "GEMINI_DEADLINE_MS", 75000)),
    },
    dryRun: getBool(env, "DRY_RUN", false),
    logLevel: getStr(env, "LOG_LEVEL", "info").toLowerCase(),
  };
}
