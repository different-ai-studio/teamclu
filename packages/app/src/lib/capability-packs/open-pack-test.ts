import { getKnownLocalDaemonActorId } from "@/lib/daemon/local-daemon-identity";
import { startPrefilledChat } from "@/lib/session/start-prefilled-chat";
import { composerDraftKey, useComposerDraftStore } from "@/stores/composer-draft-store";
import { useSessionSelectionStore } from "@/stores/session-selection-store";
import { useUIStore } from "@/stores/ui";
import { useWorkspaceStore } from "@/stores/workspace";
import { packTestTarget } from "./test-prompt";

/**
 * Put a capability-pack test into the composer and show the chat.
 * The message is not sent: the member reads it and presses send.
 */
export async function openCapabilityPackTest(prompt: string) {
  const target = packTestTarget({
    localAgentId: getKnownLocalDaemonActorId(),
    sessionId: useSessionSelectionStore.getState().activeSessionId,
    localAgentSeated: Boolean(useWorkspaceStore.getState().workspacePath?.trim()),
  });
  if (target.kind === "new-chat") return startPrefilledChat(prompt);
  useComposerDraftStore.getState().setText(composerDraftKey(target.sessionId), prompt);
  await useUIStore.getState().switchToSession(target.sessionId);
  useUIStore.getState().requestComposerFocus();
  return { ok: true as const };
}
