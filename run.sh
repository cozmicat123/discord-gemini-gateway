#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 3 ] || [ "$2" != "--" ]; then
  echo "Usage: ./run.sh <run-name> -- <command...>" >&2
  exit 2
fi

RUN_NAME="$1"
shift 2

ROOT="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$(basename "$ROOT")"
DL_DIR="${HOME}/storage/downloads"
DL_NAME="out-${PROJECT}.txt"
DL_FILE="${DL_DIR}/${DL_NAME}"
LOG_DIR="${ROOT}/.cache"
mkdir -p "${LOG_DIR}"
LOG="${LOG_DIR}/${RUN_NAME}.txt"
rm -f "${LOG}" "${DL_FILE}"

exec 3>&1 4>&2
START_TS="$(date +%s)"
TICKER_PID=""

(
  spid=""
  trap 'kill "${spid:-}" 2>/dev/null || true; exit 0' TERM INT
  while true; do
    sleep 20 &
    spid=$!
    wait "$spid" || break
    ELAPSED=$(( $(date +%s) - START_TS ))
    printf '[%s] still running: %s (%ds elapsed)...\n' "$(date +%H:%M:%S)" "${RUN_NAME}" "${ELAPSED}" >&3
  done
) </dev/null &
TICKER_PID=$!

finish() {
  local rc=$?
  set +e
  trap - EXIT INT TERM
  if [ -n "${TICKER_PID:-}" ]; then
    kill "${TICKER_PID}" 2>/dev/null || true
    wait "${TICKER_PID}" 2>/dev/null || true
  fi
  exec 1>&3 2>&4
  printf '\nFINAL_EXIT_CODE=%d\n' "${rc}" >> "${LOG}"
  local sha
  sha="$(sha256sum "${LOG}" | awk '{print $1}')"
  printf '<<<END_OF_FILE: %s | run=%s | sha256=%s>>>\n' "${DL_NAME}" "${RUN_NAME}" "${sha}" >> "${LOG}"
  if [ -d "${DL_DIR}" ]; then
    rm -f "${DL_FILE}"
    cp "${LOG}" "${DL_FILE}"
    printf '[%s] DONE (exit=%d) | Attach: /sdcard/Download/%s | sha256=%s\n' \
      "$(date +%H:%M:%S)" "${rc}" "${DL_NAME}" "${sha}"
  else
    printf '[%s] DONE (exit=%d) | Log: %s | sha256=%s\n' \
      "$(date +%H:%M:%S)" "${rc}" "${LOG}" "${sha}"
  fi
  exit "${rc}"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf '[%s] START: %s\n' "$(date +%H:%M:%S)" "${RUN_NAME}" >&3
exec >"${LOG}" 2>&1
printf '=== RUN: %s | UTC: %s ===\n' "${RUN_NAME}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
"$@"
