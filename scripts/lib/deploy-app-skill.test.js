const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const skillPath = resolve(root, 'packages/app/src/lib/skills/deploy-app/SKILL.md');

test('deploy-app skill keeps discovery metadata to a trigger and covers the deployment gates', () => {
  const skill = readFileSync(skillPath, 'utf8');
  const description = skill.match(/^description: (.+)$/m)?.[1];
  assert.match(description ?? '', /^Use when /);
  assert.doesNotMatch(description ?? '', /status|runtime|commit|push|verify/i);
  const gates = ['amuxd app show', 'amuxd app runtime --language', 'amuxd app deploy', '--migration', 'op wait', 'Exit 8', 'exit 4', 'migration', 'selected', 'linux/x86_64', 'clean', 'remote HEAD', 'live'];
  for (const gate of gates) assert.ok(skill.includes(gate), `missing ${gate} gate`);
  assert.match(skill, /dirty.{0,100}checkout/is);
  assert.match(skill, /clean and only behind, suggest `git pull --ff-only`/);
  assert.match(skill, /local changes, first suggest saving them in a commit or stash/);
  assert.match(skill, /branches have diverged, suggest reconciling them and resolving conflicts manually/);
  assert.match(skill, /unknown.{0,100}(stop|block|test)/is);
  assert.match(skill, /new app.{0,100}TeamClu-deployable/is);
  assert.match(skill, /pinned live configuration/is);
  assert.match(skill, /data\/auth behavior/is);
  // P2.5: the MCP tools and their native approval are gone.
  assert.doesNotMatch(skill, /manage_app|native approval|native confirmation/);
});

test('starter templates point to the inherent skill and retain their own artifact contract', () => {
  for (const name of ['static-web', 'slides', 'tanstack-postgres']) {
    const markdown = readFileSync(resolve(root, `templates/${name}/AGENTS.md`), 'utf8');
    const deploySection = markdown.split('## 部署声明')[1]?.split('## 登录')[0] ?? '';
    assert.match(deploySection, /deploy-app/);
    assert.match(deploySection, /\.output\/server\/index\.mjs/);
    assert.doesNotMatch(deploySection, /Nodejs20:3|pip install --platform|runtime_info|## 怎么上线/);
  }
});

test('uninstall guidance requires explicit intent, an explicit app and verified completion in English', () => {
  const skill = readFileSync(skillPath, 'utf8');
  const section = skill.split('## Uninstalling a deployment')[1] ?? '';
  assert.doesNotMatch(skill, /[\u4e00-\u9fff]/);
  for (const contract of ['user explicitly requests', 'explicit app ID or name', '--app', 'uploaded files', 'amuxd app show', 'operator reconciliation', 'real-account verification as pending']) {
    assert.ok(section.includes(contract), `missing uninstall contract: ${contract}`);
  }
  assert.match(section, /waits for the uninstall itself/);
  assert.match(section, /`complete: false`/);
});

test('data apps route local database work to an installed data-app skill', () => {
  const read = path => readFileSync(resolve(root, path), 'utf8');
  const template = 'templates/tanstack-postgres';
  const agents = read(`${template}/AGENTS.md`);
  const guide = read(`${template}/README.md`);
  const deploy = readFileSync(skillPath, 'utf8');
  const database = agents.split('### 本地数据库验证')[1]?.split('## 文件存储')[0] ?? '';

  assert.match(database, /`data-app`/);
  assert.match(database, /\(README\.md\)/);
  assert.doesNotMatch(database, /`deploy-app`/);
  assert.match(deploy, /Before publishing a data app.{0,220}`data-app`/);
  assert.doesNotMatch(deploy, /PGlite|docker info|\.pglite/);

  const local = read('packages/app/src/lib/skills/data-app/SKILL.md');
  assert.match(local, /^name: data-app$/m);
  assert.match(local, /^description: Use when /m);
  for (const term of ['DATABASE_URL', '127.0.0.1', 'PGlite', 'migrations/*.sql', 'README.md']) {
    assert.ok(local.includes(term), term);
  }
  assert.doesNotMatch(local, /docker (run|exec|volume (create|rm))/);
  assert.match(guide, /docker run/);
  assert.match(guide, /--single-transaction/);
  assert.match(local, /local PostgreSQL installation[\s\S]*?PGlite/);
  const nativeWindows = guide.split('### Windows with native PostgreSQL')[1]?.split('###')[0] ?? '';
  assert.match(nativeWindows, /initdb\.exe/);
  assert.match(nativeWindows, /127\.0\.0\.1/);
  assert.match(nativeWindows, /psql\.exe[^\n]*--single-transaction/);

  const supervisor = read('apps/daemon/src/runtime/supervisor.rs');
  assert.match(supervisor, /dirname: "data-app",\s+content: include_str!\("\.\.\/.*\/skills\/data-app\/SKILL\.md"\)/);
  assert.match(read('apps/daemon/src/config/roles_skills.rs'), /"data-app"/);
  assert.match(read('packages/app/src/lib/skills/types.ts'), /'data-app'/);
});
