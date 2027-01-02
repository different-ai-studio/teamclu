import * as React from "react";
import { ClipboardCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ActorName } from "@/components/approvals/ActorName";
import { ApprovalChangeList } from "@/components/approvals/ApprovalChangeList";
import { approvalChangeRows } from "@/lib/approvals/change-rows";
import { approvalOutcomeReason } from "@/lib/approvals/outcome";
import type { SkillApprovalView } from "@/stores/session-types";

const STATUS_KEY: Record<string, string> = {
  pending: "chat.skillApproval.pending",
  approved: "chat.skillApproval.approved",
  rejected: "chat.skillApproval.rejected",
  expired: "chat.skillApproval.expired",
  stale: "chat.skillApproval.stale",
  executing: "chat.skillApproval.executing",
  succeeded: "chat.skillApproval.succeeded",
  failed: "chat.skillApproval.failed",
  unknown: "chat.skillApproval.unknown",
};

export const SkillApprovalCard = React.memo(function SkillApprovalCard({
  request,
  timestamp,
}: {
  request: SkillApprovalView;
  timestamp?: Date;
}) {
  const { t } = useTranslation();
  const time = timestamp
    ? timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  const outcome = approvalOutcomeReason(t, request);
  return (
    <div
      className="overflow-hidden rounded-lg border border-border-soft bg-paper text-[12.5px]"
      data-testid="skill-approval-card"
      data-approval-id={request.id}
    >
      <div className="flex items-center gap-1.5 border-b border-border-soft px-3 py-1.5 text-ink-2">
        <ClipboardCheck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate font-medium text-foreground">
          {request.actionName || request.actionCode}
        </span>
        <span className="text-faint">·</span>
        <span className="text-muted-foreground">
          {t(STATUS_KEY[request.status] ?? "chat.skillApproval.pending", request.status)}
        </span>
        {time ? <span className="ml-auto font-mono text-[11px] text-faint">{time}</span> : null}
      </div>
      <div className="space-y-1 px-3 py-2">
        <ApprovalChangeList rows={approvalChangeRows(request)} />
        {request.reason ? <p className="text-muted-foreground">{request.reason}</p> : null}
        {request.decidedByActorId ? (
          <p className="text-[12px] text-muted-foreground">
            {t("chat.skillApproval.decidedBy", "审批人")}
            {": "}
            <span className="text-ink-2"><ActorName id={request.decidedByActorId} /></span>
          </p>
        ) : null}
        {request.decisionNote ? (
          <p className="whitespace-pre-wrap break-words text-[12px] text-muted-foreground">
            {request.status === "rejected"
              ? t("chat.skillApproval.rejectNote", "拒绝原因")
              : t("approvals.note", "审批说明")}
            {": "}
            <span className="text-foreground">{request.decisionNote}</span>
          </p>
        ) : null}
        {outcome ? <p className="break-words text-[12px] text-foreground">{outcome}</p> : null}
        {request.status === "unknown" ? (
          <p className="text-[12px] text-foreground">{t("chat.skillApproval.checkBusiness", "请到业务系统核对")}</p>
        ) : null}
      </div>
    </div>
  );
});
