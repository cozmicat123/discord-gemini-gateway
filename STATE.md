# STATE.md — discord-gemini-gateway
Active Phase: Phase 3 — Maintenance, Multi-Key Scaling & Optional Official Bot Transport
Next: Add secondary Gemini API keys as needed (`bot key add <name> --use`), monitor `.run/quota.json` via `bot status`, and optionally add Official Bot transport (`src/transport/bot/`) if preparing for public release.
Stop When: Requested Phase 3 feature/fix is verified with `npm run verify`, merged `dev` -> `main`, and packed.

## Setup, Targets & Pins
- **Repo & Branches:** `~/discord-gemini-gateway` (`dev` working, `main` release) = `https://github.com/cozmicat123/discord-gemini-gateway` (private)
- **Pack output:** `/sdcard/Download/pack-discord-gemini-gateway.txt` (generated via `./pack.sh`)
- **Dev machine:** OnePlus 12 (`CPH2573`), YAAP Vanilla Android 17 (no GApps), unrooted Termux-only (`node 26.13.1`, `git 2.56.1`).
- **Upstream / Reference Pins:** `reference/aegires-api/` (`e7b2ae2`); `agent-kit` (`pack.sh=5baf3f33`, `run.sh=8519b890`); Gemini `v1beta` `generateContent` (`responseJsonSchema`, inline vision).

## Architecture (Locked v2)
- **Zero-dep Node.js ESM (`>=22`):** Native `fetch`, `WebSocket`, `node:zlib`; zero npm packages.
- **Isolated Discord Transport (`src/transport/`):** User-account transport (`src/transport/user/`, Aegires-matched) behind `createTransport(cfg)` so Official Bot mode can be plugged in before public release.
- **Pure Persona + Structured Actions:** `prompt.txt` goes verbatim into `systemInstruction`. Single-turn `responseJsonSchema` JSON (`decision: reply|react|reply_and_react|silent`, `target_message_id`, `reply_text`, `emoji`) with sparse-reaction & ambient-silence guidance, deterministic server emoji validation, and inline PNG/JPEG/WebP vision.
- **Debounce + Quota-Aware Router:** Tuned defaults (`DEBOUNCE_DIRECT_MS=1400`, `DEBOUNCE_MS=2200`, `AMBIENT_COOLDOWN_MS=15000`, `REACT_COOLDOWN_MS=45000`), multi-user + reply-chain context, `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` fast tier, `gemini-3.6-flash` heavy tier with Pacific-midnight daily-429 parking, multi-key rotation, and persisted `.run/quota.json` exhaustion alerts in `bot status`.

## File Map (compact)
- `src/bot.mjs`, `src/config.mjs`, `src/context.mjs`, `src/debounce.mjs`, `src/emoji.mjs`, `src/vision.mjs`, `src/ctl.mjs`: Core gateway, context, vision, emoji validator, daemon + quota status manager.
- `src/transport/` (`index.mjs`, `user/{index,api,gateway,zlib_stream,super_properties}.mjs`): Isolated Discord transport boundary.
- `src/gemini/` (`schema.mjs`, `router.mjs`): Structured JSON action schema + quota-aware multi-key router.
- `gwctl.sh`, `test/verify.mjs`, `README.md`: CLI (`start|stop|restart|status|logs|prompt|key|verify`), offline test suite, docs. Symlinked as `bot` and `gw` in `$PREFIX/bin` with `~/.bashrc` aliases.
- `AGENTS.md`, `STATE.md`, `pack.sh`, `run.sh`, `reference/aegires-api/`: Agent workflow kit + Discord protocol ref.

## Verified Facts
- **Offline Suite (`npm run verify`, 2026-12-12):** 10/10 passing (config, `EmojiValidator`, inline vision, reply-chain context, debouncer, pure-persona schema, Pacific-midnight 429 + multi-key router, `GatewayZlibStream`, offline gateway E2E, Phase 2 sparse-reaction/ambient-silence schema guidance).
- **Live Soak (`2026-12-12`, `DISCORD_TRIGGER_MODE=all`, `DISCORD_TYPING=true`):** Sustained ~1s fast replies, verified live inline vision (`images: 1`), verified automatic `429` fallback from `gemini-3.6-flash` to `gemini-3.5-flash-lite`, ~83 MB RSS, zero random reactions after tuning.
- **Local gitignored config (`chmod 600`):** `.env`, `keys.env` (`default` key), `prompt.txt` (`348B`).

## Milestones & Open Items
- [x] Phase 1: Bootstrapped `cozmicat123/discord-gemini-gateway`, built zero-dep v2 gateway + CLI, passed 9/9 offline + live Gemini/Discord E2E verification, merged `dev` -> `main`.
- [x] Phase 2: Completed live `all`-mode + vision soak, tuned debounce/cooldowns and reaction restraint, added `.run/quota.json` exhaustion alerts in `bot status`, added `prompt` CLI subcommand, replaced old `bot` symlink/aliases, passed 10/10 offline tests, merged `dev` -> `main`.
- [ ] Phase 3: Maintenance, optional multi-key rotation, and optional Official Bot transport (`src/transport/bot/`).

## Log
- 2026-12-12: Phase 1 bootstrapped (`343af26`), verified 9/9 offline + live E2E, merged to `main`.
- 2026-12-12: Phase 2 live soak & tuning complete (10/10 offline tests, `quota.json` alerts, `bot prompt` CLI, clean Termux `bot`/`gw` symlinks), merged `dev` -> `main`, and packed.
