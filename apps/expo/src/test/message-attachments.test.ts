import { describe, expect, it } from "vitest";

import {
  attachmentMetadata,
  attachmentsFromMessage,
  attachmentTokensIn,
  bucketPathFromAttachmentUrl,
  stripAttachmentTokens,
  withTokenAttachments,
} from "../features/sessions/message-attachments";
import { mapMessageRecord } from "../features/sessions/session-types";

const PUBLIC_URL =
  "https://supabase.example.test/storage/v1/object/public/attachments/team-1/session-1/a.png";

describe("bucketPathFromAttachmentUrl", () => {
  it("reads the path after the bucket segment of storage and OSS URLs", () => {
    expect(bucketPathFromAttachmentUrl(PUBLIC_URL)).toBe("team-1/session-1/a.png");
    expect(bucketPathFromAttachmentUrl("https://oss.test/attachments/attachments/t/s/b.jpg?x=1")).toBe("t/s/b.jpg");
    expect(bucketPathFromAttachmentUrl("https://elsewhere.test/a.png")).toBeNull();
  });
});

describe("attachmentMetadata", () => {
  it("writes the iOS refs and the desktop URL list", () => {
    expect(attachmentMetadata([
      { url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png", size: 42 },
    ])).toEqual({
      attachments: [{ filename: "a.png", mime: "image/png", size: 42, bucket_path: "team-1/session-1/a.png" }],
      attachment_urls: [PUBLIC_URL],
    });
  });

  it("adds nothing for a message without files", () => {
    expect(attachmentMetadata(undefined)).toEqual({});
    expect(attachmentMetadata([])).toEqual({});
  });
});

describe("attachmentsFromMessage", () => {
  it("round-trips what Expo writes", () => {
    const metadata = attachmentMetadata([
      { url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png", size: 42 },
    ]);
    expect(attachmentsFromMessage(metadata, null, "https://api.test")).toEqual([
      { url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png", size: 42 },
    ]);
  });

  it("serves an iOS upload, known only by its bucket path, through the Cloud API", () => {
    const metadata = {
      attachments: [{ filename: "IMG.jpg", mime: "image/jpeg", size: 7, bucket_path: "t/s/u/IMG.jpg" }],
    };
    expect(attachmentsFromMessage(metadata, null, "https://api.test/")).toEqual([
      { url: "https://api.test/v1/attachments/t%2Fs%2Fu%2FIMG.jpg", path: "t/s/u/IMG.jpg", mime: "image/jpeg", size: 7 },
    ]);
    expect(attachmentsFromMessage(metadata, null, null)).toBeUndefined();
  });

  it("reads a desktop message's URL list", () => {
    expect(attachmentsFromMessage({ attachment_urls: [PUBLIC_URL] }, null, null)).toEqual([
      { url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png" },
    ]);
  });

  it("falls back to an already-mapped list (local cache rows)", () => {
    expect(attachmentsFromMessage(null, [{ url: "https://x.test/a.png", mime: "image/png" }], null)).toEqual([
      { url: "https://x.test/a.png", path: undefined, mime: "image/png", size: null },
    ]);
  });

  it("is what a history row maps to", () => {
    const message = mapMessageRecord({
      id: "m1", team_id: "t", session_id: "s", turn_id: null, sender_actor_id: "a",
      reply_to_message_id: null, kind: "text", content: "", model: null, created_at: "",
      metadata: { mention_actor_ids: [], attachment_urls: [PUBLIC_URL] },
    });
    expect(message.attachments?.[0]?.url).toBe(PUBLIC_URL);
  });
});

const SIGNED_URL =
  "https://supabase.example.test/storage/v1/object/sign/attachments/team-1/session-1/a.png?token=abc";

describe("attachment tokens in content", () => {
  it("reads image and file tokens, tolerating whitespace before (url:", () => {
    expect(attachmentTokensIn(`look\n[Image: a.png] (url: ${PUBLIC_URL})\n[Attachment: doc.pdf]\n(url: https://x.test/doc.pdf)`)).toEqual([
      { isImage: true, name: "a.png", url: PUBLIC_URL },
      { isImage: false, name: "doc.pdf", url: "https://x.test/doc.pdf" },
    ]);
    expect(attachmentTokensIn("[Image: a.png] (path: team/a.png)")).toEqual([]);
  });

  it("strips tokens from the shown body and keeps the text", () => {
    expect(stripAttachmentTokens(`what is this?\n[Image: a.png] (url: ${PUBLIC_URL})`)).toBe("what is this?");
    expect(stripAttachmentTokens(`[Image: a.png]  (url: ${PUBLIC_URL})\n[Image: b.png](url: https://x.test/b.png)`)).toBe("");
    expect(stripAttachmentTokens(`one\n\n[Image: a.png] (url: ${PUBLIC_URL})\n\ntwo`)).toBe("one\n\ntwo");
  });

  it("leaves a body without tokens alone, hard breaks included", () => {
    expect(stripAttachmentTokens("  line one  \nline two ")).toBe("line one  \nline two");
    expect(stripAttachmentTokens(null)).toBe("");
  });

  it("adds a token's file when no metadata names it", () => {
    expect(withTokenAttachments(undefined, `[Image: a.png] (url: ${PUBLIC_URL})`)).toEqual([
      { url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png" },
    ]);
    expect(withTokenAttachments([], "[Image: photo] (url: https://x.test/p)")).toEqual([
      { url: "https://x.test/p", path: undefined, mime: "image/*" },
    ]);
  });

  it("shows each file once, matched by URL or bucket path", () => {
    const fromMetadata = [{ url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png" }];
    expect(withTokenAttachments(fromMetadata, `[Image: a.png] (url: ${PUBLIC_URL})`)).toEqual(fromMetadata);
    // A signed URL for the same object is the same file.
    expect(withTokenAttachments(fromMetadata, `[Image: a.png] (url: ${SIGNED_URL})`)).toEqual(fromMetadata);
    // An iOS ref served through the Cloud API, same bucket path.
    const viaApi = [{ url: "https://api.test/v1/attachments/team-1%2Fsession-1%2Fa.png", path: "team-1/session-1/a.png" }];
    expect(withTokenAttachments(viaApi, `[Image: a.png] (url: ${PUBLIC_URL})`)).toEqual(viaApi);
    // The same token twice.
    expect(withTokenAttachments(undefined, `[Image: a.png] (url: ${PUBLIC_URL})\n[Image: a.png] (url: ${PUBLIC_URL})`)).toHaveLength(1);
  });

  it("maps a desktop row with metadata and a token to one picture", () => {
    const message = mapMessageRecord({
      id: "m1", team_id: "t", session_id: "s", turn_id: null, sender_actor_id: "a",
      reply_to_message_id: null, kind: "text", content: `hi\n[Image: a.png] (url: ${PUBLIC_URL})`, model: null, created_at: "",
      metadata: { attachment_urls: [PUBLIC_URL] },
    });
    expect(message.attachments).toEqual([{ url: PUBLIC_URL, path: "team-1/session-1/a.png", mime: "image/png" }]);
  });

  it("maps an older desktop row with only a token to its picture", () => {
    const message = mapMessageRecord({
      id: "m1", team_id: "t", session_id: "s", turn_id: null, sender_actor_id: "a",
      reply_to_message_id: null, kind: "text", content: `[Image: a.png] (url: ${PUBLIC_URL})`, model: null, created_at: "",
      metadata: {},
    });
    expect(message.attachments?.map((a) => a.url)).toEqual([PUBLIC_URL]);
  });

  it("does not read tokens out of an agent reply", () => {
    const message = mapMessageRecord({
      id: "m1", team_id: "t", session_id: "s", turn_id: null, sender_actor_id: "a",
      reply_to_message_id: null, kind: "agent_reply", content: `[Image: a.png] (url: ${PUBLIC_URL})`, model: null, created_at: "",
      metadata: {},
    });
    expect(message.attachments).toBeUndefined();
  });
});
