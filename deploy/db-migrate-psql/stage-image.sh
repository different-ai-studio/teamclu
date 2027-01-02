#!/bin/sh
set -eu
export LC_ALL=C
umask 022

bundle=${1:?Usage: stage-image.sh NEW_DIRECTORY}
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
source_sql="$here/../../services/supabase/migrations"

mkdir "$bundle"
mkdir "$bundle/migrations"
cp "$here/Dockerfile" "$here/image-entrypoint.sh" "$here/runner.sh" "$bundle/"

for sql in "$source_sql"/*.sql; do
    filename=${sql##*/}
    if [ ! -f "$sql" ] || [ -L "$sql" ] ||
       ! printf '%s\n' "$filename" | grep -Eq '^[0-9]{14}_[A-Za-z0-9_]+\.sql$'; then
        printf 'Invalid migration file: %s\n' "$filename" >&2
        exit 1
    fi
    cp "$sql" "$bundle/migrations/$filename"
done
(
    cd "$bundle/migrations"
    for sql in *.sql; do
        sha256sum "$sql"
    done >migrations.sha256
)
python3 "$here/prod/generate.py" "$bundle/migrations" "$bundle/prod"

# Use the same PG17 parser as services/fc, only on the build host.
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
cp "$here"/unified/package*.json "$here"/unified/compile.cjs "$here"/unified/legacy.sha256 "$build/"
(cd "$build" && npm ci --ignore-scripts --no-audit --no-fund >&2)
node "$build/compile.cjs" "$bundle/migrations" "$bundle/unified"
cp "$here/unified/legacy.sha256" "$here/unified/steps.sql" "$bundle/unified/"
