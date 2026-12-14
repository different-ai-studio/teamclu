import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearLocalAttachmentFiles,
  forgetLocalAttachmentFile,
  localAttachmentRegistry,
  localUriForAttachment,
  rememberLocalAttachmentFile,
  subscribeLocalAttachmentFiles,
} from "../features/sessions/local-attachment-files";

const PATH = "team-1/session-1/a.jpg";
const PUBLIC_URL = `https://oss.test/attachments/${PATH}`;
const LOCAL = "file:///cache/ImagePicker/a.jpg";

afterEach(() => clearLocalAttachmentFiles());

describe("localUriForAttachment", () => {
  it("prefers the file this device uploaded, by URL", () => {
    rememberLocalAttachmentFile({ path: PATH, publicUrl: PUBLIC_URL }, LOCAL);
    expect(localUriForAttachment(PUBLIC_URL, localAttachmentRegistry())).toBe(LOCAL);
  });

  it("matches the same object by bucket path, whatever URL names it", () => {
    rememberLocalAttachmentFile({ path: PATH, publicUrl: PUBLIC_URL }, LOCAL);
    const registry = localAttachmentRegistry();
    expect(localUriForAttachment(`${PUBLIC_URL}?x-oss-signature=1`, registry)).toBe(LOCAL);
    expect(localUriForAttachment("https://api.test/v1/attachments/team-1%2Fsession-1%2Fa.jpg", registry)).toBe(LOCAL);
  });

  it("loads the remote URL for a file it does not know", () => {
    rememberLocalAttachmentFile({ path: PATH, publicUrl: PUBLIC_URL }, LOCAL);
    expect(localUriForAttachment("https://oss.test/attachments/team-1/session-1/other.jpg", localAttachmentRegistry())).toBeNull();
    expect(localUriForAttachment("https://elsewhere.test/a.jpg", new Map())).toBeNull();
  });

  it("falls back to the remote URL once the local file is forgotten", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLocalAttachmentFiles(listener);
    rememberLocalAttachmentFile({ path: PATH, publicUrl: PUBLIC_URL }, LOCAL);
    forgetLocalAttachmentFile(LOCAL);
    expect(localUriForAttachment(PUBLIC_URL, localAttachmentRegistry())).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
