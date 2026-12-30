#!/bin/sh
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh "$here/stage-image.sh" "$work/image"
cd "$work/image"
test "$(wc -l < prod/inputs.sha256)" -eq 10
(cd migrations && sha256sum -c ../prod/inputs.sha256 >/dev/null)
(cd prod && sha256sum -c outputs.sha256 >/dev/null)
# No edits to the canonical bytes. The same image must keep serving Dev.
test "$(find prod -name '*.sql' | wc -l)" -eq 10
grep -q 'set local role teamclu_platform_function_owner' prod/20261220100000_*.sql
if grep -q 'set local role teamclu_platform_function_owner' migrations/20261220100000_*.sql; then exit 1; fi
grep -q 'grant execute on function amux.removed_environment_grantor' prod/20261227141210_*.sql
grep -q 'amux.frozen_guard_user_exists' prod/20261227141210_*.sql
if grep -Eiq 'grant select.*auth.users|create policy.*auth.users' prod/*.sql; then exit 1; fi
printf '\n-- changed upstream\n' >> migrations/20261220100000_team_agent_access_by_member_and_role.sql
if python3 "$here/prod/generate.py" migrations invalid 2>error; then exit 1; fi
grep -q 'source mismatch' error
echo 'PASS: owner adapters, canonical input and checksum drift'
