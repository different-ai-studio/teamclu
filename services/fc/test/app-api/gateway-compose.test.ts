import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, cpSync, writeFileSync, mkdirSync, readFileSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { appJwtSigningKey } from '../../src/lib/app-api/runtime-types.js';
const source = fileURLToPath(new URL('../../../../deploy/belayo/app-gateways/', import.meta.url));
const fixtures: string[] = [];
after(() => { for (const dir of fixtures) rmSync(dir, {recursive: true, force: true}); });
const uuid = '11111111-1111-4111-8111-111111111111';
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'banana-package-')));
  fixtures.push(dir);
  cpSync(source, join(dir, 'package'), { recursive: true });
  mkdirSync(join(dir, 'keys'), { mode: 0o700 });
  writeFileSync(join(dir, 'password'), 'test-password-do-not-print', { mode: 0o600 });
  writeFileSync(join(dir, 'admin-password'), 'test-admin-password-never-print', { mode: 0o600 });
  writeFileSync(join(dir, 'external.yaml'), '_format_version: "3.0"\nservices: []\n', { mode: 0o600 });
  const config = { project: 'banana-gateways-test', environmentId: uuid, hostIdentity: 'maintainer-confirmed-test', privateIp: '10.23.45.67', internalPort: 80, externalPort: 18080, kongTrustedCaFile: '/etc/ssl/certs/test-reviewed-ca-bundle.crt', kongImage: `example.test/kong@sha256:${'a'.repeat(64)}`, postgresImage: `example.test/postgres@sha256:${'b'.repeat(64)}`, postgresPasswordFile: join(dir, 'password'), postgresAdminPasswordFile: join(dir,'admin-password'), externalConfigFile: join(dir, 'external.yaml'), keyDirectory: join(dir, 'keys') };
  const configFile = join(dir, 'config.json');
  const save = () => writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 }); save();
  const bin = join(dir, 'bin'); mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\nprintf "%s\\n" "$*" >> "${dir}/calls"\ncase "$*" in *psql*) printf "%s\\n" "0";; esac\n`, { mode: 0o700 });
  const run = (...args: string[]) => spawnSync(process.execPath, [join(dir, 'package/launch.mjs'), ...args, configFile], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME, COMPOSE_PROJECT_NAME: 'injected', DOCKER_HOST:'tcp://untrusted.invalid:2375', DOCKER_CONTEXT:'injected-remote', KONG_PG_PASSWORD: 'injected-secret' } });
  return { dir, config, configFile, save, run, calls: () => { try { return readFileSync(join(dir, 'calls'), 'utf8'); } catch { return ''; } } };
}
test('portable validation and prepare are idempotent and do not invoke Docker', () => {
  const f = fixture(); for (const action of ['validate', 'validate']) assert.equal(f.run(action).status, 0);
  assert.equal(f.calls(), '');
  writeFileSync(f.config.postgresAdminPasswordFile,readFileSync(f.config.postgresPasswordFile));
  assert.notEqual(f.run('validate').status,0);
});
test('invalid project/private IP/digest/secret paths fail redacted before Docker', () => {
  for (const [key, value] of [['project','default'],['privateIp','0.0.0.0'],['privateIp','8.8.8.8'],['privateIp','127.0.0.1'],['kongImage','kong:latest'],['kongTrustedCaFile','relative-ca'],['kongTrustedCaFile','/etc/../private-ca'],['postgresPasswordFile','relative-secret'],['environmentId','invalid'],['extra','test-password-do-not-print']]) {
    const f = fixture(); f.config[key] = value; f.save(); const out = f.run('preflight'); assert.notEqual(out.status,0); assert.doesNotMatch(out.stdout + out.stderr,/test-password-do-not-print|injected-secret/); assert.equal(f.calls(),'');
  }
  const f = fixture(); chmodSync(f.config.postgresPasswordFile,0o644); assert.notEqual(f.run('validate').status,0);
});
test('bootstrap requires explicit confirmation and empty dedicated database; install never bootstraps', () => {
  const f = fixture(); assert.notEqual(f.run('bootstrap').status,0); assert.equal(f.calls(),'');
  assert.equal(f.run('bootstrap', '--confirm-empty-dedicated-db').status,0); assert.match(f.calls(),/run --rm bootstrap/);
  const g = fixture();
  writeFileSync(join(g.dir,'bin/docker'), `#!/bin/sh\nprintf "%s\\n" "$*" >> "${g.dir}/calls"\ncase "$*" in *psql*) echo 1;; esac\n`, {mode:0o700});
  assert.notEqual(g.run('bootstrap', '--confirm-empty-dedicated-db').status,0); assert.doesNotMatch(g.calls(),/run --rm bootstrap/);
  const h=fixture(); assert.equal(h.run('install').status,0); assert.doesNotMatch(h.calls(),/run --rm bootstrap|down|force-recreate/); assert.match(h.calls(),/--project-name banana-gateways-test/);
});
test('compose keeps private HTTP80, loopback Admin, dedicated persisted DB, exact plugins and whole key directory', () => {
  const compose = readFileSync(join(source,'compose.yaml'),'utf8');
  assert.match(compose,/KONG_NGINX_PROXY_PROXY_SSL_VERIFY: "on"/); assert.match(compose,/KONG_NGINX_PROXY_PROXY_SSL_TRUSTED_CERTIFICATE/);
  assert.match(compose,/127\.0\.0\.1:8001/); assert.match(compose,/\$\{PRIVATE_IP\}:\$\{INTERNAL_PORT\}:8000/); assert.match(compose,/127\.0\.0\.1:\$\{EXTERNAL_PORT\}:8000/);
  assert.match(compose,/acl,basic-auth,kong-upstream-jwt,request-transformer/); assert.match(compose,/kong-database:\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose,/docker\.sock|0\.0\.0\.0:8001|bundled,kong-upstream-jwt|publisher:/);
  const external=compose.split('  external:')[1].split('\nsecrets:')[0]; assert.doesNotMatch(external,/KEY_DIRECTORY|app-jwt|postgres-password/); assert.match(external,/KONG_ADMIN_LISTEN: "off"/);
  assert.equal(appJwtSigningKey(uuid).privateKeyPath, `/run/secrets/app-jwt/${uuid}-v1`);
});
test('new v1 key uses standard public export, atomic no-overwrite and never calls Docker', () => {
  const f=fixture();
  const first=f.run('add-key',uuid); assert.equal(first.status,0); assert.match(first.stdout,/BEGIN PUBLIC KEY/); assert.doesNotMatch(first.stdout,/PRIVATE KEY/);
  const keyPath=join(f.config.keyDirectory,`${uuid}-v1`), original=readFileSync(keyPath,'utf8');
  assert.match(original,/PRIVATE KEY/);
  assert.notEqual(f.run('add-key',uuid).status,0); assert.equal(readFileSync(keyPath,'utf8'),original);
  assert.notEqual(f.run('add-key','../../escape').status,0); assert.equal(f.calls(),'');
});
test('Docker failures redact child output and pin local host regardless of inherited context', () => {
  const f=fixture();
  writeFileSync(join(f.dir,'bin/docker'), `#!/bin/sh\nprintf "%s\\n" "$*" >> "${f.dir}/calls"\necho test-password-do-not-print\necho test-admin-password-never-print >&2\nexit 1\n`, {mode:0o700});
  const result=f.run('preflight'); assert.notEqual(result.status,0); assert.doesNotMatch(result.stdout+result.stderr,/test-password|test-admin-password/);
  assert.match(f.calls(),/^--host unix:\/\/\/var\/run\/docker.sock compose --project-name banana-gateways-test/);
  assert.doesNotMatch(f.calls(),/injected/);
});
test('actual Compose shell prefixes preserve password bytes without output', () => {
  const f=fixture(), password=`spaces 'single' "double" $dollar; back\\slash`;
  writeFileSync(f.config.postgresPasswordFile,password);
  const yaml=readFileSync(join(source,'compose.yaml'),'utf8');
  const commands=[...yaml.matchAll(/command: \['(.*)'\]/g)].map(m=>m[1]);
  assert.equal(commands.length,2);
  for (const command of commands) {
    const prefix=command.split('; exec ')[0].replaceAll('$$','$').replace('/run/secrets/postgres-password',f.config.postgresPasswordFile);
    const result=spawnSync('/bin/sh',['-ec',`${prefix}; test "$KONG_PG_PASSWORD" = "$EXPECTED_PASSWORD"`],{env:{PATH:process.env.PATH,EXPECTED_PASSWORD:password},encoding:'utf8'});
    assert.equal(result.status,0); assert.equal(result.stdout,''); assert.equal(result.stderr,'');
  }
});
test('ancestor guard rejects foreign owners even with safe or sticky mode', async () => {
  const { isTrustedAncestor } = await import(new URL('../../../../deploy/belayo/app-gateways/protected-path.mjs', import.meta.url).href);
  const stat = (uid, mode, directory = true) => ({ uid, mode, isDirectory: () => directory });
  const invokingUid = 1234;
  assert.equal(isTrustedAncestor('/protected',stat(9876,0o755),invokingUid),false);
  for (const owner of [0, invokingUid]) {
    assert.equal(isTrustedAncestor('/protected',stat(owner,0o755),invokingUid),true);
    assert.equal(isTrustedAncestor('/',stat(owner,0o755),invokingUid),true);
    assert.equal(isTrustedAncestor('/protected',stat(owner,0o775),invokingUid),false);
    assert.equal(isTrustedAncestor('/protected',stat(owner,0o755,false),invokingUid),false);
  }
  assert.equal(isTrustedAncestor('/protected',stat(9876,0o755),invokingUid),false);
  assert.equal(isTrustedAncestor('/tmp',stat(9876,0o1777),invokingUid),false);
  assert.equal(isTrustedAncestor('/tmp',stat(invokingUid,0o1777),invokingUid),false);
  assert.equal(isTrustedAncestor('/protected',stat(0,0o1777),invokingUid),false);
  assert.equal(isTrustedAncestor('/tmp',stat(0,0o1777),invokingUid),true);
  assert.equal(isTrustedAncestor('/private/tmp',stat(0,0o1777),invokingUid),true);
  assert.equal(isTrustedAncestor('/var/tmp',stat(0,0o1777),invokingUid),true);
  assert.equal(isTrustedAncestor('/tmp',stat(0,0o777),invokingUid),false);
  assert.equal(isTrustedAncestor('/tmp',stat(0,0o1775),invokingUid),false);
});
test('copied launcher refuses unsafe ancestor before Docker and accepts restored protection', () => {
  const f=fixture();
  chmodSync(f.dir,0o775);
  assert.notEqual(f.run('preflight').status,0); assert.equal(f.calls(),'');
  chmodSync(f.dir,0o700);
  assert.equal(f.run('validate').status,0);
});
