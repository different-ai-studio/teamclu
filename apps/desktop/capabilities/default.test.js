"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const caps = JSON.parse(
  fs.readFileSync(path.join(__dirname, "default.json"), "utf8"),
);
const tauriConf = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "tauri.conf.json"), "utf8"),
);

// Cold-start session deeplinks on macOS land in the deep-link plugin's
// `current` slot before the webview mounts. The frontend recovers them via
// `getCurrent()`, which requires this ACL permission. Without it the invoke
// is denied, the catch in App.tsx swallows the error, and the first open only
// launches the app.
test("default capabilities allow deep-link getCurrent for cold-start URLs", () => {
  assert.ok(
    Array.isArray(caps.permissions) && caps.permissions.includes("deep-link:default"),
    'expected "deep-link:default" in apps/desktop/capabilities/default.json permissions',
  );
});

// The permissions in this capability include every IPC command plus fs
// read/write/remove/rename over `/**`. `remote.urls` is the switch that lets a
// non-app origin use them, so an in-app browser tab pointed at any URL would
// inherit the lot.
test("default capabilities grant nothing to remote origins", () => {
  assert.equal(
    caps.remote,
    undefined,
    "apps/desktop/capabilities/default.json must not declare `remote` — it would expose every IPC command to arbitrary web pages loaded in wv-* webviews",
  );
});

// `wv-*` webviews are built from a caller-supplied URL as WebviewUrl::External
// (commands/webview.rs, webview_create). They must not appear in a capability
// that carries IPC or fs permissions.
test("default capabilities cover app-origin webviews only", () => {
  const allowed = ["main", "ws-*", "local-agent-panel"];
  assert.deepEqual(
    caps.webviews,
    allowed,
    `apps/desktop/capabilities/default.json webviews must stay ${JSON.stringify(allowed)} — every entry loads TeamClu's own frontend. Third-party content (wv-*, websso-login) must not be listed.`,
  );
  for (const label of caps.webviews.concat(caps.windows ?? [])) {
    assert.ok(
      !label.startsWith("wv-") && label !== "*",
      `"${label}" matches externally-navigated webviews; it must not hold these permissions`,
    );
  }
});

// A single XSS in the frontend would otherwise inherit the full IPC surface.
test("production CSP blocks inline and remote script execution", () => {
  const csp = tauriConf.app?.security?.csp;
  assert.equal(typeof csp, "string", "app.security.csp must be set, not null");

  const scriptSrc = csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("script-src"));
  assert.ok(scriptSrc, "CSP must define script-src");

  for (const unsafe of ["'unsafe-inline'", "'unsafe-eval'", "*", "https:", "http:"]) {
    assert.ok(
      !scriptSrc.split(/\s+/).includes(unsafe),
      `script-src must not allow ${unsafe} — found in: ${scriptSrc}`,
    );
  }
  assert.ok(
    csp.includes("object-src 'none'"),
    "CSP must set object-src 'none'",
  );
  assert.ok(
    csp.includes("base-uri 'self'"),
    "CSP must set base-uri 'self'",
  );
});

// Tauri nonces the inline <style> in index.html, and a nonce in style-src makes
// the browser ignore 'unsafe-inline' — which would drop every `style="..."`
// attribute, including Shiki's per-token colors rendered through
// dangerouslySetInnerHTML. style-src is not the XSS execution vector; script-src
// is, and that one stays strict.
test("style-src keeps unsafe-inline effective", () => {
  const csp = tauriConf.app?.security?.csp ?? "";
  assert.ok(
    csp.includes("style-src") && csp.includes("'unsafe-inline'"),
    "style-src must keep 'unsafe-inline'",
  );
  assert.deepEqual(
    tauriConf.app?.security?.dangerousDisableAssetCspModification,
    ["style-src"],
    "Tauri must be told not to inject a style nonce, or 'unsafe-inline' above is silently ignored",
  );
});

