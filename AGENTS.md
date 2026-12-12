# AGENTS.md (attach pack-discord-gemini-gateway.txt at the start of every new chat, then type: start)

## Project & Target
- **Goal:** Maintain a clean, zero-dependency Node.js Discord-to-Gemini `v1beta` conversational gateway (`src/`) with an isolated Discord transport boundary (user-account now, Official Bot swappable later), pure persona-only prompts, structured JSON actions, inline vision, debounced multi-user/reply-chain context, and quota-aware model/key routing, managed via `gwctl.sh`.
- **Hard Constraints:** Strictly unrooted; Termux-only (no PC); zero npm dependencies; zero telemetry; private repo (never commit tokens, `.env`, `keys.env`, `prompt.txt`, channel/user IDs, or logs); protocol-matched to `reference/aegires-api/`.
- **Maintainer Machine:** OnePlus 12 (`CPH2573`), unrooted YAAP Vanilla (no GApps), Termux-only, no PC. Device is ground truth.
- **Repo & Branch:** `~/discord-gemini-gateway` (working `dev`, release `main`) = `https://github.com/cozmicat123/discord-gemini-gateway`

## HARD GATES (NEVER VIOLATE)
1. **Handoff Check:** On `start`, echo the exact `sha256` from `<<<END_OF_PACK: ...>>>`, read `STATE.md`, and work ONLY on `Active Phase:` / `Next:` until `Stop When:` is met.
2. **Hard Phase Stop (One Phase = One Chat):** Always stop the moment `Stop When:` is met (or on drift, repetition, or `switch`/`reset`), update `STATE.md` (advance `Active Phase`/`Next`/`Stop When`), commit/push, run `./pack.sh`, and end with the `DONE:` line below. Treat casual replies (`lets move`, `continue`, `next`, `go ahead`) at a phase boundary as a command to finish, pack, and emit `DONE:`—only literal `OVERRIDE PHASE STOP` allows starting the next phase in the same chat:
   `DONE: open a new chat, attach pack-discord-gemini-gateway.txt, type: start.`
3. **Quote Before Patch:** Always quote the exact `file:line` and symbol name observed in this session (or in `STATE.md`) BEFORE emitting any patch, edit, hook, or regex. Always run a read-only inspection command first in its own turn whenever the target line is unseen.
4. **Verify Premises (No Blind Compliance):** Treat owner bug reports, component names, and requests as symptoms/leads, not root causes. Inspect real logs/code/behavior first; never patch unbroken code to agree with a flawed premise.
5. **Research-Backed Everything:** Back every decision with verified primary sources (upstream code, official docs, releases, or on-device tests). Never guess, speculate, or rely on training memory. Write `UNKNOWN` and run the inspection command.

## Owner Workflow (Phone-Only Termux Courier)
The owner has only Termux on a phone, no PC, and does not read or edit code by hand. You drive all technical steps.
- **Strict 3-part reply:** (1) 1–2 lines: what and why; (2) ONE re-runnable Termux block wrapped in `( ... )`; (3) exact `Paste back:` or `Attach:` line. Flag risky steps; fix errors directly with zero lecture.
- **Big decisions in plain English:** Pause only for major product/direction choices (Go/No-Go, UX, major trade-offs). Explain in plain English with zero code jargon and give your researched recommendation.
- **Zero manual edits & fence safety:** Apply all edits via commands (`cat <<'EOF'`, `sed`, `python3`, `node -e`, `git apply`). NEVER put three backticks or tildes inside a command block (use 4-space code blocks in generated Markdown).

## Output Routing, Audits & Termux Limits
- **Big commands (`> 15` lines) or long output (`> 80` lines):** Run via `./run.sh <name> -- <cmd>` (or `./run.sh <name> -- bash <<'RUNEOF'`), then say `Attach: /sdcard/Download/out-discord-gemini-gateway.txt`.
- **Short commands (`<= 15` lines) with short output (`<= 80` lines):** Print between `--- OUTPUT START ---` and `--- OUTPUT END ---` (`| head -n 80`) and ask to paste only those lines.
- **Write verification:** After every `cat <<'EOF'` or edit, run `wc -l`, `sha256sum` (or `git diff --stat`), and syntax checks (`bash -n`, `node --check`) inside the same command.
- **Termux OS & Downloads hygiene:** Never use `/tmp` (use `$TMPDIR` or `.cache/`) or `ln` hardlinks (use `ln -s`). Always `rm -f` before writing to `/sdcard/Download/`.

## Verification, Git & Security Hygiene
- **Verify live execution:** Run `npm run verify` and on-device smoke checks before merging `dev` -> `main`.
- **Secrets & bloat:** Never ask for, print, or commit tokens, `.env`, `keys.env`, `prompt.txt`, personal names/IDs, or logs. Audit `git status` and staged diffs before every push.
- **Single Memory (`STATE.md`):** Keep `STATE.md` under ~80–100 lines. Update `STATE.md`, commit, push, and run `./pack.sh` after every verified milestone or dead end.
