import { describe, expect, it, vi } from "vitest";

// The theme module reads Platform; the real react-native does not parse here.
vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
    select: (values: Record<string, unknown>) => values.ios ?? values.default,
  },
}));

import { actorKindLabelFor, actorStatusIcon } from "../features/actors/actor-kind";
import en from "../locales/en.json";
import zh from "../locales/zh-CN.json";

const echo = (key: string) => key;

describe("actorKindLabelFor", () => {
  it("names members and agents with the kind keys", () => {
    expect(actorKindLabelFor({ actorType: "member" }, echo)).toBe("kind.member");
    expect(actorKindLabelFor({ actorType: "agent" }, echo)).toBe("kind.agent");
    expect(actorKindLabelFor({ actorType: "external" }, echo)).toBe("External");
  });

  it("reads 员工 / 智能体 in Chinese", () => {
    const catalog = zh as Record<string, string>;
    expect(catalog["kind.member"]).toBe("员工");
    expect(catalog["kind.agent"]).toBe("智能体");
    expect((en as Record<string, string>)["kind.member"]).toBe("Member");
  });
});

describe("actorStatusIcon", () => {
  it("maps each account status to an icon with a spoken label", () => {
    expect(actorStatusIcon("active", echo)).toMatchObject({
      name: "checkmark-circle",
      label: "status.active",
    });
    expect(actorStatusIcon("invited", echo)?.label).toBe("status.invited");
    expect(actorStatusIcon("disabled", echo)?.label).toBe("status.disabled");
    expect(actorStatusIcon("archived", echo)?.label).toBe("status.archived");
  });

  it("ignores case and keeps an unknown status as its own label", () => {
    expect(actorStatusIcon("Active", echo)?.label).toBe("status.active");
    expect(actorStatusIcon("paused", echo)).toMatchObject({
      name: "help-circle-outline",
      label: "paused",
    });
  });

  it("has no icon for a missing status", () => {
    expect(actorStatusIcon(null, echo)).toBeNull();
    expect(actorStatusIcon("  ", echo)).toBeNull();
  });
});