// SEC-2 / ADR-0009. The asset protocol was once enabled with a whole-disk
// scope (`$HOME/**` + `/**`), which let anything rendered in the app origin
// fetch any file on the machine through `asset:`. It was then switched off.
//
// File previews (PDF, Office, audio/video) brought it back, but with no static
// root at all: the scope is empty and only grows at runtime, from two sources.
// `allow_workspace_preview_file` admits one file at a time after the same
// workspace-view check `read_workspace_binary_file` applies; and Tauri's own
// drag-drop handler adds every dropped file / folder (recursively) — paths the
// user handed to the app, like a dialog pick. Any static root here would widen
// that to paths nobody chose.
test("the asset protocol has no static scope", () => {
  const assetProtocol = tauriConf.app?.security?.assetProtocol ?? {};
  assert.deepEqual(
    assetProtocol.scope ?? [],
    [],
    "assetProtocol.scope must stay empty — files are granted one by one at runtime (ADR-0009)",
  );
});

// Previews load `asset:` URLs as media (<video>/<audio>) and fetch them
// (pdf.js, docx/xlsx bytes). Nothing else needs it: images still come through
// the read command as data: URLs, and frames must never load local files.
test("only media-src and connect-src admit asset:", () => {
  const allowed = new Set(["media-src", "connect-src"]);
  for (const key of ["csp", "devCsp"]) {
    const csp = tauriConf.app?.security?.[key] ?? "";
    for (const directive of csp.split(";").map((d) => d.trim()).filter(Boolean)) {
      const name = directive.split(/\s+/)[0];
      if (allowed.has(name)) continue;
      assert.ok(
        !directive.includes("asset:") && !directive.includes("asset.localhost"),
        `${key} ${name} must not admit asset: — only media-src and connect-src do`,
      );
    }
  }
});

// SEC-2 / ADR-0009. Every `fs:` operation used to be granted over `$HOME/**`
// and `/**` — whole-disk read and write for the app origin, which is the same
// origin that renders teammate markdown, agent-authored dynamic UI, and
// arbitrary workspace files.
//
// What replaces it has three sources, and only this file is static:
//   1. here — the fixed skill roots, needed before the user opens anything;
//   2. `src/fs_scope.rs` — the brand's amuxd home at startup, then each
//      workspace and the user's configured scan paths as they are opened;
//   3. Tauri — dialog picks and OS drag-drop, granted by the framework.
//
// Sources 2 and 3 are in-memory and do not survive a restart, so anything
// needed on a cold start has to be here or in `fs_scope::fixed_roots`.
test("fs grants are not whole-disk", () => {
  const fsPerms = caps.permissions.filter(
    (p) => typeof p === "object" && p.identifier?.startsWith("fs:allow-"),
  );
  assert.ok(fsPerms.length > 0, "expected scoped fs permissions in the capability");

  for (const perm of fsPerms) {
    const paths = (perm.allow ?? []).map((entry) => entry.path);
    assert.ok(
      paths.length > 0,
      `${perm.identifier} must grant something explicit, not an empty allow list`,
    );
    for (const p of paths) {
      assert.notEqual(p, "/**", `${perm.identifier} must not grant the whole filesystem`);
      assert.notEqual(
        p,
        "$HOME/**",
        `${perm.identifier} must not grant the whole home directory — that includes ~/.ssh`,
      );
    }
  }
});

// A grant that reaches outside the roots ADR-0009 named should be a deliberate
// amendment to the ADR, not a quiet line in a JSON file.
test("static fs grants stay inside the documented roots", () => {
  const allowed = new Set(["$HOME/.agents/**", "$HOME/.claude/skills/**"]);
  for (const perm of caps.permissions) {
    if (typeof perm !== "object" || !perm.identifier?.startsWith("fs:allow-")) continue;
    for (const entry of perm.allow ?? []) {
      assert.ok(
        allowed.has(entry.path),
        `${perm.identifier} grants ${entry.path}, which ADR-0009 does not list. ` +
          "Grant it at runtime in src/fs_scope.rs, or amend the ADR and this test together.",
      );
    }
  }
});
