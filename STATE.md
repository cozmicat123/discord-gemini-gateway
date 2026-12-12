# STATE.md — discord-gemini-gateway
Active Phase: Phase 1 — Bootstrap & Build Standalone v2 Discord-Gemini Gateway Repo
Next: Implement zero-dependency `src/` modules (isolated user-account transport, structured JSON Gemini `v1beta` router, inline vision, debounced context, emoji validator, CLI control) and run offline + live E2E verification on-device.
Stop When: Standalone private repo is bootstrapped, core v2 Discord-Gemini gateway passes offline + live E2E verification on-device, committed/pushed to `dev` and `main`, and packed.

## Setup, Targets & Pins
- **Repo & Branches:** `~/discord-gemini-gateway` (`dev` working, `main` release) = `https://github.com/cozmicat123/discord-gemini-gateway` (private)
- **Pack output:** `/sdcard/Download/pack-discord-gemini-gateway.txt` (generated via `./pack.sh`)
- **Dev machine:** OnePlus 12 (`CPH2573`), YAAP Vanilla Android 17 (no GApps), unrooted Termux-only (`node 26.13.1`, `git 2.56.1`).
- **Upstream / Reference Pins:** `reference/aegires-api/` (`e7b2ae2`); `agent-kit` (`pack.sh=5baf3f33`, `run.sh=8519b890`); Gemini `v1beta` `generateContent` (`responseJsonSchema`, inline vision).

## Architecture (Locked v2)
- **Zero-dep Node.js ESM (`>=22`):** Native `fetch`, `WebSocket`, `node:zlib`; zero npm packages.
- **Isolated Discord Transport (`src/transport/`):** User-account transport (`src/transport/user/`, Aegires-matched) behind a clean transport boundary so Official Bot mode can be plugged in before public release.
- **Pure Persona + Structured Actions:** `prompt.txt` goes verbatim into `systemInstruction` (zero hidden HR/length/anti-AI rules). Single-turn `responseJsonSchema` JSON (`decision: reply|react|reply_and_react|silent`, `target_message_id`, `reply_text`, `emoji`) with deterministic server emoji validation and inline PNG/JPEG/WebP vision.
- **Debounce + Quota-Aware Router:** Short human debounce merging rapid bursts, multi-user + reply-chain context, cheap local cooldown gates; `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` fast tier, `gemini-3.6-flash` heavy tier with Pacific-midnight daily-429 parking + multi-key rotation (avoid `gemini-3.8-flash` and omit `temperature` on 3.6+).

## File Map (compact)
- `AGENTS.md`, `STATE.md`, `pack.sh`, `run.sh`: Agent workflow and handoff pack scripts.
- `reference/aegires-api/`: Discord protocol reference (`ApiClient`, `GatewayClient`, `GatewayZlibStream`).
- `src/`, `test/`, `gwctl.sh`: Standalone v2 gateway implementation, tests, and CLI control (building in Phase 1).

## Verified Facts
- **Live Gemini `v1beta` Probe (`2026-12-12`, `gemini-3.5-flash-lite`, `safety=OFF`):** `responseJsonSchema` + inline 32x32 PNG vision returned valid structured JSON identifying `"red"` in `2561ms` (`1127` prompt tok, `51` out tok).
- **Local gitignored config (migrated `chmod 600`):** `.env`, `keys.env`, `prompt.txt`.

## Log
- 2026-12-12: Created fresh private standalone repo `cozmicat123/discord-gemini-gateway` and bootstrapped `agent-kit`, `reference/aegires-api/`, and gitignored local runtime configs.
