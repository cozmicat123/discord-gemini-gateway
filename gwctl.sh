#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
REPO_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
CTL_MJS="$REPO_DIR/src/ctl.mjs"
ENV_FILE="$REPO_DIR/.env"
KEYS_FILE="$REPO_DIR/keys.env"
PROMPT_FILE="$REPO_DIR/prompt.txt"
RUN_DIR="$REPO_DIR/.run"
WAKELOCK_MARKER="$RUN_DIR/gateway.wakelock"

ensure_run_dir() {
  mkdir -p "$RUN_DIR"
}

validate_key_name() {
  if [[ ! "${1:-}" =~ ^[A-Za-z0-9_-]{1,32}$ ]]; then
    echo "ERROR: key name must be 1-32 chars [A-Za-z0-9_-]" >&2
    return 2
  fi
}

validate_snowflake() {
  if [[ ! "${1:-}" =~ ^[0-9]{15,22}$ ]]; then
    echo "ERROR: expected a numeric Discord ID (15-22 digits)" >&2
    return 2
  fi
}

mask_secret() {
  local s="${1:-}"
  local len="${#s}"
  if [ "$len" -eq 0 ]; then
    printf '%s' "<unset>"
  elif [ "$len" -le 10 ]; then
    printf '%s' "***"
  else
    printf '%s...%s' "${s:0:4}" "${s: -4}"
  fi
}

# Shared atomic .env updater (chmod 600, preserves all other keys/comments).
set_env_var() {
  local key="$1"
  local val="$2"
  ENV_KEY="$key" ENV_VAL="$val" ENV_PATH="$ENV_FILE" node --input-type=module -e '
    import fs from "node:fs";
    const key = process.env.ENV_KEY;
    const val = process.env.ENV_VAL ?? "";
    const file = process.env.ENV_PATH;
    const re = new RegExp(`^\\s*${key}\\s*=`);
    let found = false;
    const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : [];
    const next = lines.map((l) => (re.test(l) ? ((found = true), `${key}=${val}`) : l));
    if (!found) next.push(`${key}=${val}`);
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, next.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  '
}

get_env_var() {
  local key="$1"
  if [ ! -f "$ENV_FILE" ]; then return 0; fi
  awk -F= -v k="$key" '$0 ~ "^[[:space:]]*" k "[[:space:]]*=" { print substr($0, index($0, "=") + 1); exit }' "$ENV_FILE" \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^["'"'"']//' -e 's/["'"'"']$//'
}

acquire_wakelock() {
  ensure_run_dir
  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
    touch "$WAKELOCK_MARKER"
  fi
}

release_wakelock() {
  if [ -f "$WAKELOCK_MARKER" ]; then
    if command -v termux-wake-unlock >/dev/null 2>&1; then
      termux-wake-unlock || true
    fi
    rm -f "$WAKELOCK_MARKER"
  fi
}

is_gateway_running() {
  if [ ! -f "$RUN_DIR/gateway.pid" ]; then
    return 1
  fi
  local pid
  pid="$(tr -d '[:space:]' < "$RUN_DIR/gateway.pid" 2>/dev/null || true)"
  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    rm -f "$RUN_DIR/gateway.pid"
    release_wakelock
    return 1
  fi
  if [ -r "/proc/$pid/cmdline" ]; then
    if ! tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "bot.mjs"; then
      rm -f "$RUN_DIR/gateway.pid"
      release_wakelock
      return 1
    fi
  fi
  return 0
}

cmd_start() {
  acquire_wakelock
  if ! node "$CTL_MJS" start; then
    release_wakelock
    return 1
  fi
}

cmd_stop() {
  node "$CTL_MJS" stop || true
  release_wakelock
}

cmd_restart() {
  cmd_stop
  sleep 1
  cmd_start
}

cmd_token() {
  local tok=""
  if [ -t 0 ]; then
    read -r -s -p "Paste Discord user token (hidden): " tok
    echo ""
  else
    IFS= read -r tok || true
  fi
  tok="$(printf '%s' "$tok" | tr -d '[:space:]' | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//')"
  if [ -z "$tok" ] || [[ "$tok" == Bot* ]] || [[ "$tok" != *.* ]]; then
    echo "ERROR: expected a raw Discord user token (no 'Bot ' prefix)." >&2
    return 2
  fi
  set_env_var "DISCORD_TOKEN" "$tok"
  echo "Updated DISCORD_TOKEN ($(mask_secret "$tok"), len=${#tok}); other .env settings untouched."
  if is_gateway_running; then
    echo "Restarting gateway to apply new token..."
    cmd_restart
  fi
}

