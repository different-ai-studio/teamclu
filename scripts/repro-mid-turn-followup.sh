#!/usr/bin/env bash
# Client-store simulation for the mid-turn follow-up race.
#
# Usage:
#   scripts/repro-mid-turn-followup.sh
#
# The live-daemon half previously injected via POST /v1/session-live/ingest
# (removed with the outbound local fast path). Re-run mid-turn scenarios by
# sending from the UI / Cloud API against a live session.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> Client-side simulation"
pnpm --filter @teamclu/app exec vitest run src/lib/__tests__/mid-turn-followup-repro.test.ts -t "client store simulation"
