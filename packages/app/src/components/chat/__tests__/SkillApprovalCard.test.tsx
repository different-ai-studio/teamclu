import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { MessageSchema, MessageKind } from "@/lib/proto/teamclu_pb";
import { adaptTeamcluMessages, parseSkillApproval } from "@/lib/messages/v2-message-adapter";
import { SkillApprovalCard } from "../SkillApprovalCard";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock("@/hooks/use-actor-display-name", () => ({ useActorDisplayName: () => "王主管" }));

afterEach(cleanup);

const REQUEST = {
  id: "req-1",
  actionCode: "customer.update_phone",
  actionName: "修改客户手机号",
  status: "unknown",
  params: { customerId: "C001", phone: "13900000000" },
  beforeValues: { phone: "13800000000" },
  reason: "客户来电要求更换",
};

function approvalMessage(skillApproval: Record<string, unknown> | null) {
  return create(MessageSchema, {
    messageId: "m1",
    sessionId: "s1",
    senderActorId: "",
    kind: MessageKind.TEXT,
    content: "[审批] 修改客户手机号 · 结果未知 · 请到业务系统核对",
    metadataJson: JSON.stringify(skillApproval ? { skill_approval: skillApproval } : {}),
    createdAt: BigInt(1_700_000_000),
  });
}

describe("skill approvals in the message list", () => {
  it("reads metadata.skill_approval off a TEXT message", () => {
    expect(parseSkillApproval(approvalMessage(REQUEST))?.id).toBe("req-1");
    expect(parseSkillApproval(approvalMessage(null))).toBeUndefined();
  });

  it("carries the request onto the adapted message", () => {
    const [msg] = adaptTeamcluMessages([approvalMessage(REQUEST)]);
    expect(msg.skillApproval?.status).toBe("unknown");
  });

  it("shows the admin's labels carried by the message", () => {
    const [msg] = adaptTeamcluMessages([approvalMessage({ ...REQUEST, paramLabels: { phone: "手机号" } })]);
    render(<SkillApprovalCard request={msg.skillApproval!} />);
    expect(screen.getByText("手机号")).toBeInTheDocument();
  });

  it("shows before and after, and tells the reader to check the business system", () => {
    render(<SkillApprovalCard request={REQUEST} />);
    expect(screen.getByTestId("skill-approval-card")).toBeInTheDocument();
    expect(screen.getByText("修改客户手机号")).toBeInTheDocument();
    expect(screen.getByText(/13800000000/)).toBeInTheDocument();
    expect(screen.getByText(/13900000000/)).toBeInTheDocument();
    expect(screen.getByText("请到业务系统核对")).toBeInTheDocument();
  });

  const show = (extra: Record<string, unknown>) => {
    const [msg] = adaptTeamcluMessages([approvalMessage({ ...REQUEST, ...extra })]);
    render(<SkillApprovalCard request={msg.skillApproval!} />);
  };

  it("says who rejected it and why", () => {
    show({ status: "rejected", decidedByActorId: "a-lead", decisionNote: "号码不对", result: null });
    expect(screen.getByText("王主管")).toBeInTheDocument();
    expect(screen.getByText(/拒绝原因/)).toHaveTextContent("拒绝原因: 号码不对");
  });

  it("explains a failed change with the business system's status", () => {
    show({ status: "failed", result: { reason: "rejected_by_business_system", httpStatus: 422 } });
    expect(screen.getByText("业务系统拒绝了这次修改 (HTTP 422)")).toBeInTheDocument();
  });

  it("shows who approved a request that still waits to be sent", () => {
    show({ status: "approved", decidedByActorId: "a-lead", decisionNote: "同意", result: null });
    expect(screen.getByText("王主管")).toBeInTheDocument();
    expect(screen.getByText(/审批说明/)).toHaveTextContent("审批说明: 同意");
    expect(screen.queryByText("请到业务系统核对")).not.toBeInTheDocument();
    expect(screen.queryByText(/拒绝原因/)).not.toBeInTheDocument();
  });

  it("has a label for every status in both languages", async () => {
    const statuses = ["pending", "approved", "rejected", "expired", "stale", "executing", "succeeded", "failed", "unknown"];
    const zh = (await import("@/locales/zh-CN.json")).default.chat.skillApproval as Record<string, string>;
    const en = (await import("@/locales/en.json")).default.chat.skillApproval as Record<string, string>;
    for (const status of statuses) {
      expect(zh[status], status).toBeTruthy();
      expect(en[status], status).toBeTruthy();
    }
    expect(zh.approved).toBe("已批准，待执行");
  });

  it("shows no decision lines while it is pending", () => {
    show({ status: "pending", decidedByActorId: null, decisionNote: null, result: null });
    expect(screen.queryByText(/审批人|审批说明|拒绝原因/)).not.toBeInTheDocument();
  });
});
