#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, maskSecret, ROOT_DIR } from "./config.mjs";
import { GeminiRouter } from "./gemini/router.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_DIR = path.join(ROOT_DIR, ".run");
const PID_FILE = path.join(RUN_DIR, "gateway.pid");
const LOG_FILE = path.join(RUN_DIR, "gateway.log");
const LOG_PREV_FILE = path.join(RUN_DIR, "gateway.log.1");
const QUOTA_FILE = path.join(RUN_DIR, "quota.json");
const BOT_SCRIPT = path.join(__dirname, "bot.mjs");
const MAX_LOG_BYTES = 2 * 1024 * 1024;

function ensureRunDir() {
  fs.mkdirSync(RUN_DIR, { recursive: true });
}

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size >= MAX_LOG_BYTES) {
      try { fs.unlinkSync(LOG_PREV_FILE); } catch {}
      fs.renameSync(LOG_FILE, LOG_PREV_FILE);
    }
  } catch {}
}

function readPid() {
  try {
    const p = Number.parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
    return Number.isFinite(p) ? p : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    return cmdline.includes("src/bot.mjs") || cmdline.includes("bot.mjs");
  } catch {
    return true;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function cmdStart() {
  ensureRunDir();
  rotateLogIfNeeded();
  const existing = readPid();
  if (isAlive(existing)) {
    console.log(`Already running (pid=${existing})`);
    return 0;
  }
  const cfg = loadConfig();
  if (!cfg.token) {
    console.error("ERROR: DISCORD_TOKEN missing in .env");
    return 2;
  }
  if (cfg.channels.length === 0) {
    console.error("ERROR: DISCORD_CHANNELS missing in .env");
    return 2;
  }
  if (cfg.gemini.apiKeys.length === 0) {
    console.error("ERROR: No Gemini API key configured (run: ./gwctl.sh key add default)");
    return 2;
  }

  const router = new GeminiRouter(cfg);
  const h = await router.health();
  if (!h.ok) {
    console.error(`ERROR: Gemini API health check failed (HTTP ${h.status}): ${h.body || ""}`);
    return 1;
  }

  const outFd = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [BOT_SCRIPT], {
    cwd: ROOT_DIR,
    env: process.env,
    detached: true,
    stdio: ["ignore", outFd, outFd],
  });
  child.unref();
  fs.closeSync(outFd);
  fs.writeFileSync(PID_FILE, `${child.pid}\n`, "utf8");

  await sleep(600);
  if (!isAlive(child.pid)) {
    try { fs.unlinkSync(PID_FILE); } catch {}
    console.error("ERROR: Gateway exited immediately. Last logs:");
    await cmdLogs(25);
    return 1;
  }
  console.log(`Started discord-gemini-gateway (pid=${child.pid}, key=${h.activeKey}, log=${LOG_FILE})`);
  return 0;
}

async function cmdStop() {
  const pid = readPid();
  if (!isAlive(pid)) {
    try { fs.unlinkSync(PID_FILE); } catch {}
    console.log("Not running.");
    return 0;
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 30; i++) {
    if (!isAlive(pid)) break;
    await sleep(100);
  }
  if (isAlive(pid)) process.kill(pid, "SIGKILL");
  try { fs.unlinkSync(PID_FILE); } catch {}
  console.log(`Stopped discord-gemini-gateway (pid=${pid})`);
  return 0;
}

async function cmdStatus() {
  const pid = readPid();
  const alive = isAlive(pid);
  const cfg = loadConfig();
  const router = new GeminiRouter(cfg);
  const health = await router.health();
  let quotaAlert = null;
  let activeCooldowns = [];
  try {
    if (fs.existsSync(QUOTA_FILE)) {
      const q = JSON.parse(fs.readFileSync(QUOTA_FILE, "utf8"));
      const now = Date.now();
      activeCooldowns = (q.cooldowns || [])
        .filter((c) => Number.isFinite(c.until) && c.until > now)
        .map((c) => ({ bucket: c.bucket, kind: c.kind, remaining_sec: Math.ceil((c.until - now) / 1000) }));
      if (q.exhausted) {
        quotaAlert = `EXHAUSTED (${q.updatedAt}): ${q.lastError || "all routes parked"} -> run: bot key add <name> --use`;
      } else if (activeCooldowns.some((c) => c.kind === "daily_quota" || c.kind === "invalid_key")) {
        quotaAlert = `PARTIAL_LIMIT (${activeCooldowns.map((c) => `${c.bucket}:${c.kind}`).join(", ")})`;
      }
    }
  } catch {}

  console.log(
    JSON.stringify(
      {
        running: alive,
        pid: alive ? pid : null,
        transport: cfg.transportMode,
        token: maskSecret(cfg.token),
        channels: cfg.channels.length,
        trigger_mode: cfg.triggerMode,
        vision_enabled: cfg.vision.enabled,
        dry_run: cfg.dryRun,
        keys: cfg.gemini.apiKeys.map((k) => `${k.name}:${maskSecret(k.key)}`),
        fast_models: cfg.gemini.models.fast,
        heavy_models: cfg.gemini.models.heavy,
        persona_chars: cfg.gemini.personaPrompt.length,
        gemini_health: health,
        quota_alert: quotaAlert,
        active_cooldowns: activeCooldowns,
      },
      null,
      2
    )
  );
  return 0;
}

async function cmdLogs(lines = 40) {
  if (!fs.existsSync(LOG_FILE)) {
    console.log("No log file yet.");
    return 0;
  }
  const content = fs.readFileSync(LOG_FILE, "utf8").split(/\r?\n/);
  console.log(content.slice(-lines).join("\n"));
  return 0;
}

const cmd = process.argv[2] || "status";
let code = 0;
if (cmd === "start") code = await cmdStart();
else if (cmd === "stop") code = await cmdStop();
else if (cmd === "restart") {
  await cmdStop();
  code = await cmdStart();
} else if (cmd === "status") code = await cmdStatus();
else if (cmd === "logs") code = await cmdLogs(Number.parseInt(process.argv[3] || "40", 10) || 40);
else {
  console.error("Usage: node src/ctl.mjs <start|stop|restart|status|logs>");
  code = 2;
}
process.exit(code);
