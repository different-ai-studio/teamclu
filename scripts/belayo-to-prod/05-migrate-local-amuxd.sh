#!/usr/bin/env bash
# Phase 4 Step 5 (macOS / Linux): Migrate local white-label amuxd & personal
# secrets (~/.amuxd-<brand>, ~/.<brand>) into the official TeamClu directories
# (~/.amuxd, ~/.teamclu) and retarget backend.toml to Hangzhou Prod.
#
# Safe by default:
#   - Creates timestamped backups before modifying anything
#   - Never overwrites an existing team directory in ~/.amuxd/teams/
#   - Preserves channels, team secret.key / secrets.enc, cron, mcp.json
#   - Rewrites cloud_api_url / broker_url to official Prod & clears stale
#     Belayo refresh_token so the daemon cleanly re-authenticates on Prod
#
# Usage:
#   ./scripts/belayo-to-prod/05-migrate-local-amuxd.sh [--brand betly|teamclaw] [--dry-run]

set -euo pipefail

BRAND=""
DRY_RUN=0
PROD_API_URL="${PROD_API_URL:-https://api.teamclu.cn}"
PROD_MQTT_URL="${PROD_MQTT_URL:-wss://mqtt.teamclu.cn/mqtt}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --brand)   BRAND="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

# Auto-detect legacy white-label home if --brand not provided
if [[ -z "$BRAND" ]]; then
  for candidate in betly teamclaw; do
    if [[ -d "$HOME/.amuxd-$candidate" ]]; then
      BRAND="$candidate"
      break
    fi
  done
fi

if [[ -z "$BRAND" ]]; then
  echo "No legacy ~/.amuxd-betly or ~/.amuxd-teamclaw directory found. Nothing to migrate."
  exit 0
fi

SRC_AMUXD="$HOME/.amuxd-$BRAND"
DST_AMUXD="$HOME/.amuxd"
SRC_HOME="$HOME/.$BRAND"
DST_HOME="$HOME/.teamclu"
TS="$(date +%Y%m%d%H%M%S)"

if [[ ! -d "$SRC_AMUXD" ]]; then
  echo "Error: source directory $SRC_AMUXD does not exist." >&2
  exit 1
fi

echo "=== Local amuxd Migration ($SRC_AMUXD -> $DST_AMUXD) ==="
[[ "$DRY_RUN" -eq 1 ]] && echo "Mode: DRY-RUN (no files will be changed)"

# Warn if an old amuxd process is still running
if [[ -f "$SRC_AMUXD/run/amuxd.pid" ]]; then
  OLD_PID="$(cat "$SRC_AMUXD/run/amuxd.pid" 2>/dev/null || true)"
  if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "⚠ Please quit the old $BRAND app / stop amuxd (PID $OLD_PID) before running without --dry-run."
    [[ "$DRY_RUN" -eq 0 ]] && exit 1
  fi
fi

rewrite_backend_toml() {
  local file="$1"
  python3 - "$file" "$PROD_API_URL" "$PROD_MQTT_URL" <<'PY'
import re, sys

path, api_url, mqtt_url = sys.argv[1], sys.argv[2], sys.argv[3]
text = open(path, "r", encoding="utf-8").read()

# Retarget Belayo API / MQTT endpoints to official Prod
text = re.sub(r'https://teamclaw-api\.ucar\.cc', api_url, text)
text = re.sub(r'wss://mqtt\.service\.ucar\.cc/mqtt', mqtt_url, text)
text = re.sub(r'mqtt://transport\.service\.ucar\.cc:1883', mqtt_url, text)

# Clear stale Belayo refresh_token / access_token so daemon does not replay old GoTrue tokens
text = re.sub(r'(?m)^(\s*refresh_token\s*=\s*)"[^"]*"', r'\1""', text)
text = re.sub(r'(?m)^(\s*access_token\s*=\s*)"[^"]*"', r'\1""', text)

open(path, "w", encoding="utf-8").write(text)
PY
}

if [[ "$DRY_RUN" -eq 0 ]]; then
  mkdir -p "$DST_AMUXD/teams" "$DST_HOME"
  if [[ -d "$DST_AMUXD/teams" ]] && [[ -n "$(ls -A "$DST_AMUXD/teams" 2>/dev/null || true)" ]]; then
    BACKUP="$HOME/.amuxd.backup.$TS"
    echo "Backing up existing $DST_AMUXD -> $BACKUP"
    cp -a "$DST_AMUXD" "$BACKUP"
  fi
fi

# 1. Copy teams/<teamId> (skipping _unclaimed and any already-present official team)
if [[ -d "$SRC_AMUXD/teams" ]]; then
  for team_dir in "$SRC_AMUXD/teams"/*; do
    [[ -d "$team_dir" ]] || continue
    team_id="$(basename "$team_dir")"
    [[ "$team_id" == "_unclaimed" ]] && continue
    target_dir="$DST_AMUXD/teams/$team_id"
    if [[ -d "$target_dir" ]]; then
      echo "  [skip] team $team_id already exists in $DST_AMUXD/teams/"
      continue
    fi
    echo "  [copy] team $team_id (workspaces, channels, secret.key, secrets.enc, cron)"
    if [[ "$DRY_RUN" -eq 0 ]]; then
      cp -a "$team_dir" "$target_dir"
      if [[ -f "$target_dir/state/backend.toml" ]]; then
        rewrite_backend_toml "$target_dir/state/backend.toml"
        chmod 600 "$target_dir/state/backend.toml"
      fi
    fi
  done
fi

# 2. Copy mcp.json if destination does not have one
if [[ -f "$SRC_AMUXD/mcp.json" && ! -f "$DST_AMUXD/mcp.json" ]]; then
  echo "  [copy] mcp.json"
  [[ "$DRY_RUN" -eq 0 ]] && cp -a "$SRC_AMUXD/mcp.json" "$DST_AMUXD/mcp.json"
fi

# 3. Copy personal secrets (~/.<brand>/secrets -> ~/.teamclu/secrets) if absent
if [[ -d "$SRC_HOME/secrets" && ! -d "$DST_HOME/secrets" ]]; then
  echo "  [copy] personal secrets ($SRC_HOME/secrets -> $DST_HOME/secrets)"
  [[ "$DRY_RUN" -eq 0 ]] && cp -a "$SRC_HOME/secrets" "$DST_HOME/secrets"
fi

echo ""
echo "✓ Local migration complete."
echo "Next steps:"
echo "  1. Open official TeamClu and sign in via the Betly Admin Portal login link."
echo "  2. Select your migrated team and reconnect local agent if prompted."
