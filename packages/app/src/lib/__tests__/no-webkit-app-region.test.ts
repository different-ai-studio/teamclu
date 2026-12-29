import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Guardrail: never attach `-webkit-app-region: drag` (or `app-region: drag`)
// in desktop stylesheets.
//
// Tauri's built-in `drag.js` already handles `[data-tauri-drag-region]` across
// macOS, Windows, and Linux while respecting DOM stacking and modals. On
// Windows WebView2, wry enables `SetIsNonClientRegionSupportEnabled(true)`, so
// `-webkit-app-region: drag` creates native Win32 HTCAPTION hit-test regions
// that punch right through `z-50` modals and hijack scrollbar/content drags
// as native window moves (#2797).

const SELF = path.resolve(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(path.dirname(SELF), "..", "..");

const APP_REGION_DRAG_RE = /(?:^|[;{\s])(?:-webkit-)?app-region\s*:\s*drag\b/i;

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkCss(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkCss(full, acc);
    else if (entry.name.endsWith(".css")) acc.push(full);
  }
  return acc;
}

describe("guardrail: no CSS app-region: drag (breaks Windows WebView2 modals)", () => {
  it("detects -webkit-app-region: drag and unprefixed app-region: drag", () => {
    expect(APP_REGION_DRAG_RE.test("  -webkit-app-region: drag;")).toBe(true);
    expect(APP_REGION_DRAG_RE.test("{ app-region: drag }")).toBe(true);
    expect(APP_REGION_DRAG_RE.test("  -webkit-app-region: no-drag;")).toBe(false);
    expect(
      APP_REGION_DRAG_RE.test(stripCssComments("/* -webkit-app-region: drag; */")),
    ).toBe(false);
  });

  it("no stylesheet in packages/app/src declares app-region: drag", () => {
    const offenders: Array<{ file: string; snippet: string }> = [];
    for (const file of walkCss(SRC_DIR)) {
      const stripped = stripCssComments(fs.readFileSync(file, "utf8"));
      const match = stripped.match(APP_REGION_DRAG_RE);
      if (match) {
        offenders.push({
          file: path.relative(SRC_DIR, file),
          snippet: match[0].trim(),
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
