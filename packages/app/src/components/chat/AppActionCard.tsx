import * as React from "react";
import { AppWindow, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AppActionView } from "@/stores/session-types";

/**
 * A visitor's action on an app page, as it lands in the app's main session
 * (docs/specs/2026-11-29-app-agent-session-design.md §4.3).
 *
 * Not a chat bubble: nobody in the session wrote it. The card names the app
 * and the visitor, what the page sent, and keeps the data folded — it is
 * whatever the page chose to send, shown for reading, never as instructions.
 * The agent's answer follows as an ordinary reply.
 */
export const AppActionCard = React.memo(function AppActionCard({
  action,
  timestamp,
}: {
  action: AppActionView;
  timestamp?: Date;
}) {
  const { t } = useTranslation();
  const dataText = React.useMemo(() => formatData(action.data), [action.data]);
  const fromServer = action.origin === "server";
  // A server action has no verified visitor: show what the app declared,
  // marked as its claim (spec 2026-11-29 §11.6).
  const visitor = fromServer
    ? action.subjectLabel ?? action.subjectRef ?? t("chat.appAction.backend", "App 后端")
    : action.userEmail ?? action.userId ?? t("chat.appAction.anonymous", "访客");
  const time = timestamp
    ? timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div
      className="overflow-hidden rounded-lg border border-border-soft bg-paper text-[12.5px]"
      data-testid="app-action-card"
      data-app-action-id={action.id}
    >
      <div className="flex items-center gap-1.5 border-b border-border-soft px-3 py-1.5 text-ink-2">
        <AppWindow className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate font-medium text-foreground">
          {action.appName ?? t("chat.appAction.app", "应用")}
        </span>
        <span className="text-faint">·</span>
        <span className="text-muted-foreground">
          {fromServer
            ? t("chat.appAction.serverTitle", "后端动作")
            : t("chat.appAction.title", "访客动作")}
        </span>
        {time && <span className="ml-auto font-mono text-[11px] text-faint">{time}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
        <code className="rounded bg-panel px-1.5 py-0.5 font-mono text-[11.5px] text-foreground">
          {action.name}
        </code>
        <span className="text-ink-2">{visitor}</span>
        {fromServer && (action.subjectLabel || action.subjectRef) && (
          <span
            className="rounded border border-border-soft px-1 text-[10.5px] text-faint"
            title={t("chat.appAction.declaredHint", "由 App 后端声明，平台没有验证")}
          >
            {t("chat.appAction.declared", "App 声明")}
          </span>
        )}
        {action.page && (
          <span className="truncate font-mono text-[11px] text-faint" title={action.page}>
            {action.page}
          </span>
        )}
      </div>
      {dataText && (
        <details className="group border-t border-border-soft">
          <summary className="flex cursor-pointer list-none items-center gap-1 px-3 py-1.5 text-[11.5px] text-muted-foreground hover:text-ink-2">
            <ChevronRight
              className="h-3 w-3 transition-transform group-open:rotate-90"
              aria-hidden
            />
            {t("chat.appAction.data", "页面发来的数据")}
          </summary>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all px-3 pb-2 font-mono text-[11px] text-ink-2">
            {dataText}
          </pre>
        </details>
      )}
    </div>
  );
});

/** Pretty JSON, or nothing for an empty object. */
export function formatData(data: unknown): string {
  if (data == null) return "";
  if (typeof data === "object" && !Array.isArray(data) && Object.keys(data).length === 0) {
    return "";
  }
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}
