#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PROJECT="${1:-$(basename "$ROOT")}"
PACK_NAME="pack-${PROJECT}.txt"
OUT_LOCAL="${ROOT}/${PACK_NAME}"
DL_DIR="${HOME}/storage/downloads"

for f in AGENTS.md STATE.md; do
  if [ ! -f "${ROOT}/${f}" ]; then
    echo "ERROR: missing ${ROOT}/${f}" >&2
    exit 1
  fi
done

STATE_LINES="$(wc -l < "${ROOT}/STATE.md" | tr -d ' ')"
if [ "${STATE_LINES}" -gt 100 ]; then
  echo "WARN: STATE.md is ${STATE_LINES} lines (target <= 80-100); compact before next phase." >&2
fi

TMP_FILE="${ROOT}/.pack.tmp.$$"
trap 'rm -f "${TMP_FILE}"' EXIT

{
  printf '<<<BEGIN_OF_PACK: %s | project=%s | utc=%s>>>\n\n' \
    "${PACK_NAME}" "${PROJECT}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for f in AGENTS.md STATE.md; do
    LINES="$(wc -l < "${ROOT}/${f}" | tr -d ' ')"
    FSHA="$(sha256sum "${ROOT}/${f}" | awk '{print $1}')"
    printf '=== FILE: %s | LINES: %s | SHA256: %s ===\n' "${f}" "${LINES}" "${FSHA}"
    cat "${ROOT}/${f}"
    printf '\n=== END FILE: %s (LINES: %s) ===\n\n' "${f}" "${LINES}"
  done
  cat <<'GATE'
=== ACTIVE SESSION LOCK (ENFORCE STRICTLY) ===
1. Always echo the exact sha256 from END_OF_PACK on "start".
2. Always quote the exact verified file:line and symbol BEFORE any edit, patch, hook, or regex (run a read-only inspect turn first if unseen).
3. Always stop when STATE.md "Stop When" is met: commit, update STATE.md, run ./pack.sh, and output DONE. Always treat casual replies ("lets move", "continue", "next", "go ahead") at a phase boundary as finishing/packing the current phase unless the owner writes literal "OVERRIDE PHASE STOP".
=== END ACTIVE SESSION LOCK ===
GATE
} > "${TMP_FILE}"

PACK_SHA="$(sha256sum "${TMP_FILE}" | awk '{print $1}')"
printf '<<<END_OF_PACK: %s | sha256=%s>>>\n' "${PACK_NAME}" "${PACK_SHA}" >> "${TMP_FILE}"

mv -f "${TMP_FILE}" "${OUT_LOCAL}"

if [ -d "${DL_DIR}" ]; then
  rm -f "${DL_DIR}/${PACK_NAME}"
  cp "${OUT_LOCAL}" "${DL_DIR}/${PACK_NAME}"
  echo "Packed: ${DL_DIR}/${PACK_NAME} | sha256=${PACK_SHA}"
else
  echo "Packed locally: ${OUT_LOCAL} | sha256=${PACK_SHA}"
  echo "WARN: ${DL_DIR} not found (run termux-setup-storage to enable /sdcard/Download copy)." >&2
fi
