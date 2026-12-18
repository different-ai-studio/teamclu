import { describe, expect, test } from "vitest";
import type { ConnectorProbe } from "@/lib/daemon/capability-connectors";
import { assembleCapabilityPackTestPrompt, packReadyToTest, packTestTarget } from "./test-prompt";

function probe(status: ConnectorProbe["status"]): ConnectorProbe {
  return { status, installedVersion: "1.3.4", updateAvailable: false, detail: null };
}

const connector = { key: "wecom-cli", detectBin: "wecom-cli" };

describe("packReadyToTest", () => {
  test("an installed pack whose connectors are all available can be tested", () => {
    expect(
      packReadyToTest(
        { installed: true, connectors: [connector] },
        { "wecom-cli": probe("available") },
      ),
    ).toBe(true);
  });

  test("a signed-out, missing, or not-yet-checked connector stays on authorize", () => {
    const pack = { installed: true, connectors: [connector, { key: "other", detectBin: "other" }] };
    expect(packReadyToTest(pack, { "wecom-cli": probe("not_logged_in") })).toBe(false);
    expect(packReadyToTest({ installed: true, connectors: [connector] }, { "wecom-cli": probe("not_installed") })).toBe(false);
    expect(packReadyToTest({ installed: false, connectors: [connector] }, { "wecom-cli": probe("available") })).toBe(false);
    expect(packReadyToTest({ installed: true, connectors: [connector] }, {})).toBe(false);
    expect(packReadyToTest({ installed: true, connectors: [] }, {})).toBe(false);
  });
});

describe("assembleCapabilityPackTestPrompt", () => {
  test("a pack with no pinned skills asks only for the login identity", () => {
    expect(
      assembleCapabilityPackTestPrompt({
        bins: ["wecom-cli"],
        skillSlugs: [],
        intro: "请用本机已登录的 wecom-cli 做一次连通测试，只读、不要改数据",
        identity: "确认当前登录身份。",
        checklistLead: "按下面每一项各做一次只读检查，做完汇总结果：",
      }),
    ).toBe("请用本机已登录的 wecom-cli 做一次连通测试，只读、不要改数据：确认当前登录身份。");
  });

  test("pinned skills become one checklist inside the same message", () => {
    expect(
      assembleCapabilityPackTestPrompt({
        bins: ["wecom-cli"],
        skillSlugs: ["wecomcli-calendar", "wecomcli-contact"],
        intro: "请用本机已登录的 wecom-cli 做一次连通测试，只读、不要改数据。",
        identity: "确认当前登录身份。",
        checklistLead: "按下面每一项各做一次只读检查，做完汇总结果：",
      }),
    ).toBe(
      [
        "请用本机已登录的 wecom-cli 做一次连通测试，只读、不要改数据。",
        "按下面每一项各做一次只读检查，做完汇总结果：",
        "- wecomcli-calendar",
        "- wecomcli-contact",
      ].join("\n"),
    );
  });
});

describe("packTestTarget", () => {
  test("reuses the open session when this machine's agent is already seated there", () => {
    expect(
      packTestTarget({ localAgentId: "local-1", sessionId: "sess-1", localAgentSeated: true }),
    ).toEqual({ kind: "session", sessionId: "sess-1" });
  });

  test("starts a new chat when there is no seated local-agent session", () => {
    expect(
      packTestTarget({ localAgentId: "local-1", sessionId: "sess-1", localAgentSeated: false }),
    ).toEqual({ kind: "new-chat" });
    expect(
      packTestTarget({ localAgentId: null, sessionId: "sess-1", localAgentSeated: true }),
    ).toEqual({ kind: "new-chat" });
    expect(
      packTestTarget({ localAgentId: "local-1", sessionId: null, localAgentSeated: true }),
    ).toEqual({ kind: "new-chat" });
  });
});
