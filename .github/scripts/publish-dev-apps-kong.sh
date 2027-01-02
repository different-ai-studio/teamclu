#!/usr/bin/env bash
set -euo pipefail

fail() { echo "$*" >&2; exit 1; }
[[ "$GITHUB_REPOSITORY" == different-ai-studio/teamclu && "$GITHUB_REF" == refs/heads/dev &&
   "$GITHUB_REF_PROTECTED" == true && "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]] || fail 'Protected TeamClu dev only'
[[ "$ACR_INSTANCE" =~ ^cri-[a-z0-9]+$ &&
   "$ACR_REGISTRY" =~ ^[a-z0-9-]+-registry\.cn-hangzhou\.cr\.aliyuncs\.com$ &&
   "$ACR_NAMESPACE" =~ ^[a-z0-9][a-z0-9_-]+$ &&
   "$PUBLISHER_ROLE" =~ ^acs:ram::[0-9]+:role/[a-zA-Z0-9_-]*dev[-_][a-zA-Z0-9_-]+$ &&
   "$OIDC_PROVIDER" =~ ^acs:ram::[0-9]+:oidc-provider/[a-zA-Z0-9_-]+$ ]] ||
  fail 'Configure the dedicated Dev role and Hangzhou Enterprise registry'
[[ "$1" != check ]] || exit 0
[[ "$1" == publish && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || fail 'Wrong source revision'

repo=teamclu-apps-kong
image="$ACR_REGISTRY/$ACR_NAMESPACE/$repo"
vpc="${ACR_REGISTRY/-registry./-registry-vpc.}/$ACR_NAMESPACE/$repo"
tag="$image:dev-$GITHUB_SHA"
umask 077
work=$(mktemp -d "$RUNNER_TEMP/dev-kong.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
export DOCKER_CONFIG="$work"
auth="$work/config.json"
acr() { aliyun cr "$@" --region cn-hangzhou --InstanceId "$ACR_INSTANCE"; }
acr GetInstance | jq -e --arg instance "$ACR_INSTANCE" --arg registry "$ACR_REGISTRY" '
  .IsSuccess == true and .InstanceId == $instance and
  (.InstanceName + "-registry.cn-hangzhou.cr.aliyuncs.com") == $registry' >/dev/null ||
  fail 'Enterprise endpoint does not match the selected instance'
acr GetRepository --RepoNamespaceName "$ACR_NAMESPACE" --RepoName "$repo" |
  jq -e --arg instance "$ACR_INSTANCE" --arg ns "$ACR_NAMESPACE" --arg repo "$repo" '
    .IsSuccess == true and .InstanceId == $instance and .RepoNamespaceName == $ns and
    .RepoName == $repo and .RepoStatus == "NORMAL" and .RepoType == "PRIVATE" and
    .TagImmutability == true' >/dev/null || fail 'Require the private immutable Dev repository'

acr GetAuthorizationToken --ExpiresInHours 1 > "$work/token.json"
user=$(jq -er '.TempUsername | select(type=="string" and length>0)' "$work/token.json")
jq -erj '.AuthorizationToken | select(type=="string" and length>0)' "$work/token.json" |
  docker login "$ACR_REGISTRY" -u "$user" --password-stdin

candidate=$(docker image inspect teamclu-app-gateway:local | jq -er --arg sha "$GITHUB_SHA" '
  .[0] | select(.Os=="linux" and .Architecture=="amd64" and
    .Config.Labels["org.opencontainers.image.revision"]==$sha) | .Id')
# Docker stores can identify the local image by either manifest or config.
# Bind both remote digests to the exact build exercised by integration.sh.
metadata="$RUNNER_TEMP/kong-build.json"
built=$(jq -er '."containerimage.digest"' "$metadata")
config=$(jq -er '."containerimage.config.digest"' "$metadata")
[[ "$built" =~ ^sha256:[a-f0-9]{64}$ && "$config" =~ ^sha256:[a-f0-9]{64}$ &&
   ( "$candidate" == "$built" || "$candidate" == "$config" ) ]] ||
  fail 'Local image does not match the tested build'
echo "Tested local=$candidate manifest=$built config=$config"
manifest() { skopeo inspect --authfile "$auth" --raw "docker://$1"; }
if ! manifest "$tag" > "$work/manifest" 2> "$work/error"; then
  grep -Fiq 'manifest unknown' "$work/error" || fail 'Cannot verify the existing tag'
  docker tag "$candidate" "$tag"
  docker push "$tag"
  manifest "$tag" > "$work/manifest"
fi
jq -e --arg id "$config" '.schemaVersion==2 and .config.digest==$id and
  (.layers | type=="array" and length>0)' "$work/manifest" >/dev/null ||
  fail 'Remote image differs from the tested image'
digest="sha256:$(sha256sum "$work/manifest" | cut -d" " -f1)"
[[ "$digest" == "$built" ]] || fail 'Remote manifest differs from the tested build'
manifest "$image@$digest" | cmp - "$work/manifest"
# An empty directory forces a download of the remote layers without Docker cache.
skopeo copy --preserve-digests --src-authfile "$auth" "docker://$image@$digest" "dir:$work/pull"
cmp "$work/manifest" "$work/pull/manifest.json"
mkdir -p "$RUNNER_TEMP/release"
jq -n --arg sha "$GITHUB_SHA" --arg image "$vpc" --arg digest "$digest" \
  --arg run "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT" \
  '{source_commit:$sha,image:$image,digest:$digest,image_ref:($image+"@"+$digest),
    platform:"linux/amd64",build_run:$run}' > "$RUNNER_TEMP/release/image.json"
echo "Verified $vpc@$digest"
jq -c . "$RUNNER_TEMP/release/image.json"
