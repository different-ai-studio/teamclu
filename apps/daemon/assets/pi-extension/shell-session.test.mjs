import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BACKEND_SESSION_ENV, encodeSessionId, withShellSession } from "./shell-session.mjs";

const ID = "pi:C:\\Users\\o'neil dir\\s.jsonl";
const PRINT = `node -e "process.stdout.write(process.env.${BACKEND_SESSION_ENV})"`;
const has = (cmd, args) => spawnSync(cmd, args).status === 0;

test("the id survives encoding and carries nothing a shell would touch", () => {
  assert.equal(decodeURIComponent(encodeSessionId(ID)), ID);
  assert.match(encodeSessionId(ID), /^[A-Za-z0-9%._~!*()-]+$/);
});

test("other tools, empty commands and a missing session are left alone", () => {
  assert.equal(withShellSession("read", "x", ID), "x");
  assert.equal(withShellSession("bash", "", ID), "");
  assert.equal(withShellSession("bash", undefined, ID), undefined);
  assert.equal(withShellSession("bash", "ls", undefined), "ls");
});

test("a program started by bash sees its session", { skip: !has("bash", ["-c", "true"]) }, () => {
  const out = spawnSync("bash", ["-c", withShellSession("bash", PRINT, ID)], { encoding: "utf8" });
  assert.equal(decodeURIComponent(out.stdout), ID);
});

test("a program started by powershell sees its session", { skip: process.platform !== "win32" }, () => {
  const out = spawnSync("powershell", ["-NoProfile", "-Command", withShellSession("powershell", PRINT.replaceAll('"', "'"), ID)], {
    encoding: "utf8",
  });
  assert.equal(decodeURIComponent(out.stdout.trim()), ID);
});

test("the extension names the session after the tool gate, not before", () => {
  const src = fs.readFileSync(fileURLToPath(new URL("./teamclu.ts", import.meta.url)), "utf8");
  const gate = src.indexOf("const knowledgeBlock = knowledgeGate.refusal(");
  const naming = src.indexOf("event.input.command = withShellSession(");
  assert.ok(gate > 0 && naming > gate);
});