cmd_owner() {
  local sub="${1:-list}"
  shift || true
  local current
  current="$(get_env_var "OWNER_USER_IDS")"

  case "$sub" in
    list)
      if [ -z "$current" ]; then
        echo "No OWNER_USER_IDS set. Run: $(basename "$0") owner add <your_discord_user_id>"
      else
        echo "OWNER_USER_IDS=$current"
      fi
      ;;
    add)
      local uid="${1:-}"
      validate_snowflake "$uid"
      local updated
      updated="$(CUR="$current" UID_IN="$uid" node --input-type=module -e '
        const s = new Set((process.env.CUR || "").split(",").map((x) => x.trim()).filter(Boolean));
        s.add(process.env.UID_IN.trim());
        console.log([...s].join(","));
      ')"
      set_env_var "OWNER_USER_IDS" "$updated"
      echo "Saved OWNER_USER_IDS ($updated)."
      if is_gateway_running; then cmd_restart; fi
      ;;
    rm)
      local uid="${1:-}"
      validate_snowflake "$uid"
      local updated
      updated="$(CUR="$current" UID_IN="$uid" node --input-type=module -e '
        const s = new Set((process.env.CUR || "").split(",").map((x) => x.trim()).filter(Boolean));
        s.delete(process.env.UID_IN.trim());
        console.log([...s].join(","));
      ')"
      set_env_var "OWNER_USER_IDS" "$updated"
      echo "Updated OWNER_USER_IDS (${updated:-<none>})."
      if is_gateway_running; then cmd_restart; fi
      ;;
    *)
      echo "Usage: $(basename "$0") owner {list|add <user_id>|rm <user_id>}" >&2
      return 2
      ;;
  esac
}

cmd_key() {
  local sub="${1:-list}"
  shift || true

  case "$sub" in
    list)
      if [ ! -f "$KEYS_FILE" ] || ! grep -q '^KEY_' "$KEYS_FILE" 2>/dev/null; then
        echo "No Gemini API keys stored yet. Run: $(basename "$0") key add default"
        return 0
      fi
      local active
      active="$(awk -F= '/^ACTIVE_KEY=/{print $2; exit}' "$KEYS_FILE" | tr -d '[:space:]')"
      while IFS= read -r line; do
        [[ "$line" == KEY_*=* ]] || continue
        local kname="${line%%=*}"
        kname="${kname#KEY_}"
        local kval="${line#*=}"
        local mark=" "
        [ "$kname" = "$active" ] && mark="*"
        printf '%s %-16s %s\n' "$mark" "$kname" "$(mask_secret "$kval")"
      done < "$KEYS_FILE"
      ;;
    use)
      local name="${1:-}"
      validate_key_name "$name"
      if [ ! -f "$KEYS_FILE" ] || ! grep -q "^KEY_${name}=" "$KEYS_FILE"; then
        echo "ERROR: key '$name' not found. Run '$(basename "$0") key list'." >&2
        return 1
      fi
      local tmp="${KEYS_FILE}.tmp.$$"
      umask 077
      {
        echo "# Managed by: gwctl.sh key (gitignored, chmod 600)"
        echo "ACTIVE_KEY=$name"
        grep '^KEY_' "$KEYS_FILE" || true
      } > "$tmp"
      mv "$tmp" "$KEYS_FILE"
      chmod 600 "$KEYS_FILE"
      echo "Active Gemini key set to: $name (restart gateway to apply)"
      ;;
    add)
      local name="${1:-}"
      local flag="${2:-}"
      validate_key_name "$name"
      local keyval=""
      if [ -t 0 ]; then
        read -r -s -p "Paste Google AI Studio API key for '$name': " keyval
        echo ""
      else
        IFS= read -r keyval || true
      fi
      keyval="$(printf '%s' "$keyval" | tr -d '[:space:]')"
      if [ -z "$keyval" ]; then
        echo "ERROR: empty API key aborted." >&2
        return 1
      fi
      local active=""
      if [ -f "$KEYS_FILE" ]; then
        active="$(awk -F= '/^ACTIVE_KEY=/{print $2; exit}' "$KEYS_FILE" | tr -d '[:space:]')"
      fi
      if [ -z "$active" ] || [ "$flag" = "--use" ]; then
        active="$name"
      fi
      local tmp="${KEYS_FILE}.tmp.$$"
      umask 077
      {
        echo "# Managed by: gwctl.sh key (gitignored, chmod 600)"
        echo "ACTIVE_KEY=$active"
        if [ -f "$KEYS_FILE" ]; then
          grep '^KEY_' "$KEYS_FILE" | grep -v "^KEY_${name}=" || true
        fi
        printf 'KEY_%s=%s\n' "$name" "$keyval"
      } > "$tmp"
      mv "$tmp" "$KEYS_FILE"
      chmod 600 "$KEYS_FILE"
      echo "Saved key '$name' ($(mask_secret "$keyval")). Active key: $active"
      ;;
    rm)
      local name="${1:-}"
      validate_key_name "$name"
      if [ ! -f "$KEYS_FILE" ] || ! grep -q "^KEY_${name}=" "$KEYS_FILE"; then
        echo "ERROR: key '$name' not found." >&2
        return 1
      fi
      local active
      active="$(awk -F= '/^ACTIVE_KEY=/{print $2; exit}' "$KEYS_FILE" | tr -d '[:space:]')"
      local remaining
      remaining="$(grep '^KEY_' "$KEYS_FILE" | grep -v "^KEY_${name}=" || true)"
      if [ "$active" = "$name" ]; then
        active="$(printf '%s\n' "$remaining" | awk -F= '/^KEY_/{sub(/^KEY_/,"",$1); print $1; exit}')"
      fi
      local tmp="${KEYS_FILE}.tmp.$$"
      umask 077
      {
        echo "# Managed by: gwctl.sh key (gitignored, chmod 600)"
        [ -n "$active" ] && echo "ACTIVE_KEY=$active"
        [ -n "$remaining" ] && printf '%s\n' "$remaining"
      } > "$tmp"
      mv "$tmp" "$KEYS_FILE"
      chmod 600 "$KEYS_FILE"
      echo "Removed key '$name'. Active key: ${active:-<none>}"
      ;;
    *)
      echo "Usage: $(basename "$0") key {list|use <name>|add <name> [--use]|rm <name>}" >&2
      return 2
      ;;
  esac
}

