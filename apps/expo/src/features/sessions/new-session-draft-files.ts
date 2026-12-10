/**
 * A file picked on the device but not uploaded yet: the home bar's plus sheet
 * picks before any session exists, so the upload waits until New Session has
 * created one (`startSessionWithAgents`).
 */
export type LocalAttachmentFile = {
  uri: string;
  mime?: string;
};

/**
 * Hand-off from the plus sheet (a form-sheet route) to New Session (a modal
 * route). Process-local, like `pending-attachments`: a draft does not survive
 * an app restart. New Session copies it into state with `peek` (a state
 * initializer may run twice in development) and then `clear`s it in an effect.
 */
let draft: LocalAttachmentFile[] = [];

export function setNewSessionDraftFiles(files: ReadonlyArray<LocalAttachmentFile>): void {
  draft = [...files];
}

export function peekNewSessionDraftFiles(): LocalAttachmentFile[] {
  return [...draft];
}

export function clearNewSessionDraftFiles(): void {
  draft = [];
}
