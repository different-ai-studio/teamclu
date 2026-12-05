import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const script = readFileSync(path.join(appRoot, "public/scripts/language-hold.js"), "utf8");

function mount(options: {
  ask?: string;
  shortName?: string;
  ack?: string | null;
  tauri?: boolean;
  extensionId?: string;
}) {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  const ask = document.createElement("meta");
  ask.name = "app-ask-language";
  ask.content = options.ask ?? "1";
  document.head.appendChild(ask);
  const sn = document.createElement("meta");
  sn.name = "app-short-name";
  sn.content = options.shortName ?? "teamclu";
  document.head.appendChild(sn);
  if (options.ack) localStorage.setItem(`${options.shortName ?? "teamclu"}-onboarding-language-ack`, options.ack);
  if (options.tauri) (window as unknown as { __TAURI__?: object }).__TAURI__ = {};
  if (options.extensionId) {
    (window as unknown as { chrome?: { runtime?: { id?: string } } }).chrome = {
      runtime: { id: options.extensionId },
    };
  }
  const skeleton = document.createElement("div");
  skeleton.id = "skeleton";
  skeleton.innerHTML = '<div class="sk-sidebar"></div>';
  document.body.appendChild(skeleton);
  window.eval(script);
  return skeleton;
}

afterEach(() => {
  localStorage.clear();
  delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
  delete (window as unknown as { chrome?: unknown }).chrome;
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("language-hold", () => {
  it("keeps a paper cover and marks the language hold when this launch will ask", () => {
    const skeleton = mount({ tauri: true });
    expect(skeleton.isConnected).toBe(true);
    expect(skeleton.getAttribute("data-hold")).toBe("language");
  });

  it("marks the language hold in the extension too", () => {
    const skeleton = mount({ extensionId: "ext" });
    expect(skeleton.getAttribute("data-hold")).toBe("language");
  });

  it("keeps the columns once the language has been answered", () => {
    const skeleton = mount({ tauri: true, ack: "1" });
    expect(skeleton.hasAttribute("data-hold")).toBe(false);
  });

  it("keeps the columns on plain web", () => {
    const skeleton = mount({});
    expect(skeleton.hasAttribute("data-hold")).toBe(false);
  });

  it("keeps the columns when the build does not ask", () => {
    const skeleton = mount({ tauri: true, ask: "0" });
    expect(skeleton.hasAttribute("data-hold")).toBe(false);
  });

  it("uses the same ack key the onboarding store writes", () => {
    const store = readFileSync(path.join(appRoot, "src/stores/onboarding.ts"), "utf8");
    expect(store).toContain("-onboarding-language-ack");
    expect(script).toContain("-onboarding-language-ack");
    const html = readFileSync(path.join(appRoot, "index.html"), "utf8");
    expect(html).toContain('src="./scripts/language-hold.js"');
    expect(html).toContain('data-hold="language"');
  });
});