cmd_prompt() {
  local sub="${1:-show}"
  shift || true
  case "$sub" in
    show)
      if [ ! -f "$PROMPT_FILE" ]; then
        echo "No prompt.txt yet. Run: $(basename "$0") prompt edit"
        return 0
      fi
      cat "$PROMPT_FILE"
      ;;
    edit)
      touch "$PROMPT_FILE"
      chmod 600 "$PROMPT_FILE"
      local ed="${EDITOR:-nano}"
      if ! command -v "$ed" >/dev/null 2>&1; then ed="vi"; fi
      "$ed" "$PROMPT_FILE"
      chmod 600 "$PROMPT_FILE"
      echo "Updated prompt.txt ($(wc -c < "$PROMPT_FILE") bytes)."
      if is_gateway_running; then cmd_restart; fi
      ;;
    set)
      local text="$*"
      if [ -z "$text" ] && [ ! -t 0 ]; then
        text="$(cat)"
      fi
      if [ -z "$text" ]; then
        echo "Usage: $(basename "$0") prompt set <new prompt text>" >&2
        return 2
      fi
      umask 077
      printf '%s\n' "$text" > "$PROMPT_FILE"
      chmod 600 "$PROMPT_FILE"
      echo "Saved prompt.txt ($(wc -c < "$PROMPT_FILE") bytes)."
      if is_gateway_running; then cmd_restart; fi
      ;;
    *)
      echo "Usage: $(basename "$0") prompt {show|edit|set <text>}" >&2
      return 2
      ;;
  esac
}

case "${1:-}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_restart ;;
  status)  node "$CTL_MJS" status ;;
  logs)    node "$CTL_MJS" logs "${2:-40}" ;;
  token)   cmd_token ;;
  owner)   shift; cmd_owner "$@" ;;
  ignore)  shift; node "$CTL_MJS" ignore "$@" ;;
  prompt)  shift; cmd_prompt "$@" ;;
  key)     shift; cmd_key "$@" ;;
  verify)  node "$REPO_DIR/test/verify.mjs" ;;
  *)
    echo "Usage: $(basename "$0") {start|stop|restart|status|logs [N]|token|owner <list|add|rm>|ignore <list|add|rm>|prompt <show|edit|set>|key <list|use|add|rm>|verify}"
    exit 2
    ;;
esac
