# STATE.md — discord-gemini-gateway
Active Phase: Phase 6 — Vencord Local-Bridge Transport (`TRANSPORT=bridge`)
Next: First run a 5-min on-device background keepalive test in Titanium Browser (Unrestricted battery + background data) to verify whether a hidden Discord tab or MV2 extension page stays connected with screen off; then implement `src/transport/bridge/` (`ws://127.0.0.1`) + thin Vencord bridge plugin (reusing `cozmicat123/vencord-e2ee` CI).
Stop When: Titanium background behavior is verified on-device, `TRANSPORT=bridge` + Vencord plugin pass `npm run verify` and live E2E soak, merged `dev` -> `main`, and packed.

## Setup, Targets & Pins
- **Repo & Branches:** `~/discord-gemini-gateway` (`dev` working, `main` release) = `https://github.com/cozmicat123/discord-gemini-gateway` (private)
- **Pack output:** `/sdcard/Download/pack-discord-gemini-gateway.txt` (generated via `./pack.sh`)
- **Dev machine:** OnePlus 12 (`CPH2573`), YAAP Vanilla Android 17 (no GApps, microG installed), unrooted Termux-only (`node 26.13.1`, `git 2.56.1`).
- **Upstream / Reference Pins:** `reference/aegires-api/` (`e7b2ae2`); `agent-kit` (`pack.sh=5baf3f33`, `run.sh=8519b890`); Gemini `v1beta` `generateContent` (`responseJsonSchema`, `x-goog-api-key` header, inline vision); Vencord CI ref `cozmicat123/vencord-e2ee` (`dd49da4`).

## Architecture (Locked v2.2 — Option B Hardened; Bridge Transport Next)
- **Zero-dep Node.js ESM (`>=22`):** Native `fetch`, `WebSocket`, `node:zlib`; zero npm packages.
- **Isolated Discord Transport (`src/transport/`):** User-account transport (`src/transport/user/`, unified `X-Super-Properties` with string `os_sdk_version` + random `launch_signature`, Discord-epoch `nonce` + `flags: 0` on `POST /messages`, no default `allowed_mentions`, no `intents` on user `OP_IDENTIFY`, fatal `4015`, `4s+` backoff on `4003`, empty body on `PUT` reaction / `DELETE` message, `RESUMED` skips redundant bootstrap) behind `createTransport(cfg)`. Next: add `TRANSPORT=bridge` for Vencord (`ws://127.0.0.1`) while keeping `TRANSPORT=user` intact.
- **Outbound Safeguards & Pacing (`src/bot.mjs`, `src/owner.mjs`, `src/config.mjs`):** Pre-connect + runtime `401`/`403(40002)` fail-fast; global write pause on `403(340013)` / captcha (skips Gemini & typing); channel cooldown/pause on `200000`/`200001` AutoMod bursts and `50013`/`50001`; `MIN_SEND_GAP_MS=4500`, `MAX_SENDS_PER_MIN=4`, `MAX_SENDS_PER_HOUR=45` enforced on direct + ambient turns; wrapped `isUnknownMessage` fallback; owner commands suppress `❌` ack on auth/limit/AutoMod errors; `gwctl.sh` checks live PID before auto-restarting and cleans stale PID/wakelock.
- **Deterministic Owner Differentiator & Ignore Store (`src/owner.mjs`, `src/ignore.mjs`):** Code-gated to `OWNER_USER_IDS` + `OWNER_PREFIX` (`.`) before Gemini runs: `.say`, `.reply`, `.del`/`.unreply`, `.react`, `.unreact`, `.ignore`, `.unignore`, `.ignored`. Persistent `.run/ignored.json` live-reloads and excludes ignored users from triggers and AI context.
- **Pure Persona, Context & Quota-Aware Router:** `prompt.txt` verbatim in `systemInstruction`; per-channel context keeps 96 in RAM, seeds 25 on `READY`, sends up to 28 msgs / 8000 chars within 15m TTL (+ 6-level reply ancestors + up to 2 inline images); `EmojiValidator` ranks guild emojis by active chat keywords + usage (cap `48`) + `Intl.Segmenter`; `GeminiRouter` rotates keys/models statelessly without losing RAM context.

