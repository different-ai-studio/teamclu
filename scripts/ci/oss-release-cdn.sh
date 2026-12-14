#!/usr/bin/env bash
set -euo pipefail

cli_dir="$RUNNER_TEMP/oss-release-cdn"
aliyun="$cli_dir/aliyun"
operation=$1
shift

case "$operation" in
  setup)
    mkdir -p "$cli_dir"
    curl -fsSL --retry 2 --max-time 60 https://aliyuncli.alicdn.com/aliyun-cli-linux-latest-amd64.tgz \
      -o "$cli_dir/aliyun.tgz"
    tar xzf "$cli_dir/aliyun.tgz" -C "$cli_dir" aliyun
    "$aliyun" configure set --profile cdn --mode AK \
      --access-key-id "$OSS_ACCESS_KEY_ID" \
      --access-key-secret "$OSS_ACCESS_KEY_SECRET" \
      --region "$CDN_REFRESH_REGION"
    if [ "$BRAND" = teamclu ]; then
      # Check the status query permission before any public manifest mutations.
      "$aliyun" cdn DescribeRefreshTasks --profile cdn --PageSize 1 \
        --ObjectPath "${CDN_BASE%/}/$OSS_PREFIX/latest.json" >/dev/null
    fi
    ;;
  refresh)
    paths=$1
    wait_url=${2:-}
    object_type=${3:-File}
    response=$("$aliyun" cdn RefreshObjectCaches --profile cdn --ObjectType "$object_type" --ObjectPath "$paths")
    echo "$response"
    if [ -n "$wait_url" ]; then
      id=$(jq -er '.RefreshTaskId' <<<"$response")
      for _ in $(seq 1 24); do
        result=$("$aliyun" cdn DescribeRefreshTasks --profile cdn --TaskId "$id" --ObjectPath "$wait_url")
        state=$(jq -r '.Tasks.CDNTask[0].Status // ""' <<<"$result")
        case "$state" in
          Complete) echo "Public Beta CDN refresh $id complete"; exit 0 ;;
          Failed|Timeout|Canceled) echo "::error::Public Beta CDN refresh $id: $state"; exit 1 ;;
        esac
        sleep 5
      done
      echo "::error::Timed out waiting for public Beta CDN refresh $id"
      exit 1
    fi
    ;;
  *)
    echo "Expected setup or refresh" >&2
    exit 2
    ;;
esac
