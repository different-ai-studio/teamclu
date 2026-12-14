import { getCurrentWindow } from "@tauri-apps/api/window";
import i18n from "@/lib/i18n";
import { notificationService } from "@/lib/ui/notification-service";
import { wasPermissionRecentlyResolved } from "@/lib/teamclu/handle-session-event-permission-resolved";
import type { StreamingPermissionRequest } from "@/stores/v2-streaming-store";
import { useV2StreamingStore } from "@/stores/v2-streaming-store";
import { useCurrentTeamStore } from "@/stores/current-team";
import { useSessionSelectionStore } from "@/stores/session-selection-store";

const osNotifiedRequestIds = new Set<string>();
/** Toast body cap. Longer commands keep the start and an ellipsis. */
const COMMAND_MAX = 80;

function requesterActorIdFromRequest(request: StreamingPermissionRequest): string {
  return (
    request.requesterActorId?.trim() ||
    request.params?.requester_actor_id?.trim() ||
    ""
  );
}

/** Interactive Allow/Deny when legacy (empty) or current member is requester. */
export function canCurrentMemberActOnPermission(
  request: StreamingPermissionRequest,
  currentMemberId = useCurrentTeamStore.getState().currentMember?.id ?? null,
): boolean {
  const requester = requesterActorIdFromRequest(request);
  if (!requester) return true; // legacy daemon
  const me = currentMemberId?.trim();
  return Boolean(me) && me === requester;
}

function clipCommand(value: string): string {
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (trimmed.length <= COMMAND_MAX) return trimmed;
  return `${trimmed.slice(0, COMMAND_MAX - 1)}…`;
}

function permissionCommand(request: StreamingPermissionRequest): string {
  const command = request.description?.trim() || request.toolName?.trim() || "";
  return clipCommand(command) || i18n.t("chat.permissionNotify.fallbackTool");
}

async function focusSession(sessionId: string): Promise<void> {
  try {
    await useSessionSelectionStore.getState().setActiveSession(sessionId);
    const appWindow = getCurrentWindow();
    await appWindow.setFocus();
    await appWindow.unminimize();
  } catch (err) {
    console.warn("[notify-diag] acp-permission:click-focus-failed", err);
  }
}

function sendOsBanner(
  sessionId: string,
  requestId: string,
  title: string,
  body: string,
  seen: Set<string>,
  logEvent: string,
): void {
  if (!requestId || seen.has(requestId)) return;
  console.info(logEvent, { sessionId, requestId, title });
  void notificationService
    .send(
      "action_required",
      title,
      body,
      sessionId,
      () => {
        void focusSession(sessionId);
      },
    )
    .then((result) => {
      if (result === "sent") seen.add(requestId);
    })
    .catch((err) => {
      console.warn(`${logEvent}-failed`, err);
    });
}

function sendAcpPermissionOsBanner(
  sessionId: string,
  request: StreamingPermissionRequest,
): void {
  const requestId = request.requestId?.trim() ?? "";
  sendOsBanner(
    sessionId,
    requestId,
    i18n.t("chat.permissionNotify.waitingTitle"),
    permissionCommand(request),
    osNotifiedRequestIds,
    "[notify-diag] acp-permission:os-notify",
  );
}

export async function handleAcpPermissionRequest(args: {
  sessionId: string;
  agentActorId: string;
  request: StreamingPermissionRequest;
}): Promise<void> {
  const requestId = args.request.requestId?.trim() ?? "";
  console.info("[notify-diag] acp-permission:received", {
    sessionId: args.sessionId,
    agentActorId: args.agentActorId,
    requestId,
    toolName: args.request.toolName ?? null,
  });

  if (!requestId) {
    console.warn("[notify-diag] acp-permission:skipped", { reason: "empty_request_id" });
    console.warn("[permission] empty requestId, ignoring permissionRequest");
    return;
  }

  if (wasPermissionRecentlyResolved(requestId)) {
    console.info("[notify-diag] acp-permission:skipped", { reason: "recently_resolved", requestId });
    return;
  }

  const store = useV2StreamingStore.getState();
  const normalized: StreamingPermissionRequest = {
    ...args.request,
    requestId,
    requesterActorId:
      args.request.requesterActorId?.trim() ||
      args.request.params?.requester_actor_id?.trim() ||
      undefined,
  };

  const writePending = (notifyOs: boolean) => {
    console.info("[notify-diag] acp-permission:pending-stored", {
      sessionId: args.sessionId,
      agentActorId: args.agentActorId,
      requestId,
      osNotifyWired: notifyOs,
    });
    store.setPermissionRequest(args.sessionId, args.agentActorId, normalized);
    if (notifyOs) {
      sendAcpPermissionOsBanner(args.sessionId, normalized);
    }
  };

  const canAct = canCurrentMemberActOnPermission(normalized);

  // Bystander with stamped requester: still store pending for waiting banner,
  // but never show interactive controls (UI filters separately).
  if (!canAct) {
    console.info("[notify-diag] acp-permission:skipped", {
      reason: "bystander",
      requestId,
      requesterActorId: requesterActorIdFromRequest(normalized) || null,
    });
    writePending(false);
    return;
  }

  writePending(true);
}

/** Test helper */
export function resetAcpPermissionInFlightForTests(): void {
  osNotifiedRequestIds.clear();
}
