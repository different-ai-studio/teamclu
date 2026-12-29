#!/usr/bin/env bash
# Invoked by scoped-kong-local.sh inside the disposable Linux VM.
set -euo pipefail
root=$1
[[ $root =~ ^/tmp/scoped-kong\.[a-zA-Z0-9]{8}$ ]]
cd "$root"
kong=${root##*/}
db=$kong-db
docker_local() {
  sudo -n /var/tmp/stage1-docker/docker/docker --host unix:///var/tmp/teamclu-stage1-db-rehearsal/docker.sock "$@"
}
case "$2" in
  clean)
    names=$(docker_local ps -a --format '{{.Names}}')
    for name in "$kong" "$db" "$kong-bootstrap"; do
      if grep -Fqx "$name" <<<"$names"; then docker_local rm -fv "$name" >/dev/null; fi
    done
    names=$(docker_local ps -a --format '{{.Names}}')
    for name in "$kong" "$db" "$kong-bootstrap"; do
      if grep -Fqx "$name" <<<"$names"; then exit 1; fi
    done
    rm -rf -- "$root"
    exit ;;
  pid)
    docker_local inspect --format 'PID {{.State.Pid}} {{.State.StartedAt}}' "$kong"
    exit ;;
  key)
    umask 077
    cat >keys/.next
    test -s keys/.next
    chmod 644 keys/.next
    mv keys/.next "keys/$3"
    exit ;;
  remove)
    [[ $3 =~ ^v2-[a-f0-9-]{36}$ ]]
    rm -f -- "keys/$3"
    [[ ! -e keys/$3 ]]
    exit ;;
  start|upgrade) ;;
  *) exit 2 ;;
esac
image=sha256:6c666c110a49f98c425d3c3e4e0c7ba5e94dbf33a32822653558c332bb060b1b
if [[ $2 == start ]]; then
  chmod -R a+rX keys v1 lua ca.pem
  umask 077
  openssl rand -hex 24 >password
  # Start only vanilla postgres from the cached image, without Supabase services.
  docker_local run -d --pull=never --network host --name "$db" --user postgres \
    -e FIXTURE_PASSWORD="$(cat password)" --entrypoint bash \
    sha256:596ad2940aadd60cf5af2a0c574f1234d149e05dc57091a467970f9755cf2012 \
    -ec 'initdb -D /tmp/pg -U postgres --auth-host=scram-sha-256 --pwfile=<(echo "$FIXTURE_PASSWORD") && exec postgres -D /tmp/pg -h 127.0.0.1 -p 19542' >/dev/null
  for i in {1..60}; do
    if docker_local exec "$db" pg_isready -h 127.0.0.1 -p 19542 >/dev/null 2>&1; then break; fi
    if [[ $(docker_local inspect --format '{{.State.Running}}' "$db") != true ]]; then docker_local logs "$db" >&2; exit 1; fi
    sleep .5
  done
else
  docker_local rm -f "$kong" >/dev/null
fi

options=(--pull=never --network host
  -e KONG_DATABASE=postgres -e KONG_PG_HOST=127.0.0.1 -e KONG_PG_PORT=19542
  -e KONG_PG_USER=postgres -e KONG_PG_DATABASE=postgres -e KONG_PG_PASSWORD="$(cat password)"
  -e KONG_ROUTER_FLAVOR=expressions -e KONG_NGINX_WORKER_PROCESSES=1
  -e KONG_PLUGINS=acl,basic-auth,kong-upstream-jwt,request-transformer,teamclu-fc-origin
  -e KONG_ADMIN_LISTEN=127.0.0.1:8001 -e KONG_PROXY_LISTEN=127.0.0.1:19540
  -e KONG_STATUS_LISTEN=off -e KONG_ADMIN_GUI_LISTEN=off -e KONG_ANONYMOUS_REPORTS=off
  -e KONG_PROXY_ACCESS_LOG=off -e KONG_ADMIN_ACCESS_LOG=off
  -e KONG_NGINX_ADMIN_INCLUDE=/opt/teamclu/kong/admin.conf
  -e 'KONG_LUA_PACKAGE_PATH=/opt/teamclu/kong/?.lua;;'
  -e 'KONG_NGINX_HTTP_LUA_SHARED_DICT=teamclu_origin_tokens 1m'
  -e KONG_LUA_SSL_TRUSTED_CERTIFICATE=/fixture/ca.pem
  -e KONG_NGINX_PROXY_PROXY_SSL_TRUSTED_CERTIFICATE=/fixture/ca.pem
  -e KONG_NGINX_PROXY_PROXY_SSL_VERIFY=on
  -v "$root/ca.pem:/fixture/ca.pem:ro" -v "$root/lua:/opt/teamclu/kong:ro"
  -v "$root/keys:/run/secrets/app-jwt:ro")
case "$3" in
  local) for host in legacy prod test; do options+=(--add-host "$host.local-vpc.fcapp.run:127.0.0.1"); done ;;
  cn-hangzhou)
    options+=(-e KONG_DNS_RESOLVER=127.0.0.1:1 -e KONG_DNS_HOSTSFILE=/etc/hosts)
    for host in prod test; do options+=(--add-host "$host.cn-hangzhou-vpc.fcapp.run:127.0.0.1"); done ;;
  *) exit 2 ;;
esac
if [[ $2 == start ]]; then
  image=sha256:2f2b8fc8707d9dcb774ef1b70dedc149909573b49d1dd8016e6c24f6bc5b151d
  options+=(-v "$root/v1:/usr/local/share/lua/5.1/kong/plugins/kong-upstream-jwt:ro")
  docker_local run --rm --name "$kong-bootstrap" "${options[@]}" "$image" kong migrations bootstrap >/dev/null
fi
docker_local run -d --name "$kong" "${options[@]}" "$image" >/dev/null
for i in {1..60}; do
  [[ $(docker_local inspect --format '{{.State.Running}}' "$kong") == true ]] || break
  if curl --noproxy '*' -fs --max-time 2 http://127.0.0.1:8001/status >/dev/null; then exit; fi
  sleep .5
done
docker_local logs --tail 20 "$kong" >&2
exit 1
