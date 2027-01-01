#!/usr/bin/env bash
# Requires the gateway image and node:20-slim already present. No host ports.
set -euo pipefail
config=${1:?pass the Dev draft kong.yaml}
image=${2:-teamclu-app-gateway:local}
docker image inspect "$image" node:20-slim >/dev/null
dir=$(mktemp -d)
net="apps-http-$(openssl rand -hex 8)"
cleanup() {
  docker rm -f "$net-kong" "$net-fixture" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
mkdir "$dir/client" "$dir/server"
cp "$(dirname "$0")/fixture.mjs" "$dir/server/"
grep -q '^      direct: false$' "$config"
sed 's/^      direct: false$/      direct: true/' "$config" > "$dir/client/kong.yaml"
cd "$dir"
auth=app-gateway-auth.teamclu-dev.svc.cluster.local
fc=finance.cn-hangzhou-vpc.fcapp.run
openssl req -new -x509 -nodes -newkey rsa:2048 -days 1 -subj /CN=test-ca -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.crt 2>/dev/null
# Only the native FC upstream uses TLS.
cp ca.crt client/
printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$fc" > ext
openssl req -new -nodes -newkey rsa:2048 -subj /CN=server -keyout server/tls.key -out req.csr 2>/dev/null
openssl x509 -req -in req.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile ext -out server/tls.crt
docker network create --internal "$net" >/dev/null
docker run -d --pull=never --name "$net-fixture" --network "$net" --network-alias "$auth" \
  --network-alias "$fc" --network-alias mismatch.cn-hangzhou-vpc.fcapp.run --network-alias cloud-api.teamclu-dev.svc.cluster.local \
  -v "$dir/server:/fixture:ro" -w /fixture node:20-slim node fixture.mjs >/dev/null
docker run -d --pull=never --name "$net-kong" --network "$net" --network-alias gateway \
  -v "$dir/client:/etc/apps-gateway:ro" -e KONG_DATABASE=off -e KONG_ADMIN_LISTEN=off \
  -e KONG_DECLARATIVE_CONFIG=/etc/apps-gateway/kong.yaml -e KONG_PROXY_ACCESS_LOG=off \
  -e KONG_NGINX_WORKER_PROCESSES=1 \
  -e KONG_NGINX_PROXY_PROXY_SSL_VERIFY=on -e KONG_NGINX_PROXY_PROXY_SSL_VERIFY_DEPTH=4 \
  -e KONG_NGINX_PROXY_PROXY_SSL_TRUSTED_CERTIFICATE=/etc/apps-gateway/ca.crt \
  -e KONG_DNS_RESOLVER=127.0.0.11 "$image" >/dev/null
docker exec "$net-fixture" node fixture.mjs check || {
  docker exec "$net-kong" grep -E "proxy_ssl_(verify|trusted)" /usr/local/kong/nginx-kong.conf || true
  docker logs --tail 25 "$net-kong" 2>&1 | grep -v request-debug || true
  docker logs --tail 25 "$net-fixture"
  exit 1
}
