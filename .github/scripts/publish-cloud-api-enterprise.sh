#!/usr/bin/env bash
set -euo pipefail

expected_digest=${1:?Supply the immutable Cloud API manifest digest}
auth_file=${2:?Supply the temporary Skopeo authentication file}
if [[ ! "$expected_digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf 'Expected a sha256 image manifest digest.\n' >&2
  exit 1
fi

repository=teamclu/teamclu-prod-cloud-api
source="registry.cn-hangzhou.aliyuncs.com/$repository@$expected_digest"
enterprise="teamclu-prod-registry.cn-hangzhou.cr.aliyuncs.com/$repository"
vpc_reference="teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/$repository@$expected_digest"
tag_reference="$enterprise:sha256-${expected_digest#sha256:}"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

file_digest() {
  printf 'sha256:%s\n' "$(sha256sum "$1" | cut -d ' ' -f1)"
}

skopeo inspect --authfile "$auth_file" --raw "docker://$source" > "$work/source-manifest.json"
test "$(file_digest "$work/source-manifest.json")" = "$expected_digest"
config_digest=$(jq -er '
  select(.schemaVersion == 2 and (.layers | type == "array"))
  | .config.digest | select(test("^sha256:[0-9a-f]{64}$"))
' "$work/source-manifest.json")
skopeo inspect --authfile "$auth_file" --raw --config "docker://$source" > "$work/source-config.json"
test "$(file_digest "$work/source-config.json")" = "$config_digest"
jq -e '.os == "linux" and .architecture == "amd64"' "$work/source-config.json" > /dev/null

if skopeo inspect --authfile "$auth_file" --raw "docker://$tag_reference" \
  > "$work/tag-manifest.json" 2> "$work/inspect-error"; then
  if [[ $(file_digest "$work/tag-manifest.json") != "$expected_digest" ]]; then
    printf 'Enterprise tag already points to a different digest: %s\n' "$tag_reference" >&2
    exit 1
  fi
  printf 'Enterprise tag already has the expected digest; verifying again.\n'
elif grep -Fiq 'manifest unknown' "$work/inspect-error"; then
  skopeo copy --authfile "$auth_file" --retry-times 2 --preserve-digests \
    "docker://$source" "docker://$tag_reference"
else
  cat "$work/inspect-error" >&2
  exit 1
fi

skopeo inspect --authfile "$auth_file" --raw "docker://$tag_reference" > "$work/tag-manifest.json"
skopeo inspect --authfile "$auth_file" --raw "docker://$enterprise@$expected_digest" > "$work/target-manifest.json"
skopeo inspect --authfile "$auth_file" --raw --config "docker://$enterprise@$expected_digest" > "$work/target-config.json"
cmp "$work/source-manifest.json" "$work/tag-manifest.json"
cmp "$work/source-manifest.json" "$work/target-manifest.json"
cmp "$work/source-config.json" "$work/target-config.json"
printf 'Verified image (linux/amd64) by tag and digest: %s\n' "$vpc_reference"
printf 'Verified config digest: %s\n' "$config_digest"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    printf 'Verified Enterprise ACR image (linux/amd64)\n\n'
    printf -- '- Image: `%s`\n' "$vpc_reference"
    printf -- '- Manifest digest: `%s`\n' "$expected_digest"
    printf -- '- Config digest: `%s`\n' "$config_digest"
  } >> "$GITHUB_STEP_SUMMARY"
fi
