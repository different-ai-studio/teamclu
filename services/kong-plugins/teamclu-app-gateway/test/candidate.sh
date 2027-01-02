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
  -t teamclu-app-gateway:local .
# Read the exact local OCI manifest. Buildx metadata may omit the config digest.
candidate=$(mktemp -d)
trap 'rm -rf -- "$candidate"' EXIT
docker image save -o "$candidate/image.tar" teamclu-app-gateway:local
manifest=$(tar -xOf "$candidate/image.tar" index.json |
  jq -er '.manifests | select(length == 1) | .[0].digest | select(test("^sha256:[0-9a-f]{64}$"))')
tar -xOf "$candidate/image.tar" "blobs/sha256/${manifest#sha256:}" > "$candidate/manifest.json"
[[ "sha256:$(sha256sum "$candidate/manifest.json" | cut -d" " -f1)" == "$manifest" ]]
config=$(jq -er '.config.digest | select(test("^sha256:[0-9a-f]{64}$"))' "$candidate/manifest.json")
jq -n --arg manifest "$manifest" --arg config "$config" \
  '{"containerimage.digest":$manifest,"containerimage.config.digest":$config}' > "$RUNNER_TEMP/kong-build.json"
echo "Local OCI manifest=$manifest config=$config"
docker pull node:20-slim
test/integration.sh test/dev-draft.yaml teamclu-app-gateway:local
