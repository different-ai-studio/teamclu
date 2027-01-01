#!/usr/bin/env bash
set -euo pipefail

expected_digest=${1:?Supply the immutable manifest digest}
auth_file=${2:?Supply the temporary Skopeo authentication file}
metadata=${3:?Supply the path for the verified image metadata}
operation=${4:?Supply copy, promote or verify}
expected_source_commit=${5:-}

[[ "$expected_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Expected a sha256 image manifest digest.' >&2; exit 1; }
[[ "$operation" == copy || "$operation" == promote || "$operation" == verify ]]
[[ ! -e "$metadata" ]]
[[ "$GITHUB_RUN_ID" =~ ^[1-9][0-9]*$ ]]

service=${6:-cloud-api}
source_tag=${7:-$expected_source_commit}
case "$service" in
  cloud-api|db-migrate|ai-gateway|ops-mcp|amuxd) ;;
  *) printf 'Unsupported Enterprise image service: %s\n' "$service" >&2; exit 1 ;;
esac
[[ "$operation" == promote || "$service" == cloud-api ]] || exit 1

repository="teamclu/teamclu-prod-$service"
enterprise="teamclu-prod-registry.cn-hangzhou.cr.aliyuncs.com/$repository"
vpc_image="teamclu-prod-registry-vpc.cn-hangzhou.cr.aliyuncs.com/$repository"
vpc_reference="$vpc_image@$expected_digest"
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
    printf 'OCI source commit %s does not match the expected build commit %s.\n' "$revision" "$expected_source_commit" >&2
    return 1
  fi
  printf '%s\t%s\n' "$digest" "$revision"
}

if [[ "$operation" == promote ]]; then
  [[ "$expected_source_commit" =~ ^[0-9a-f]{40}$ ]] || exit 1
  if [[ "$service" == db-migrate ]]; then
    [[ "$GITHUB_RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]] || exit 1
    [[ "$source_tag" == "$expected_source_commit-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" ]] || exit 1
  else
    [[ "$source_tag" == "$expected_source_commit" ]] || exit 1
  fi
  source="$enterprise@$expected_digest"
  read_manifest "$enterprise:$source_tag" > "$work/commit-manifest.json"
  test "$(file_digest "$work/commit-manifest.json")" = "$expected_digest"
else
  source="registry.cn-hangzhou.aliyuncs.com/$repository@$expected_digest"
fi

if [[ "$operation" != verify ]]; then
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
if [[ "$operation" != verify ]]; then
  cmp "$work/source-manifest.json" "$work/target-manifest.json"
  cmp "$work/source-config.json" "$work/target-config.json"
fi

jq -n --arg image "$vpc_image" --arg ref "$vpc_reference" --arg digest "$expected_digest" \
  --arg config "$config_digest" --arg source "$source_commit" --arg operation "$operation" --arg service "$service" \
  --arg run "https://github.com/different-ai-studio/teamclu/actions/runs/$GITHUB_RUN_ID" '
  {source_commit: $source, image: $image, digest: $digest, image_ref: $ref,
   platform: "linux/amd64", config_digest: $config, verification_run: $run}
  | if $operation == "promote" then . + {build_run: $run} else . end
  | if $service == "db-migrate" then del(.config_digest, .verification_run) else . end
' > "$work/image.json"
mv "$work/image.json" "$metadata"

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
