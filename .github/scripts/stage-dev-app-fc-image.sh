#!/usr/bin/env bash
set -euo pipefail

# The dev Platform migration ledger is pinned to this Cloud API baseline.
base=152130c8f868a0cafac7ff40423f78a13f3eaffd
patch_commit=$1
stage=$2
attachment_patch_commit=${3:-}

[[ "$patch_commit" =~ ^[0-9a-f]{40}$ ]]
if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
  git fetch --no-tags --unshallow origin main
fi
git merge-base --is-ancestor "$patch_commit" HEAD
if [[ -n "$attachment_patch_commit" ]]; then
  [[ "$attachment_patch_commit" =~ ^[0-9a-f]{40}$ ]]
  git merge-base --is-ancestor "$attachment_patch_commit" HEAD
fi

# Apply only the reviewed FC publishing delta. This preserves the dev runtime
# dependencies, database contract and Dockerfile even when main has moved on.
files=(
  services/fc/src/lib/app-platform/aliyun/fc.ts
  services/fc/src/lib/app-platform/aliyun/index.ts
  services/fc/src/lib/app-platform/provider.ts
)
mkdir -p "$stage"
source_dir=$(mktemp -d "$(dirname "$stage")/base-cloud-api.XXXXXX")
trap 'rm -rf "$source_dir"' EXIT
git archive "$base" services/fc | tar -xf - -C "$source_dir"
git diff --binary "$patch_commit^" "$patch_commit" -- "${files[@]}" > "$source_dir/app-fc.patch"
test -s "$source_dir/app-fc.patch"
git -C "$source_dir" apply --check app-fc.patch
git -C "$source_dir" apply app-fc.patch
if [[ -n "$attachment_patch_commit" ]]; then
  attachment_files=(
    services/fc/src/lib/routes/attachments.ts
    services/fc/src/lib/supabase-repo.ts
  )
  git diff --binary "$attachment_patch_commit^" "$attachment_patch_commit" -- "${attachment_files[@]}" > "$source_dir/attachments.patch"
  test -s "$source_dir/attachments.patch"
  git -C "$source_dir" apply --check attachments.patch
  git -C "$source_dir" apply attachments.patch
fi
cp -a "$source_dir/services/fc/." "$stage/"
jq -n --arg base "$base" --arg fc "$patch_commit" --arg attachment "$attachment_patch_commit" \
  '{base_source_commit: $base, app_fc_patch_commit: $fc} + (if $attachment == "" then {} else {attachment_patch_commit: $attachment} end)' > "$(dirname "$stage")/dev-app-fc-release.json"
