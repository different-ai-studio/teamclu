#!/usr/bin/env bash
# No network or credentials. Exercise the exact publication script with fake clients.
set -euo pipefail
export RUNNER_TEMP
RUNNER_TEMP=$(mktemp -d)
trap 'rm -rf -- "$RUNNER_TEMP"' EXIT
export GITHUB_REPOSITORY=different-ai-studio/teamclu GITHUB_REF=refs/heads/dev GITHUB_REF_PROTECTED=true
export GITHUB_SHA GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=1
GITHUB_SHA=$(git rev-parse HEAD)
export ACR_INSTANCE=cri-test ACR_REGISTRY=sample-registry.cn-hangzhou.cr.aliyuncs.com ACR_NAMESPACE=teamclu
export PUBLISHER_ROLE=acs:ram::123:role/teamclu-dev-kong OIDC_PROVIDER=acs:ram::123:oidc-provider/github
export ID=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
# Model a containerd store whose image ID is the manifest, not the config.
config=$ID
jq -n --arg id "$config" '{schemaVersion:2,config:{digest:$id},layers:[{}]}' > "$RUNNER_TEMP/expected"
export manifest_id="sha256:$(sha256sum "$RUNNER_TEMP/expected" | cut -d" " -f1)"
jq -n --arg manifest "$manifest_id" --arg config "$config" \
  '{"containerimage.digest":$manifest,"containerimage.config.digest":$config}' > "$RUNNER_TEMP/kong-build.json"
export PATH="$RUNNER_TEMP:$PATH"
cat > "$RUNNER_TEMP/aliyun" <<'EOF'
#!/usr/bin/env bash
case "$2" in
  GetInstance) echo '{"InstanceName":"sample","InstanceId":"cri-test","IsSuccess":true}' ;;
  GetRepository) echo '{"IsSuccess":true,"InstanceId":"cri-test","RepoNamespaceName":"teamclu","RepoName":"teamclu-apps-kong","RepoStatus":"NORMAL","RepoType":"PRIVATE","TagImmutability":true}' |
    jq --arg mode "$MODE" 'if $mode=="public" then .RepoType="PUBLIC" elif $mode=="mutable" then .TagImmutability=false else . end' ;;
  GetAuthorizationToken) echo '{"TempUsername":"test","AuthorizationToken":"fake"}' ;;
  *) exit 1 ;;
esac
EOF
cat > "$RUNNER_TEMP/docker" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  login) cat >/dev/null ;;
  image)
    if [[ $MODE == containerd ]]; then ID=$manifest_id; fi
    if [[ $MODE == unrelated ]]; then ID=sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; fi
    jq -n --arg id "$ID" --arg sha "$GITHUB_SHA" '[{Os:"linux",Architecture:"amd64",Id:$id,Config:{Labels:{"org.opencontainers.image.revision":$sha}}}]' ;;
  tag) test "$2" = "$ID" ;;
  push) test "$MODE" = fresh && touch "$RUNNER_TEMP/pushed" ;;
  *) exit 1 ;;
esac
EOF
cat > "$RUNNER_TEMP/skopeo" <<'EOF'
#!/usr/bin/env bash
set -eu
if [[ $1 == copy ]]; then
  dest=${!#}
  mkdir "${dest#dir:}"
  cp "$RUNNER_TEMP/remote" "${dest#dir:}/manifest.json"
  exit
fi
if [[ $MODE == fresh && ! -f $RUNNER_TEMP/pushed ]]; then echo 'manifest unknown' >&2; exit 1; fi
if [[ $MODE == denied ]]; then echo 'permission denied' >&2; exit 1; fi
if [[ $MODE == mismatch ]]; then ID=wrong; fi
if [[ $MODE == layer_drift ]]; then
  jq '.layers[0].size=12' "$RUNNER_TEMP/expected" | tee "$RUNNER_TEMP/remote"
  exit
fi
if [[ $MODE == drift && ${!#} == *@sha256:* ]]; then ID=drift; fi
jq -n --arg id "$ID" '{schemaVersion:2,config:{digest:$id},layers:[{}]}' | tee "$RUNNER_TEMP/remote"
EOF
chmod +x "$RUNNER_TEMP"/{aliyun,docker,skopeo}
run() { bash .github/scripts/publish-dev-apps-kong.sh "$@"; }
reject() {
  if run "$1" >/dev/null 2>&1; then echo "Unexpected success: ${MODE:-guard}" >&2; exit 1; fi
  [[ ! -e "$RUNNER_TEMP/pushed" && ! -e "$RUNNER_TEMP/release/image.json" ]]
}
GITHUB_REF=refs/heads/main reject check
GITHUB_REF_PROTECTED=false reject check
ACR_REGISTRY=registry.cn-hangzhou.aliyuncs.com reject check
PUBLISHER_ROLE=acs:ram::123:role/teamclu-prod-kong reject check
export MODE
MODE=existing
ACR_REGISTRY=other-registry.cn-hangzhou.cr.aliyuncs.com reject publish
ACR_NAMESPACE=other reject publish
for MODE in public mutable denied unrelated mismatch drift layer_drift; do reject publish; done
MODE=containerd run publish
MODE=existing run publish
[[ ! -e "$RUNNER_TEMP/pushed" ]]
MODE=fresh run publish
[[ -e "$RUNNER_TEMP/pushed" ]]
jq -e --arg sha "$GITHUB_SHA" '.source_commit==$sha and .platform=="linux/amd64" and
 .image=="sample-registry-vpc.cn-hangzhou.cr.aliyuncs.com/teamclu/teamclu-apps-kong" and
 .image_ref==(.image+"@"+.digest)' "$RUNNER_TEMP/release/image.json" >/dev/null
echo 'Dev publication checks passed'
