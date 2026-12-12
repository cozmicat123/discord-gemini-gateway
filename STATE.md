# STATE.md — discord-gemini-gateway
Active Phase: Phase 2 — Live Chat Tuning, All-Chat Soak & Optional Official Bot Transport
Next: Run live Discord chat soak (tune debounce/ambient cooldowns, verify `DISCORD_TRIGGER_MODE=all` vs `mention_or_reply` behavior, multi-key rotation, and real guild image/emoji handling), plus optional `~/bin/gw` symlink or Official Bot transport (`src/transport/bot/`) if preparing for public release.
Stop When: Live Discord chat soak passes with tuned defaults, any real-world edge cases are fixed and covered in `test/verify.mjs`, changes are merged `dev` -> `main`, and packed.

## Setup, Targets & Pins
- **Repo & Branches:** `~/discord-gemini-gateway` (`dev` working, `main` release) = `https://github.com/cozmicat123/discord-gemini-gateway` (private)
- **Pack output:** `/sdcard/Download/pack-discord-gemini-gateway.txt` (generated via `./pack.sh`)
- **Dev machine:** OnePlus 12 (`CPH2573`), YAAP Vanilla Android 17 (no GApps), unrooted Termux-only (`node 26.13.1`, `git 2.56.1`).
- **Upstream / Reference Pins:** `reference/aegires-api/` (`e7b2ae2`); `agent-kit` (`pack.sh=5baf3f33`, `run.sh=8519b890`); Gemini `v1beta` `generateContent` (`responseJsonSchema`, inline vision).

## Architecture (Locked v2)
- **Zero-dep Node.js ESM (`>=22`):** Native `fetch`, `WebSocket`, `node:zlib`; zero npm packages.
- **Isolated Discord Transport (`src/transport/`):** User-account transport (`src/transport/user/`, Aegires-matched) behind `createTransport(cfg)` so Official Bot mode can be plugged in before public release.
- **Pure Persona + Structured Actions:** `prompt.txt` goes verbatim into `systemInstruction` (zero hidden HR/length/anti-AI rules). Single-turn `responseJsonSchema` JSON (`decision: reply|react|reply_and_react|silent`, `target_message_id`, `reply_text`, `emoji`) with deterministic server emoji validation and inline PNG/JPEG/WebP vision.
- **Debounce + Quota-Aware Router:** Short human debounce merging rapid bursts, multi-user + reply-chain context, cheap local cooldown gates; `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` fast tier, `gemini-3.6-flash` heavy tier with Pacific-midnight daily-429 parking + multi-key rotation (avoid `gemini-3.8-flash`, omit `temperature` on 3.6+).

## File Map (compact)
- `src/bot.mjs`, `src/config.mjs`, `src/context.mjs`, `src/debounce.mjs`, `src/emoji.mjs`, `src/vision.mjs`, `src/ctl.mjs`: Core gateway, context, vision, emoji validator, daemon manager.
- `src/transport/` (`index.mjs`, `user/{index,api,gateway,zlib_stream,super_properties}.mjs`): Isolated Discord transport boundary.
- `src/gemini/` (`schema.mjs`, `router.mjs`): Structured JSON action schema + quota-aware multi-key router.
- `gwctl.sh`, `test/verify.mjs`, `README.md`: CLI (`start|stop|restart|status|logs|key|verify`), offline test suite, docs.
- `AGENTS.md`, `STATE.md`, `pack.sh`, `run.sh`, `reference/aegires-api/`: Agent workflow kit + Discord protocol ref.

## Verified Facts
- **Offline Suite (`npm run verify`, 2026-12-12):** 9/9 passing (config, `EmojiValidator`, inline vision, reply-chain context, debouncer, pure-persona schema, Pacific-midnight 429 + multi-key router, `GatewayZlibStream`, offline gateway E2E).
- **Live E2E (`2026-12-12`, `gemini-3.5-flash-lite`, `safety=OFF`):** Direct reply (`758ms`), ambient `silent` (`668ms`), inline blue-PNG vision (`3288ms`), and live Discord Gateway `DRY_RUN` daemon smoke (`READY` + channel bootstrap + clean stop).
- **Local gitignored config (`chmod 600`):** `.env`, `keys.env` (`default` key), `prompt.txt` (`348B`). Note: migrated `.env` currently has `DISCORD_TRIGGER_MODE=mention_or_reply`.

## Milestones & Open Items
- [x] Phase 1: Bootstrapped `cozmicat123/discord-gemini-gateway`, built zero-dep v2 gateway + CLI, passed 9/9 offline + live Gemini/Discord E2E verification, merged `dev` -> `main`.
- [ ] Phase 2: Live chat soak/tuning (`all` vs `mention_or_reply`, real image/emoji turns) and optional Official Bot transport.

## Log
- 2026-12-12: Bootstrapped fresh private repo `cozmicat123/discord-gemini-gateway` (`343af26`), implemented v2 gateway, passed 9/9 offline tests + live Gemini/Discord E2E, merged to `main`, and packed.
