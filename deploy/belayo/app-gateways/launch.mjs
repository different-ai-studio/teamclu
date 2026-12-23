#!/usr/bin/env node
// Portable Node 20+ installer. Does not import monorepo modules or start a publisher.
import { lstatSync, readFileSync, realpathSync, openSync, closeSync, unlinkSync, writeFileSync, fsyncSync, linkSync } from 'node:fs';
import { isAbsolute, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
const base = dirname(fileURLToPath(import.meta.url));
const fail = () => { throw Error('Package operation refused; check protected inputs, Docker prerequisites and dedicated database state.'); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function protectedPath(path, directory = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/.test(path) || realpathSync(path) !== path) fail();
  const st = lstatSync(path);
  if (directory ? !st.isDirectory() : !st.isFile()) fail();
  if ((st.mode & (directory ? 0o027 : 0o037)) !== 0 || ![0, process.getuid?.()].includes(st.uid)) fail();
  // Every ancestor must resist replacement by other users. Sticky /tmp is allowed.
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    const p = lstatSync(parent);
    if ((p.mode & 0o022) && !(p.mode & 0o1000)) fail();
  }
  return path;
}
function config(path) {
  protectedPath(path);
  const c = JSON.parse(readFileSync(path, 'utf8'));
  const keys = ['project','environmentId','hostIdentity','privateIp','internalPort','externalPort','kongImage','postgresImage','kongTrustedCaFile','postgresPasswordFile','postgresAdminPasswordFile','externalConfigFile','keyDirectory'];
  if (!c || Object.keys(c).length !== keys.length || keys.some(k => !Object.hasOwn(c,k))) fail();
  if (!/^banana-gateways-[a-z0-9][a-z0-9-]{0,40}$/.test(c.project) || !uuid.test(c.environmentId) || !/^[A-Za-z0-9._-]{1,100}$/.test(c.hostIdentity)) fail();
  const parts = typeof c.privateIp === 'string' ? c.privateIp.split('.').map(Number) : [];
  if (parts.length !== 4 || parts.some((x,i) => !Number.isInteger(x) || x < 0 || x > 255 || String(x) !== c.privateIp.split('.')[i]) || !(parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168))) fail();
  for (const p of [c.internalPort,c.externalPort]) if (!Number.isInteger(p) || p < 1 || p > 65535) fail();
  if (typeof c.kongTrustedCaFile !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(c.kongTrustedCaFile) || c.kongTrustedCaFile.includes('..')) fail();
  for (const image of [c.kongImage,c.postgresImage]) if (typeof image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(image)) fail();
  protectedPath(c.postgresPasswordFile); protectedPath(c.postgresAdminPasswordFile); protectedPath(c.externalConfigFile); protectedPath(c.keyDirectory,true);
  for (const file of [c.postgresPasswordFile,c.postgresAdminPasswordFile]) {
    const password=readFileSync(file,'utf8');
    if (password.length < 16 || password.length > 1024 || /[\r\n\0]/.test(password)) fail();
  }
  if (c.postgresPasswordFile === c.postgresAdminPasswordFile || readFileSync(c.postgresPasswordFile).equals(readFileSync(c.postgresAdminPasswordFile))) fail();
  return c;
}
try {
  if (Number(process.versions.node.split('.')[0]) < 20) fail();
  const args = process.argv.slice(2), action = args.shift(), configPath = args.pop();
  const actions = ['validate','preflight','bootstrap','install','stop','identity','add-key'];
  if (!actions.includes(action) || (action === 'add-key' ? args.length !== 1 || !uuid.test(args[0]) : action === 'bootstrap' ? args.length !== 1 || args[0] !== '--confirm-empty-dedicated-db' : args.length !== 0)) fail();
  const c = config(configPath);
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/root', KONG_IMAGE:c.kongImage, KONG_TRUSTED_CA_FILE:c.kongTrustedCaFile, POSTGRES_IMAGE:c.postgresImage, PRIVATE_IP:c.privateIp, INTERNAL_PORT:String(c.internalPort), EXTERNAL_PORT:String(c.externalPort), POSTGRES_PASSWORD_FILE:c.postgresPasswordFile, POSTGRES_ADMIN_PASSWORD_FILE:c.postgresAdminPasswordFile, EXTERNAL_CONFIG_FILE:c.externalConfigFile, KEY_DIRECTORY:c.keyDirectory };
  const prefix = ['--host','unix:///var/run/docker.sock','compose','--project-name',c.project,'--project-directory',base,'--env-file',join(base,'runtime.env.example'),'-f',join(base,'compose.yaml')];
  function docker(args) {
    const r = spawnSync('docker',[...prefix,...args],{env, encoding:'utf8',maxBuffer:1024*1024});
    if (r.error || r.status !== 0) fail();
    return r.stdout.trim(); // Never forward Docker output/errors, which may contain secrets.
  }
  if (!['validate','add-key'].includes(action)) docker(['config','--quiet']);
  if (action === 'add-key') {
    const target = join(c.keyDirectory, `${args[0]}-v1`);
    // Refuse existing v1 before generating anything. No rotation or overwrite.
    try { lstatSync(target); fail(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048,
      publicKeyEncoding: {type:'spki',format:'pem'}, privateKeyEncoding: {type:'pkcs8',format:'pem'} });
    const temp = join(c.keyDirectory, `.new-${randomUUID()}`);
    const fd = openSync(temp,'wx',0o600);
    try { writeFileSync(fd,pair.privateKey); fsyncSync(fd); } finally { closeSync(fd); }
    try {
      // Atomic hard-link publication has no-overwrite semantics unlike rename().
      linkSync(temp,target);
      const directoryFd=openSync(c.keyDirectory,'r');
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    } finally { unlinkSync(temp); }
    process.stdout.write(pair.publicKey);
  }
  if (action === 'bootstrap') {
    const lock = join(dirname(configPath),`.${c.project}.bootstrap.lock`);
    const fd = openSync(lock,'wx',0o600);
    try {
      docker(['up','-d','--wait','postgres']);
      const count = docker(['exec','-T','postgres','psql','-U','kong','-d','kong','-Atqc',"SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','S','f');"]);
      if (count !== '0') fail();
      docker(['run','--rm','bootstrap']);
    } finally { closeSync(fd); unlinkSync(lock); }
  }
  if (action === 'install') docker(['up','-d','--wait','postgres','internal','external']);
  if (action === 'stop') docker(['stop','external','internal','postgres']);
  if (action === 'identity') {
    // ps only reports IDs; do not dump environment, inspect or rendered configuration.
    const ids=docker(['ps','-q','internal','external','postgres']);
    if (!/^[a-f0-9\n]*$/.test(ids)) fail();
    process.stdout.write(ids ? `${ids}\n` : 'No running gateway containers.\n');
  }
  process.stdout.write(`Package ${action} completed.\n`);
} catch { process.stderr.write('Package operation refused; check protected inputs, Docker prerequisites and dedicated database state.\n'); process.exitCode=1; }
