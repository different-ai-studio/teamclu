#!/usr/bin/env bash
set -euo pipefail

service=${1:?Supply the Dev service}
tag=${2:?Supply the immutable build tag}
digest=${3:?Supply the built manifest digest}
revision=${4:?Supply the expected OCI source revision}
authfile=${5:?Supply the temporary registry authentication file}
output=${6:?Supply a new image metadata path}

case "$service" in
  cloud-api|db-migrate|ai-gateway|ops-mcp|amuxd) ;;
  *) printf 'Unsupported Dev service: %s\n' "$service" >&2; exit 1 ;;
esac
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ && "$revision" =~ ^[0-9a-f]{40}$ && ! -e "$output" ]] || exit 1
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ && "$GITHUB_RUN_ID" =~ ^[1-9][0-9]*$ ]] || exit 1
[[ "$tag" =~ ^dev-[a-z0-9-]+$ ]] || exit 1

repository="teamclu/teamclu-dev-$service"
enterprise="teamclu-prod-registry.cn-hangzhou.cr.aliyuncs.com/$repository"
vpc="teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/$repository"
canonical="sha256-${digest#sha256:}"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

hash() {
  printf 'sha256:%s\n' "$(sha256sum "$1" | cut -d ' ' -f1)"
}

manifest() {
  skopeo inspect --authfile "$authfile" --raw "docker://$enterprise$1"
}

manifest ":$tag" > "$work/tag.json"
manifest "@$digest" > "$work/manifest.json"
[[ $(hash "$work/manifest.json") == "$digest" ]] || exit 1
cmp "$work/tag.json" "$work/manifest.json"
config_digest=$(jq -er '
  select(.schemaVersion == 2 and (.layers | type == "array")) |
  .config.digest | select(test("^sha256:[a-f0-9]{64}$"))
' "$work/manifest.json")
skopeo inspect --authfile "$authfile" --raw --config "docker://$enterprise@$digest" > "$work/config.json"
[[ $(hash "$work/config.json") == "$config_digest" ]] || exit 1
jq -e --arg revision "$revision" '
  .os == "linux" and .architecture == "amd64" and
  .config.Labels["org.opencontainers.image.revision"] == $revision
' "$work/config.json" >/dev/null

if manifest ":$canonical" > "$work/canonical.json" 2> "$work/inspect-error"; then
  cmp "$work/manifest.json" "$work/canonical.json"
elif grep -Fiq 'manifest unknown' "$work/inspect-error"; then
  skopeo copy --authfile "$authfile" --retry-times 2 --preserve-digests \
    "docker://$enterprise@$digest" "docker://$enterprise:$canonical"
else
  cat "$work/inspect-error" >&2
  exit 1
fi
manifest ":$canonical" > "$work/canonical.json"
cmp "$work/manifest.json" "$work/canonical.json"

jq -n --arg source "$GITHUB_SHA" --arg image "$vpc" --arg digest "$digest" \
  --arg run "https://github.com/different-ai-studio/teamclu/actions/runs/$GITHUB_RUN_ID" '
  {source_commit:$source,image:$image,digest:$digest,image_ref:($image+"@"+$digest),
   platform:"linux/amd64",build_run:$run}
' > "$work/image.json"
mv "$work/image.json" "$output"
printf 'Verified Dev image %s@%s and configuration %s\n' "$vpc" "$digest" "$config_digest"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf 'Verified Dev image: %s@%s (linux/amd64)\n' "$vpc" "$digest" >> "$GITHUB_STEP_SUMMARY"
fi
