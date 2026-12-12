# discord-gemini-gateway

Zero-dependency Node.js (`>=22`) Discord-to-Gemini `v1beta` conversational gateway.

## Architecture
- **Isolated Discord Transport (`src/transport/`):** Native WebSocket + REST + streaming `zlib-stream` client isolated behind `createTransport(cfg)` (currently user-account transport; Official Bot transport can plug in cleanly).
- **Pure Persona + Structured JSON Actions (`src/gemini/schema.mjs`):** `prompt.txt` is sent verbatim as `systemInstruction` with zero hidden behavioral rules. Single-turn `responseJsonSchema` outputs `{ decision, target_message_id, reply_text, emoji }`.
- **Inline Vision (`src/vision.mjs`):** Fetches attached PNG/JPEG/WebP images directly into Gemini `inlineData`.
- **Debounced Multi-User Context (`src/debounce.mjs`, `src/context.mjs`):** Merges rapid human bursts, tracks reply chains and reactions, and resolves outgoing `@mentions` cleanly.
- **Deterministic Emoji Validation (`src/emoji.mjs`):** Validates server custom emojis and Unicode reactions without Nitro failures.
- **Quota-Aware Multi-Key Router (`src/gemini/router.mjs`):** Routes casual turns to `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`, reserves `gemini-3.6-flash` for heavy turns, parks daily-429 pairs until Pacific midnight, and rotates across keys in `keys.env`.

## Setup
1. Copy `.env.example` to `.env` (`chmod 600`) and fill `DISCORD_TOKEN` and `DISCORD_CHANNELS`.
2. Copy `prompt.example.txt` to `prompt.txt` (`chmod 600`) with your persona prompt.
3. Add at least one Google AI Studio API key:

    ./gwctl.sh key add default

## Control
    ./gwctl.sh start
    ./gwctl.sh status
    ./gwctl.sh logs 40
    ./gwctl.sh restart
    ./gwctl.sh stop
    ./gwctl.sh key list
    ./gwctl.sh verify
