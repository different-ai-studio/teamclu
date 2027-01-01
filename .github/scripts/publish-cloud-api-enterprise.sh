#!/usr/bin/env bash
set -euo pipefail

expected_digest=${1:?Supply the immutable Cloud API manifest digest}
auth_file=${2:?Supply the temporary Skopeo authentication file}
receipt=${3:?Supply the path for the verified release receipt}
operation=${4:?Supply copy or verify}
expected_source_commit=${5:-}

[[ "$expected_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Expected a sha256 image manifest digest.' >&2; exit 1; }
[[ "$operation" == copy || "$operation" == verify ]]
[[ ! -e "$receipt" ]]
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ && "$GITHUB_RUN_ID" =~ ^[1-9][0-9]*$ && "$GITHUB_RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]]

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

read_manifest() {
  skopeo inspect --authfile "$auth_file" --raw "docker://$1"
}

read_config() {
  skopeo inspect --authfile "$auth_file" --raw --config "docker://$1"
}

validate_image() {
  local manifest=$1 config=$2 digest revision
  test "$(file_digest "$manifest")" = "$expected_digest" || return 1
  digest=$(jq -er '
    select(.schemaVersion == 2 and (.layers | type == "array"))
    | .config.digest | select(test("^sha256:[0-9a-f]{64}$"))
  ' "$manifest") || return 1
  test "$(file_digest "$config")" = "$digest" || return 1
  revision=$(jq -er '
    select(.os == "linux" and .architecture == "amd64")
    | .config.Labels["org.opencontainers.image.revision"] | select(test("^[0-9a-f]{40}$"))
  ' "$config") || return 1
  if [[ -n "$expected_source_commit" && "$revision" != "$expected_source_commit" ]]; then
    printf 'OCI source commit %s does not match the Personal build artifact commit %s.\n' "$revision" "$expected_source_commit" >&2
    return 1
  fi
  printf '%s\t%s\n' "$digest" "$revision"
}

if [[ "$operation" == copy ]]; then
  read_manifest "$source" > "$work/source-manifest.json"
  read_config "$source" > "$work/source-config.json"
  validate_image "$work/source-manifest.json" "$work/source-config.json" > /dev/null

  if read_manifest "$tag_reference" > "$work/tag-manifest.json" 2> "$work/inspect-error"; then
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
fi

read_manifest "$tag_reference" > "$work/tag-manifest.json"
read_manifest "$enterprise@$expected_digest" > "$work/target-manifest.json"
read_config "$enterprise@$expected_digest" > "$work/target-config.json"
cmp "$work/tag-manifest.json" "$work/target-manifest.json"
validation=$(validate_image "$work/target-manifest.json" "$work/target-config.json")
IFS=$'\t' read -r config_digest source_commit <<< "$validation"
if [[ "$operation" == copy ]]; then
  cmp "$work/source-manifest.json" "$work/target-manifest.json"
  cmp "$work/source-config.json" "$work/target-config.json"
fi

jq -n --arg ref "$vpc_reference" --arg digest "$expected_digest" --arg config "$config_digest" \
  --arg source "$source_commit" --arg workflow "$GITHUB_SHA" \
  --arg run "https://github.com/different-ai-studio/teamclu/actions/runs/$GITHUB_RUN_ID" \
  --argjson attempt "$GITHUB_RUN_ATTEMPT" '
  {schema_version: 1, service: "cloud-api", source_commit: $source, image_ref: $ref,
   digest: $digest, config_digest: $config, platform: "linux/amd64",
   verification_run: $run, verification_run_attempt: $attempt, workflow_commit: $workflow}
' > "$work/receipt.json"
mv "$work/receipt.json" "$receipt"

printf 'Verified image (linux/amd64) by tag and digest: %s\n' "$vpc_reference"
printf 'Verified config digest: %s\n' "$config_digest"
if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  {
    printf 'Verified Enterprise ACR image (linux/amd64)\n\n'
    printf -- '- Image: `%s`\n' "$vpc_reference"
    printf -- '- Manifest digest: `%s`\n' "$expected_digest"
    printf -- '- Config digest: `%s`\n' "$config_digest"
    printf -- '- Build source: `%s`\n' "$source_commit"
  } >> "$GITHUB_STEP_SUMMARY"
fi
