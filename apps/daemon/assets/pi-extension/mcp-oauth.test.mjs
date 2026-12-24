import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  headersHaveAuthorization,
  isMcpUnauthorized,
  oauthStorePath,
  startMcpOAuth,
} from "./mcp-oauth.mjs";

test("unauthorized errors are recognized without treating every failure as OAuth", () => {
  assert.equal(isMcpUnauthorized({ name: "UnauthorizedError", message: "Unauthorized" }), true);
  assert.equal(isMcpUnauthorized(new Error("initialize HTTP 401")), true);
  assert.equal(isMcpUnauthorized(new Error("connect ECONNREFUSED")), false);
  assert.equal(headersHaveAuthorization({ Authorization: "Bearer x" }), true);
  assert.equal(headersHaveAuthorization({ Accept: "application/json" }), false);
});

test("the callback server returns the authorization code and stores the client redirect", async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "teamclu-mcp-oauth-"));
  const session = await startMcpOAuth("notion", "https://mcp.notion.com/mcp", { storeDir });
  try {
    const state = session.provider.state();
    const redirect = String(session.provider.redirectUrl);
    const pending = session.waitForCode(2_000);
    const callback = new URL(redirect);
    callback.searchParams.set("code", "auth-code-1");
    callback.searchParams.set("state", state);
    const response = await fetch(callback);
    assert.equal(response.status, 200);
    assert.equal(await pending, "auth-code-1");
    const saved = JSON.parse(fs.readFileSync(oauthStorePath("https://mcp.notion.com/mcp", storeDir), "utf8"));
    assert.equal(saved.redirectUrl, redirect);
  } finally {
    session.close();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});
