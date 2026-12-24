import { getCurrentWindow } from "@tauri-apps/api/window";
import { notificationService } from "@/lib/ui/notification-service";
import { canCurrentMemberActOnPermission } from "@/lib/teamclu/handle-acp-permission-request";
import {
  useV2StreamingStore,
  type AgentStreamEntry,
} from "@/stores/v2-streaming-store";

let generation = 0;
/** Request ids we already bounced or flashed for, while still unfocused. */
let latchedKey: string | null = null;
/** One attention change at a time, so a flash cannot land after its stop. */
let tail: Promise<void> = Promise.resolve();

function permissionKeyFrom(
  byKey: Record<string, AgentStreamEntry>,
): string {
  const ids: string[] = [];
  for (const entry of Object.values(byKey)) {
    for (const pending of Object.values(entry.pendingPermissionsByRequestId)) {
      const id = pending.requestId?.trim();
      if (!id || !canCurrentMemberActOnPermission(pending)) continue;
      ids.push(id);
    }
  }
  ids.sort();
  return ids.join("\n");
}

/** Sorted request ids this member can answer. Empty when nothing is waiting. */
export function actionablePermissionKey(): string {
  return permissionKeyFrom(useV2StreamingStore.getState().byKey);
}

/**
 * Flash or bounce while an approval is waiting and this window is not in
 * front. Coming back, or clearing the last approval, stops the Windows flash.
 */
export function syncPermissionAttention(): Promise<void> {
  const ticket = ++generation;
  const key = actionablePermissionKey();
  const run = tail.then(async () => {
    if (ticket !== generation) return;
    const focused = await notificationService.windowIsFocused();
    if (ticket !== generation) return;
    if (key && !focused) {
      if (latchedKey === key) return;
      latchedKey = key;
      await notificationService.requestApprovalAttention();
      return;
    }
    if (latchedKey === null) return;
    latchedKey = null;
    await notificationService.clearApprovalAttention();
  });
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Taskbar flash / Dock bounce for a pending approval on an unfocused window. */
export function installPermissionAttention(): () => void {
  const onChange = () => syncPermissionAttention();
  window.addEventListener("blur", onChange);
  window.addEventListener("focus", onChange);
  document.addEventListener("visibilitychange", onChange);

  let unlistenFocus: (() => void) | undefined;
  let cancelled = false;
  void getCurrentWindow()
    .onFocusChanged(onChange)
    .then((unlisten) => {
      if (cancelled) {
        unlisten();
        return;
      }
      unlistenFocus = unlisten;
    })
    .catch((err) => {
      console.warn("[notify-diag] approval-attention:focus-listen-failed", err);
    });

  const unsubscribe = useV2StreamingStore.subscribe((state, prev) => {
    if (permissionKeyFrom(state.byKey) === permissionKeyFrom(prev.byKey)) return;
    onChange();
  });

  onChange();

  return () => {
    cancelled = true;
    generation += 1;
    latchedKey = null;
    window.removeEventListener("blur", onChange);
    window.removeEventListener("focus", onChange);
    document.removeEventListener("visibilitychange", onChange);
    unlistenFocus?.();
    unsubscribe();
  };
}

/** Test hook. */
export function resetPermissionAttentionForTests(): void {
  generation += 1;
  latchedKey = null;
  tail = Promise.resolve();
}
