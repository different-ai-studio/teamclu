#!/usr/bin/env bash
# Build exactly once. Both PR acceptance and Dev publication use this candidate.
set -euo pipefail
cd "$(dirname "$0")/.."
commit=$(git rev-parse HEAD)
[[ "$commit" == "${GITHUB_SHA:-$commit}" ]]
lua5.4 test/gateway.lua

digest=$(sed -n 's/^FROM docker.io\/library\/kong@//p' Dockerfile)
index=docker.io/library/kong@sha256:ad6cc0c8cca5b66b3cdab3bde7bc7ca973d4d820dd2c6651a7e3042f5428a76a
amd64=$(docker buildx imagetools inspect --raw "$index" |
  jq -er '.manifests[] | select(.platform.os=="linux" and .platform.architecture=="amd64") | .digest')
[[ "$digest" == "$amd64" ]]
echo "Kong 3.9.4 linux/amd64 $digest"
epoch=$(git show -s --format=%ct HEAD)
touch -d "@$epoch" handler.lua schema.lua
docker build --platform linux/amd64 --network=none --provenance=false --sbom=false \
  --build-arg "SOURCE_DATE_EPOCH=$epoch" \
  --label "org.opencontainers.image.revision=$commit" \
  --metadata-file "$RUNNER_TEMP/kong-build.json" \
  -t teamclu-app-gateway:local .
# Ensure PR acceptance exercises the same build metadata required for publication.
jq -e '[."containerimage.digest", ."containerimage.config.digest"] | all(test("^sha256:[0-9a-f]{64}$"))' \
  "$RUNNER_TEMP/kong-build.json" >/dev/null
docker pull node:20-slim
test/integration.sh test/dev-draft.yaml teamclu-app-gateway:local
