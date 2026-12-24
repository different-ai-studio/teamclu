#!/usr/bin/env bash
# Phase 4 Step 4: Sync Belayo OSS objects belonging to the migrated ~20 orgs
# into Hangzhou Prod OSS buckets using `ossutil`.
#
# Supports `--dry-run` (default) and `--apply`, and can be run once before the
# cutover window (pre-sync) and once during the window (incremental delta).
#
# Required env:
#   SRC_OSS_CONFIG   path to ossutil config for Belayo OSS account
#   DST_OSS_CONFIG   path to ossutil config for Hangzhou Prod OSS account
#   SRC_BLOBS_BUCKET e.g. oss://belayo-team-blobs
#   DST_BLOBS_BUCKET e.g. oss://prod-team-blobs
#   SRC_SKILLS_BUCKET (optional) e.g. oss://belayo-team-skills
#   DST_SKILLS_BUCKET (optional) e.g. oss://prod-team-skills
#   SRC_ATTACH_BUCKET (optional) e.g. oss://belayo-attachments
#   DST_ATTACH_BUCKET (optional) e.g. oss://prod-attachments
#
# Usage:
#   ./scripts/belayo-to-prod/04-sync-oss.sh --bundle-dir /tmp/belayo-bundle-batch1 [--dry-run | --apply]

set -euo pipefail

BUNDLE_DIR=""
APPLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle-dir) BUNDLE_DIR="$2"; shift 2 ;;
    --dry-run)    APPLY=0; shift ;;
    --apply)      APPLY=1; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$BUNDLE_DIR" || ! -f "$BUNDLE_DIR/oss-prefixes.json" ]]; then
  echo "Usage: $0 --bundle-dir <bundle-dir> [--dry-run | --apply]" >&2
  exit 2
fi

command -v ossutil >/dev/null 2>&1 || { echo "Error: ossutil not found in PATH" >&2; exit 2; }
command -v node >/dev/null 2>&1 || { echo "Error: node not found in PATH" >&2; exit 2; }

: "${SRC_OSS_CONFIG:?SRC_OSS_CONFIG is required}"
: "${DST_OSS_CONFIG:?DST_OSS_CONFIG is required}"
: "${SRC_BLOBS_BUCKET:?SRC_BLOBS_BUCKET is required}"
: "${DST_BLOBS_BUCKET:?DST_BLOBS_BUCKET is required}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# Extract team IDs and explicit object keys from oss-prefixes.json
node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
fs.writeFileSync(process.argv[2], (d.teamIds || []).join("\n") + "\n");
fs.writeFileSync(process.argv[3], (d.blobKeys || []).join("\n") + "\n");
fs.writeFileSync(process.argv[4], (d.skillKeys || []).join("\n") + "\n");
' "$BUNDLE_DIR/oss-prefixes.json" "$TMP_DIR/teams.txt" "$TMP_DIR/blobs.txt" "$TMP_DIR/skills.txt"

sync_prefix() {
  local src_bucket="$1"
  local dst_bucket="$2"
  local prefix="$3"
  local local_stage="$TMP_DIR/stage/$prefix"
  mkdir -p "$local_stage"

  if [[ "$APPLY" -eq 0 ]]; then
    echo "  [dry-run] ${src_bucket%/}/${prefix} -> ${dst_bucket%/}/${prefix}"
    return 0
  fi
  echo "  [sync] ${src_bucket%/}/${prefix} -> ${dst_bucket%/}/${prefix}"
  ossutil -c "$SRC_OSS_CONFIG" cp -r -u "${src_bucket%/}/${prefix}" "$local_stage" >/dev/null
  ossutil -c "$DST_OSS_CONFIG" cp -r -u "$local_stage" "${dst_bucket%/}/${prefix}" >/dev/null
  rm -rf "$local_stage"
}

echo "=== OSS Sync [mode=$([[ "$APPLY" -eq 1 ]] && echo APPLY || echo DRY-RUN)] ==="

while IFS= read -r team_id; do
  [[ -z "$team_id" ]] && continue
  sync_prefix "$SRC_BLOBS_BUCKET" "$DST_BLOBS_BUCKET" "${team_id}/"
  if [[ -n "${SRC_ATTACH_BUCKET:-}" && -n "${DST_ATTACH_BUCKET:-}" ]]; then
    sync_prefix "$SRC_ATTACH_BUCKET" "$DST_ATTACH_BUCKET" "${team_id}/"
  fi
  if [[ -n "${SRC_SKILLS_BUCKET:-}" && -n "${DST_SKILLS_BUCKET:-}" ]]; then
    sync_prefix "$SRC_SKILLS_BUCKET" "$DST_SKILLS_BUCKET" "${team_id}/"
  fi
done < "$TMP_DIR/teams.txt"

echo "✓ OSS sync finished."
