import { create } from "zustand";
import { composerDraftKey } from "@/stores/composer-draft-store";

/** Target for the next send's `replyToMessageId` (one per composer key). */
export type ComposerReplyTarget = {
  messageId: string;
  authorName: string;
  content: string;
};

interface ComposerReplyState {
  byKey: Record<string, ComposerReplyTarget | undefined>;
  get: (sessionId: string | null | undefined) => ComposerReplyTarget | null;
  set: (sessionId: string | null | undefined, target: ComposerReplyTarget) => void;
  clear: (sessionId: string | null | undefined) => void;
}

export const useComposerReplyStore = create<ComposerReplyState>((set, get) => ({
  byKey: {},
  get: (sessionId) => {
    const key = composerDraftKey(sessionId);
    return get().byKey[key] ?? null;
  },
  set: (sessionId, target) => {
    const key = composerDraftKey(sessionId);
    set((s) => ({ byKey: { ...s.byKey, [key]: target } }));
  },
  clear: (sessionId) => {
    const key = composerDraftKey(sessionId);
    set((s) => {
      if (!(key in s.byKey)) return s;
      const next = { ...s.byKey };
      delete next[key];
      return { byKey: next };
    });
  },
}));
