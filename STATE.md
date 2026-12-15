# STATE.md — discord-gemini-gateway
Active Phase: Phase 4 — Live Soak & Optional Official Bot Transport
Next: Set `bot owner add <your_discord_user_id>`, refresh token via `bot token` (previous session closed with 4004), soak owner commands + context-aware emojis + ignore list live, and optionally add Official Bot transport (`src/transport/bot/`) if preparing for public release.
Stop When: Requested Phase 4 feature/soak is verified with `npm run verify`, merged `dev` -> `main`, and packed.

## Setup, Targets & Pins
- **Repo & Branches:** `~/discord-gemini-gateway` (`dev` working, `main` release) = `https://github.com/cozmicat123/discord-gemini-gateway` (private)
- **Pack output:** `/sdcard/Download/pack-discord-gemini-gateway.txt` (generated via `./pack.sh`)
- **Dev machine:** OnePlus 12 (`CPH2573`), YAAP Vanilla Android 17 (no GApps), unrooted Termux-only (`node 26.13.1`, `git 2.56.1`).
- **Upstream / Reference Pins:** `reference/aegires-api/` (`e7b2ae2`); `agent-kit` (`pack.sh=5baf3f33`, `run.sh=8519b890`); Gemini `v1beta` `generateContent` (`responseJsonSchema`, `x-goog-api-key` header, inline vision).

## Architecture (Locked v2.1)
- **Zero-dep Node.js ESM (`>=22`):** Native `fetch`, `WebSocket`, `node:zlib`; zero npm packages.
- **Isolated Discord Transport (`src/transport/`):** User-account transport (`src/transport/user/`, Aegires-matched, empty body on `PUT` reaction / `DELETE` message, `GUILD_MESSAGE_TYPING` omitted, `RESUMED` skips redundant bootstrap) behind `createTransport(cfg)`.
- **Deterministic Owner Differentiator & Ignore Store (`src/owner.mjs`, `src/ignore.mjs`):** Code-gated to `OWNER_USER_IDS` + `OWNER_PREFIX` (default `.`) before Gemini runs: `.say`, `.reply`, `.del`/`.unreply`, `.react`, `.unreact`, `.ignore`, `.unignore`, `.ignored`. Persistent `.run/ignored.json` live-reloads and excludes ignored users from both triggers and AI context.
- **Pure Persona + Context-Aware Emojis:** `prompt.txt` goes verbatim into `systemInstruction`. `EmojiValidator` ranks guild emojis by active chat keywords + message/reaction usage (cap `48`) and validates Unicode emojis via `Intl.Segmenter`.
- **Debounce + Quota-Aware Router:** `DEBOUNCE_DIRECT_MS=1400`, `DEBOUNCE_MS=2200`, `AMBIENT_COOLDOWN_MS=15000`, `REACT_COOLDOWN_MS=45000`; `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` fast tier, `gemini-3.6-flash` heavy tier with `x-goog-api-key` header auth, `MAX_TOKENS` truncation fallback, Pacific-midnight daily-429 parking, multi-key rotation, and `.run/quota.json` exhaustion alerts.

## File Map (compact)
- `src/bot.mjs`, `src/config.mjs`, `src/context.mjs`, `src/debounce.mjs`, `src/emoji.mjs`, `src/ignore.mjs`, `src/owner.mjs`, `src/vision.mjs`, `src/ctl.mjs`: Core gateway, context, vision, emoji validator, ignore store, owner commands, daemon + CLI control.
- `src/transport/` (`index.mjs`, `user/{index,api,gateway,zlib_stream,super_properties}.mjs`): Isolated Discord transport boundary.
- `src/gemini/` (`schema.mjs`, `router.mjs`): Structured JSON action schema + quota-aware multi-key router.
- `gwctl.sh`, `test/verify.mjs`, `README.md`: CLI (`start|stop|restart|status|logs|token|owner|ignore|prompt|key|verify`), offline test suite, docs. Symlinked as `bot` and `gw` in `$PREFIX/bin`.
- `AGENTS.md`, `STATE.md`, `pack.sh`, `run.sh`, `reference/aegires-api/`: Agent workflow kit + Discord protocol ref.

## Verified Facts
- **Offline Suite (`npm run verify`, 2026-12-15):** 12/12 passing (config + owner IDs, context-aware `EmojiValidator` + `Intl.Segmenter`, inline vision + stream cancel, reply-chain + seeded reactions + `purgeUser`, debouncer, pure-persona schema, `x-goog-api-key` + `MAX_TOKENS` fallback + Pacific-midnight 429 router, `GatewayZlibStream`, empty-body REST reaction/delete, `IgnoreStore` + zero-AI `OwnerCommandHandler`, offline E2E + `RESUMED` skip, Phase 2+3 schema guidance).
- **Local gitignored config (`chmod 600`):** `.env`, `keys.env` (`gemini`, `default`), `prompt.txt`, `.run/ignored.json`.

## Milestones & Open Items
- [x] Phase 1: Bootstrapped `cozmicat123/discord-gemini-gateway`, built zero-dep v2 gateway + CLI, passed 9/9 offline + live E2E, merged `dev` -> `main`.
- [x] Phase 2: Live `all`-mode + vision soak, tuned debounce/cooldowns and reaction restraint, `.run/quota.json` alerts, `bot prompt` CLI, 10/10 offline tests, merged `dev` -> `main`.
- [x] Phase 3: Full codebase audit & hardening (header auth, `MAX_TOKENS` fallback, empty-body REST, `RESUMED` skip, map pruning, stream cancel, multi-chunk context recording), context-aware emoji shortlisting + `Intl.Segmenter`, deterministic owner commands (`.say`/`.reply`/`.del`/`.react`/`.unreact`/`.ignore`/`.unignore`/`.ignored`), persistent `IgnoreStore`, `bot token`/`owner`/`ignore` CLI, 12/12 offline tests, merged `dev` -> `main`.
- [ ] Phase 4: Refresh Discord token + add owner ID, live soak of owner commands & context-aware emojis, optional Official Bot transport (`src/transport/bot/`).

## Log
- 2026-12-12: Phase 1 bootstrapped (`343af26`), verified 9/9 offline + live E2E, merged to `main`.
- 2026-12-12: Phase 2 live soak & tuning complete (`f17f068`), 10/10 offline tests, merged `dev` -> `main`, packed.
- 2026-12-15: Phase 3 audit hardening, owner action differentiator, persistent ignore store, context-aware emojis, and `bot token`/`owner`/`ignore` CLI verified 12/12 offline, merged `dev` -> `main`, and packed.
