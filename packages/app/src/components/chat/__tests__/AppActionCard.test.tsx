import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { MessageSchema, MessageKind } from "@/lib/proto/teamclu_pb";
import { adaptTeamcluMessages, parseAppAction } from "@/lib/messages/v2-message-adapter";
import { AppActionCard, formatData } from "../AppActionCard";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

afterEach(cleanup);

function appActionMessage(appAction: Record<string, unknown> | null) {
  return create(MessageSchema, {
    messageId: "m1",
    sessionId: "s1",
    senderActorId: "",
    kind: MessageKind.TEXT,
    content: "[App 动作] 账本 · reconcile · 来自 v@example.com",
    metadataJson: JSON.stringify(
      appAction ? { app_action: appAction, mention_actor_ids: ["agent-1"] } : {},
    ),
    createdAt: BigInt(1_700_000_000),
  });
}

const ACTION = {
  id: "act-1",
  appId: "app-1",
  appName: "账本",
  name: "reconcile",
  data: { month: "2026-11" },
  userId: "u1",
  userEmail: "v@example.com",
  page: "/ledger",
  gestureAgeMs: 120,
};

describe("app actions in the message list", () => {
  it("reads metadata.app_action off a TEXT message", () => {
    expect(parseAppAction(appActionMessage(ACTION))).toEqual(ACTION);
    expect(parseAppAction(appActionMessage(null))).toBeUndefined();
    expect(parseAppAction(appActionMessage({ id: "x", name: "y" }))).toBeUndefined();
  });

  it("carries the action onto the adapted message", () => {
    const [msg] = adaptTeamcluMessages([appActionMessage(ACTION)]);
    expect(msg.appAction?.id).toBe("act-1");
    expect(msg.role).toBe("user");
  });

  it("renders the app, the visitor, the action and folded data", () => {
    render(<AppActionCard action={ACTION} />);
    expect(screen.getByTestId("app-action-card").getAttribute("data-app-action-id")).toBe("act-1");
    expect(screen.getByText("账本")).toBeTruthy();
    expect(screen.getByText("reconcile")).toBeTruthy();
    expect(screen.getByText("v@example.com")).toBeTruthy();
    expect(screen.getByText("/ledger")).toBeTruthy();
    expect(screen.getByText(/2026-11/)).toBeTruthy();
  });

  it("shows no data section for an empty object", () => {
    expect(formatData({})).toBe("");
    expect(formatData(null)).toBe("");
    render(<AppActionCard action={{ ...ACTION, data: {} }} />);
    expect(screen.queryByText("页面发来的数据")).toBeNull();
  });
});
