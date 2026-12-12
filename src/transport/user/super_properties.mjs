import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

// Protocol-matched to reference/aegires-api (commit e7b2ae2)
export const CLIENT_VERSION = "347.12";
export const CLIENT_BUILD = 347012;
export const USER_AGENT = `Discord-Android/${CLIENT_BUILD}`;

function getprop(name, fallback) {
  try {
    const out = execFileSync("getprop", [name], { encoding: "utf8", timeout: 1000 }).trim();
    return out || fallback;
  } catch {
    return fallback;
  }
}

const MANUFACTURER = getprop("ro.product.manufacturer", "OnePlus");
const MODEL = getprop("ro.product.model", "CPH2573");
const OS_RELEASE = getprop("ro.build.version.release", "17");
const OS_SDK = Number.parseInt(getprop("ro.build.version.sdk", "37"), 10) || 37;
const TIMEZONE = getprop(
  "persist.sys.timezone",
  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
);

const LAUNCH_ID = crypto.randomUUID();
let heartbeatId = crypto.randomUUID();
let lastHeartbeat = Date.now();

export function getTimezone() {
  return TIMEZONE;
}

export function getSuperPropertiesObject() {
  if (Date.now() - lastHeartbeat > 30 * 60 * 1000) {
    heartbeatId = crypto.randomUUID();
    lastHeartbeat = Date.now();
  }
  return {
    os: "Android",
    browser: "Discord Android",
    device: `${MANUFACTURER} ${MODEL}`,
    system_locale: "en-US",
    client_version: CLIENT_VERSION,
    release_channel: "google-play",
    client_build_number: CLIENT_BUILD,
    design_id: 0,
    client_launch_id: LAUNCH_ID,
    client_heartbeat_session_id: heartbeatId,
    launch_signature: "00000000-0000-0000-0000-000000000000",
    os_version: OS_RELEASE,
    os_sdk_version: OS_SDK,
    client_performance_cpu: 11,
    client_performance_memory: 246220,
    accessibility_support_enabled: false,
  };
}

export function getSuperPropertiesBase64() {
  return Buffer.from(JSON.stringify(getSuperPropertiesObject()), "utf8").toString("base64");
}

export function getGatewayIdentifyProperties() {
  return {
    os: "Android",
    browser: "Discord Android",
    device: "Discord Android",
    system_locale: "en-US",
    client_version: CLIENT_VERSION,
    release_channel: "google-play",
    client_build_number: CLIENT_BUILD,
  };
}