## File Map (compact)
- `src/bot.mjs`, `src/config.mjs`, `src/context.mjs`, `src/debounce.mjs`, `src/emoji.mjs`, `src/ignore.mjs`, `src/owner.mjs`, `src/vision.mjs`, `src/ctl.mjs`: Core gateway, context, vision, emoji validator, ignore store, owner commands, daemon + CLI control.
- `src/transport/` (`index.mjs`, `user/{index,api,gateway,zlib_stream,super_properties}.mjs`): Isolated Discord transport boundary.
- `src/gemini/` (`schema.mjs`, `router.mjs`): Structured JSON action schema + quota-aware multi-key router.
- `gwctl.sh`, `test/verify.mjs`, `README.md`: CLI (`start|stop|restart|status|logs|token|owner|ignore|prompt|key|verify`), offline test suite, docs. Symlinked as `bot` and `gw` in `$PREFIX/bin`.
- `AGENTS.md`, `STATE.md`, `pack.sh`, `run.sh`, `reference/aegires-api/`: Agent workflow kit + Discord protocol ref.

## Verified Facts
- **Offline Suite (`npm run verify`, 2026-12-15):** 14/14 passing (includes `os_sdk_version` string assertion + protocol alignment + safeguard tests).
- **Phase 5 Live Soak & Direction Audit (2026-12-15):** Pre-connect `401` fail-fast, stale-PID cleanup, and `DISCORD_WRITE_PAUSED` (`403/340013` 15m pause on first send) all verified live on `vicezedox`. Standalone Node.js user transport remains vulnerable to Discord anti-automation locks/limits (`401` password reset + `340013`). Live `discord.com/app` CSP explicitly permits `ws://127.0.0.1:*` & `http://127.0.0.1:*`, and Vencord's `modifyResponseHeaders.json` also strips CSP on `discord.com`. Chose Vencord bridge over Valenced for maintainability, zero UI patches, and multi-account separation.
- **Local gitignored config (`chmod 600`):** `.env`, `keys.env` (`gemini`, `default`), `prompt.txt`, `.run/ignored.json`.

## Milestones & Open Items
- [x] Phase 1: Bootstrapped `cozmicat123/discord-gemini-gateway`, built zero-dep v2 gateway + CLI, passed 9/9 offline + live E2E, merged `dev` -> `main`.
- [x] Phase 2: Live `all`-mode + vision soak, tuned debounce/cooldowns and reaction restraint, `.run/quota.json` alerts, `bot prompt` CLI, 10/10 offline tests, merged `dev` -> `main`.
- [x] Phase 3: Full audit hardening, context-aware emojis + `Intl.Segmenter`, deterministic owner commands, persistent `IgnoreStore`, `bot token`/`owner`/`ignore` CLI, 12/12 offline tests, merged `dev` -> `main`.
- [x] Phase 4: Full codebase + live log audit (`4003`/`4004`/`340013`/`200000`), Option B user-transport protocol alignment, fail-fast/pause/rate-cap safeguards, `owner.mjs` + `gwctl.sh` stale-PID fixes, 14/14 offline tests, merged `dev` -> `main`.
- [x] Phase 5: Live soak verified Phase 4 safeguards (`401` fail-fast, `340013` write pause), fixed `os_sdk_version` string type + test (14/14), audited Vencord vs Valenced & live Discord CSP, decided on Vencord local-bridge transport for Phase 6, merged `dev` -> `main`.
- [ ] Phase 6: Titanium background keepalive test + `TRANSPORT=bridge` (`ws://127.0.0.1`) + thin Vencord bridge plugin.

## Log
- 2026-12-12: Phase 1 bootstrapped (`343af26`), verified 9/9 offline + live E2E, merged to `main`.
- 2026-12-12: Phase 2 live soak & tuning complete (`f17f068`), 10/10 offline tests, merged `dev` -> `main`, packed.
- 2026-12-15: Phase 3 hardening, owner commands, ignore store, context emojis (`e6d7aab`), 12/12 offline tests, merged `dev` -> `main`, packed.
- 2026-12-15: Phase 4 audit + Option B user-transport & safeguard hardening (`23a2788`), 14/14 offline tests, merged `dev` -> `main`, packed.
- 2026-12-15: Phase 5 live soak & `os_sdk_version` string fix; decided on Vencord local-bridge transport (`TRANSPORT=bridge`) for Phase 6, merged `dev` -> `main`, packed.
