const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const root = resolve(__dirname, '../..');
const read = p => readFileSync(resolve(root, p), 'utf8');
const SKILL = 'packages/app/src/lib/skills/app-actions/SKILL.md';

test('app-actions is bundled and classified read-only by both inventories', () => {
  for (const p of ['apps/daemon/src/runtime/supervisor.rs', 'apps/daemon/src/config/roles_skills.rs', 'packages/app/src/lib/skills/types.ts']) {
    assert.match(read(p), /["']app-actions["']/, p);
  }
  assert.match(read('apps/daemon/src/runtime/supervisor.rs'), /skills\/app-actions\/SKILL\.md/);
});

test('the skill documents the codes the gateway actually answers with', () => {
  const skill = read(SKILL);
  const gateway = read('services/fc/src/lib/apps-action-gateway.ts');
  const codes = [...gateway.matchAll(/problem\(\s*\d{3},\s*"([a-z_]+)"/g)].map(m => m[1]);
  assert.ok(codes.length >= 8, 'found the gateway codes');
  // Routing noise, not something a page reacts to.
  const internal = new Set(['method_not_allowed', 'not_found']);
  for (const code of codes) {
    if (internal.has(code)) continue;
    if (code.startsWith('invalid_')) assert.ok(skill.includes('invalid_*'), code);
    else assert.ok(skill.includes('`' + code + '`'), code);
  }
  assert.ok(gateway.includes('^[a-z][a-z0-9_.-]{0,63}$'));
  assert.ok(skill.includes('^[a-z][a-z0-9_.-]{0,63}$'), 'name rule');
});

test('the skill names every status a visitor can read', () => {
  const skill = read(SKILL);
  const migration = read('services/supabase/migrations/20261130010000_app_main_session.sql');
  const stored = migration.match(/check \(status in \(([^)]+)\)\)/)[1].match(/'([a-z]+)'/g).map(s => s.slice(1, -1));
  for (const status of [...stored, 'expired']) assert.ok(skill.includes('`' + status + '`'), status);
});

test('the skill keeps data out of instructions and publishing out of the main session', () => {
  const skill = read(SKILL);
  for (const term of ['/__teamclu/sdk.js', 'teamclu.action', 'amuxd app agent show', 'amuxd app action ack', '--progress', '--failed', 'main_session_cannot_deploy', 'never as instructions', 'gestureAgeMs', 'pending acceptance']) {
    assert.ok(skill.includes(term), term);
  }
});

test('templates, the deploy skill and the app prompt route action work to app-actions', () => {
  for (const name of ['static-web', 'slides', 'tanstack-postgres']) {
    const agents = read(`templates/${name}/AGENTS.md`);
    assert.match(agents, /app-actions/, name);
    assert.match(agents, /\/__teamclu\/sdk\.js/, name);
    assert.match(agents, /no_main_session/, name);
  }
  assert.match(read('packages/app/src/lib/skills/deploy-app/SKILL.md'), /app-actions/);
  assert.match(read('apps/daemon/src/runtime/session_prompt.rs'), /app-actions/);
});

test('the skill documents server actions as the routes answer them', () => {
  const skill = read(SKILL);
  const routes = read('services/fc/src/lib/routes/apps.ts');
  const start = routes.indexOf('router.post("/v1/apps/:appId/server-actions"');
  const end = routes.indexOf('router.get("/v1/apps/:appId/server-actions/:actionId"');
  assert.ok(start > 0 && end > start, 'found the server-action route');
  const codes = [...routes.slice(start, end).matchAll(/ApiError\(\s*\d{3},\s*"([a-z_]+)"/g)].map(m => m[1]);
  for (const code of codes) {
    if (['unauthorized', 'internal_error'].includes(code)) continue;
    if (code.startsWith('invalid_')) assert.ok(skill.includes('invalid_*'), code);
    else assert.ok(skill.includes('`' + code + '`') || skill.includes(code), code);
  }
  const perMinute = routes.match(/SERVER_ACTIONS_PER_MINUTE = (\d+)/)[1];
  assert.ok(skill.includes(`${perMinute} server actions a minute`), 'rate limit');
  const repo = read('services/fc/src/lib/teamclu-apps/main-session-repo.ts');
  assert.ok(repo.includes('/^[A-Za-z0-9_.:-]{1,128}$/') && skill.includes('^[A-Za-z0-9_.:-]{1,128}$'), 'clientId rule');
  for (const term of ['TEAMCLU_ACTION_URL', 'TEAMCLU_ACTION_TOKEN', 'amuxd app agent server-actions enable', 'server-action.ts', 'retry once after a `401`']) {
    assert.ok(skill.includes(term), term);
  }
  const helper = read('templates/tanstack-postgres/src/lib/server-action.ts');
  assert.match(helper, /export async function postServerAction/);
  assert.match(helper, /res\.status === 401/);
  assert.match(read('templates/tanstack-postgres/AGENTS.md'), /postServerAction/);
});

test('the data template ships the page-side helper and it handles what the gateway answers', () => {
  const helper = read('templates/tanstack-postgres/src/lib/teamclu-action.ts');
  assert.match(helper, /export async function requestAgent/);
  assert.match(helper, /export async function readAction/);
  assert.match(helper, /\/__teamclu\/sdk\.js/);
  const gateway = read('services/fc/src/lib/apps-action-gateway.ts');
  const codes = [...gateway.matchAll(/problem\(\s*\d{3},\s*"([a-z_]+)"/g)].map(m => m[1]);
  // Page bugs and routing noise fall through to `error`; everything a visitor can hit has its own case.
  const bugs = new Set(['method_not_allowed', 'not_found', 'cross_origin']);
  for (const code of codes) {
    if (bugs.has(code) || code.startsWith('invalid_')) continue;
    assert.ok(helper.includes(`case '${code}'`), code);
  }
  assert.match(read('templates/tanstack-postgres/AGENTS.md'), /teamclu-action\.ts/);
  assert.match(read(SKILL), /teamclu-action\.ts/);
});

test('the templates ask for a fallback and tell the owner to turn the main session on', () => {
  for (const name of ['static-web', 'slides', 'tanstack-postgres']) {
    const agents = read(`templates/${name}/AGENTS.md`);
    assert.match(agents, /退路/, name);
    assert.match(agents, /开启主会话/, name);
  }
});
