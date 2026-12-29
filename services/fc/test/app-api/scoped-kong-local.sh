#!/usr/bin/env bash
# Offline Lima fixture. The caller owns ca.pem and keys/ and closes stdin to stop.
set -euo pipefail
fixture=$1
case ${2:-scoped} in
  scoped) environment=00000000-0000-4000-8000-000000000701; target=00000000-0000-4000-8000-000000000702; region=local ;;
  b1) environment=00000000-0000-0010-0000-000000000101; target=00000000-0000-0010-0000-000000000012; region=cn-hangzhou ;;
  *) exit 2 ;;
esac
images=${APP_API_IMAGES_REPO:-/tmp/teamclu-kong-v2.bma8mX}
gateway=${APP_API_GATEWAY_REPO:-$HOME/git/teamclu-k8s}
config=${APP_API_LIMA_CONFIG:-/tmp/teamclu-stage1-lima/stage1/ssh.config}
# OpenSSH can acknowledge an existing identical forward. Serialize users of
# these fixed ports so one fixture cannot cancel another fixture's tunnels.
lock=/tmp/teamclu-scoped-kong-19541.lock
mkdir -m 700 "$lock"
work=$(mktemp -d /tmp/scoped-kong.XXXXXXXX) || { rmdir "$lock"; exit 1; }
connection=(ssh -F "$config" -o BatchMode=yes)
forwarded=()
installed=false
guest() { "${connection[@]}" lima-stage1 "$@"; }
cleanup() {
  local result=$?
  if $installed; then
    guest "bash $work/guest.sh $work clean" </dev/null || result=1
  fi
  local index
  for ((index=0; index<${#forwarded[@]}; index++)); do
    "${connection[@]}" -O cancel "${forwarded[index]}" lima-stage1 || result=1
  done
  rm -rf -- "$work"
  rmdir "$lock"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

mkdir -p "$work/lua/teamclu" "$work/lua/kong/plugins/teamclu-fc-origin" "$work/v1" "$work/keys"
cp "$(dirname "$0")/scoped-kong-guest.sh" "$work/guest.sh"
cp "$fixture/ca.pem" "$work/"
for key in "$fixture"/keys/*; do
  [[ -f $key ]] || continue
  [[ ! -L $key && ${key##*/} =~ ^[a-zA-Z0-9_-]+$ ]]
  cp "$key" "$work/keys/"
done
git -C "$images" archive 027c1b4c04d03a8f8e10c34a897bf088eaa14f9b:hardened/apps-internal-kong/plugin/src |
  tar xf - -C "$work/v1"
origin() {
  git -C "$gateway" show "4296d24a57d79e5be25c6ba898c36dcb6084c2cc:gateway/apps-internal-kong/dev/$1"
}
for file in admin.conf origin-token.lua signing-proof.lua; do origin "$file" >"$work/lua/$file"; done
for file in handler schema; do origin "origin-$file.lua" >"$work/lua/kong/plugins/teamclu-fc-origin/$file.lua"; done
origin scope.lua | sed -E '
  s/^    environmentId = ".*",$/    environmentId = "'"$environment"'",/
  s/^    targetAppId = ".*",$/    targetAppId = "'"$target"'",/
  s/^    originHost = ".*",$/    originHost = "legacy.local-vpc.fcapp.run",/
  s/cn-hangzhou-vpc/'"$region"'-vpc/g' >"$work/lua/teamclu/scope.lua"

guest 'python3 -' <<'PY'
import socket
for port in (443, 8001, 19540, 19542):
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
PY
for option in -L127.0.0.1:19541:127.0.0.1:8001 -L127.0.0.1:19540:127.0.0.1:19540 -R127.0.0.1:443:127.0.0.1:19543; do
  "${connection[@]}" -O forward "$option" lima-stage1
  forwarded+=("$option")
done
COPYFILE_DISABLE=1 tar --no-xattrs -cf - -C "$work" guest.sh lua v1 keys ca.pem |
  guest "mkdir -m 700 $work && (tar xf - -C $work || { rm -rf -- $work; exit 1; })"
installed=true
run_guest() { guest "bash $work/guest.sh $work $*"; }
run_guest start "$region" </dev/null
echo READY1
while IFS= read -r command; do
  case "$command" in
    upgrade) run_guest upgrade "$region" </dev/null; echo READY2 ;;
    pid) run_guest pid </dev/null ;;
    key\ *)
      file=${command#key }
      [[ $file =~ ^[a-zA-Z0-9_-]+$ && ! -L $fixture/keys/$file ]]
      run_guest key "$file" <"$fixture/keys/$file"
      echo KEY ;;
    remove\ *)
      file=${command#remove }
      [[ $file =~ ^v2-[a-f0-9-]{36}$ ]]
      run_guest remove "$file" </dev/null
      echo REMOVED ;;
    *) exit 2 ;;
  esac
done
