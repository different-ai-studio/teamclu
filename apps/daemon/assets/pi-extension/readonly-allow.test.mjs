import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isReadonlyAutoAllowed } from "./readonly-allow.mjs";

function workspace() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-readonly-"));
  fs.writeFileSync(path.join(cwd, "notes.txt"), "hello");
  fs.writeFileSync(path.join(cwd, ".env"), "TOKEN=1");
  fs.writeFileSync(path.join(cwd, "id_rsa"), "key");
  fs.writeFileSync(path.join(cwd, "id_ed25519"), "key");
  return cwd;
}

function allow(tool, commandOrPath, cwd) {
  if (tool === "read") {
    return isReadonlyAutoAllowed("read", { file_path: commandOrPath }, cwd);
  }
  return isReadonlyAutoAllowed(tool, { command: commandOrPath }, cwd);
}

test("ask mode auto-allows the built-in read-only set and nothing past it", () => {
  const cwd = workspace();
  const notes = path.join(cwd, "notes.txt");
  const outside = path.resolve(cwd, "..", "outside.txt");

  const allowed = [
    ["read", notes],
    ["read", "notes.txt"],
    ["bash", "date"],
    ["bash", "date -u"],
    ["bash", "date +%Y-%m-%d"],
    ["bash", "date -d yesterday"],
    ["bash", "pwd"],
    ["bash", "whoami"],
    ["bash", "echo hello"],
    ["bash", 'echo "hello world"'],
    ["bash", "ls"],
    ["bash", "ls -la notes.txt"],
    ["bash", "uname -a"],
    ["bash", "id -u"],
    ["bash", "which node"],
    ["bash", "type node"],
    ["bash", "basename notes.txt"],
    ["bash", "dirname notes.txt"],
    ["bash", "realpath notes.txt"],
    ["bash", "find . -name notes.txt"],
    ["bash", "git status"],
    ["bash", "git status -sb"],
    ["bash", "git diff --stat"],
    ["bash", "git log --oneline -n 5"],
    ["bash", "git log -1"],
    ["bash", "git show HEAD --stat"],
    ["bash", "amuxd app --help"],
    ["bash", "amuxd --help"],
    ["powershell", "Get-Date"],
    ["powershell", "get-date -Format yyyy-MM-dd"],
    ["powershell", "pwd"],
    ["powershell", "Get-Location"],
    ["powershell", "echo hello"],
    ["powershell", "Write-Output hello"],
    ["powershell", "ls notes.txt"],
    ["powershell", "Get-ChildItem -File"],
    ["powershell", `Get-Content ${notes}`],
    ["powershell", "cat notes.txt"],
    ["powershell", "Get-Content -Tail 20 notes.txt"],
    ["powershell", "git status"],
    ["powershell", "git diff --name-only"],
    ["powershell", "amuxd app --help"],
    ["powershell", "amuxd app -?"],
  ];
  for (const [tool, command] of allowed) {
    assert.equal(allow(tool, command, cwd), true, `${tool}: ${command}`);
  }

  const denied = [
    ["read", path.join(cwd, ".env")],
    ["read", "id_rsa"],
    ["read", "id_ed25519"],
    ["read", outside],
    ["read", "../notes.txt"],
    ["bash", "date -s 010100002026"],
    ["bash", "date -f dates.txt"],
    ["bash", "date --set now"],
    ["bash", "cat notes.txt"],
    ["bash", "env"],
    ["bash", "printenv"],
    ["bash", "rm -rf --help"],
    ["bash", "date | cat"],
    ["bash", "echo $(date)"],
    ["bash", "ls ../"],
    ["bash", "ls ~"],
    ["bash", "ls ~/"],
    ["bash", "ls ~/.ssh"],
    ["bash", "ls .*"],
    ["bash", "find .*"],
    ["bash", "shutdown -h"],
    ["bash", "ls .env"],
    ["bash", "find . -delete"],
    ["bash", "find . -exec rm {} ;"],
    ["bash", "git push"],
    ["bash", "git status --porcelain --output=/tmp/x"],
    ["bash", "git diff"],
    ["bash", "git diff --cached"],
    ["bash", "git diff notes.txt"],
    ["bash", "git show HEAD"],
    ["bash", "git show HEAD:.env"],
    ["powershell", "git diff"],
    ["powershell", "git show HEAD"],
    ["bash", "curl --help extra"],
    ["edit", "notes.txt"],
    ["write", "notes.txt"],
    ["powershell", "Set-Date"],
    ["powershell", "Get-Date | Out-Host"],
    ["powershell", "Get-Content .env"],
    ["powershell", "cat id_rsa"],
    ["powershell", "cat id_ed25519"],
    ["powershell", "Get-ChildItem ~"],
    ["powershell", "Get-Content ~/.ssh/id_ed25519"],
    ["powershell", "shutdown -h"],
    ["powershell", "Get-Content -Wait notes.txt"],
    ["powershell", "Get-Content -Credential x notes.txt"],
    ["powershell", "Get-Content *.txt"],
    ["powershell", "Get-ChildItem Env:"],
    ["powershell", "Get-ChildItem -Path Env:"],
    ["powershell", "Get-ChildItem -Filter .env"],
    ["powershell", `Get-Content ${outside}`],
    ["powershell", "docker ps"],
    ["powershell", "rg notes"],
    ["powershell", "sed -n 1p notes.txt"],
  ];
  for (const [tool, command] of denied) {
    assert.equal(allow(tool, command, cwd), false, `${tool}: ${command}`);
  }

  fs.rmSync(cwd, { recursive: true, force: true });
});

test("the ask gate consults the allowlist before it confirms", () => {
  const src = fs.readFileSync(fileURLToPath(new URL("./teamclu.ts", import.meta.url)), "utf8");
  const call = src.indexOf("isReadonlyAutoAllowed(");
  const confirm = src.indexOf("await ctx.ui.confirm(title, message");
  assert.ok(call > 0, "allowlist is wired into the extension");
  assert.ok(confirm > call, "allowlist runs before the confirm dialog");
});
