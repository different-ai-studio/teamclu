import { describe, expect, it } from "vitest";
import {
  contentTokenAttachmentUrls,
  humanMessageMetadataAttachments,
  outgoingAttachmentMeta,
  userMessageExtraAttachments,
} from "@/lib/attachments/user-message-attachments";

const HOST = "https://api.example.test/storage/v1/object/public/attachments";
const PHOTO_PATH = "team-1/sess-1/att-1/photo.jpg";
const PHOTO_URL = `${HOST}/${PHOTO_PATH}`;
const DOC_PATH = "team-1/sess-1/att-2/notes.pdf";
const DOC_URL = `${HOST}/${DOC_PATH}`;

function visible(content: string, metadataJson: string, protoUrls: string[] = []) {
  return userMessageExtraAttachments(
    content,
    humanMessageMetadataAttachments(metadataJson, protoUrls),
  );
}

describe("humanMessageMetadataAttachments", () => {
  it("reads iOS-shape metadata.attachments with no URLs", () => {
    const md = JSON.stringify({
      attachments: [
        { filename: "photo.jpg", mime: "image/jpeg", size: 1234, bucket_path: PHOTO_PATH },
      ],
    });
    const out = humanMessageMetadataAttachments(md);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      filename: "photo.jpg",
      bucketPath: PHOTO_PATH,
      isImage: true,
      url: "",
    });
  });

  it("reads iOS first-message shape (attachment_urls only)", () => {
    const md = JSON.stringify({ attachment_urls: [PHOTO_URL] });
    const out = humanMessageMetadataAttachments(md);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      filename: "photo.jpg",
      url: PHOTO_URL,
      bucketPath: PHOTO_PATH,
      isImage: true,
    });
  });

  it("merges Expo shape (both keys) into one entry per file", () => {
    const md = JSON.stringify({
      attachments: [
        { filename: "photo.jpg", mime: "image/jpeg", size: 10, bucket_path: PHOTO_PATH },
        { filename: "notes.pdf", mime: "application/pdf", size: 20, bucket_path: DOC_PATH },
      ],
      // Order deliberately differs from the rows.
      attachment_urls: [DOC_URL, PHOTO_URL],
    });
    const out = humanMessageMetadataAttachments(md);
    expect(out).toHaveLength(2);
    expect(out.find((a) => a.filename === "photo.jpg")).toMatchObject({
      url: PHOTO_URL,
      isImage: true,
    });
    expect(out.find((a) => a.filename === "notes.pdf")).toMatchObject({
      url: DOC_URL,
      isImage: false,
    });
  });

  it("de-duplicates the same URL from proto and metadata", () => {
    const md = JSON.stringify({ attachment_urls: [PHOTO_URL] });
    expect(humanMessageMetadataAttachments(md, [`${PHOTO_URL}?token=x`])).toHaveLength(1);
  });

  it("keeps URLs that no attachments row covers", () => {
    const md = JSON.stringify({
      attachments: [
        { filename: "photo.jpg", mime: "image/jpeg", size: 10, bucket_path: PHOTO_PATH },
      ],
      attachment_urls: [PHOTO_URL, DOC_URL],
    });
    const out = humanMessageMetadataAttachments(md);
    expect(out.map((a) => a.filename)).toEqual(["photo.jpg", "notes.pdf"]);
  });

  it("returns nothing for plain text messages and bad JSON", () => {
    expect(humanMessageMetadataAttachments(JSON.stringify({ mention_actor_ids: [] }))).toEqual([]);
    expect(humanMessageMetadataAttachments("{not json")).toEqual([]);
    expect(humanMessageMetadataAttachments("")).toEqual([]);
  });
});

describe("userMessageExtraAttachments", () => {
  it("shows a desktop token + attachment_urls file once (token wins)", () => {
    const content = `look\n\n[Image: photo.jpg] (url: ${PHOTO_URL})`;
    const md = JSON.stringify({
      attachment_urls: [PHOTO_URL],
      attachments: [
        { filename: "photo.jpg", mime: "image/jpeg", size: 10, bucket_path: PHOTO_PATH },
      ],
    });
    expect(visible(content, md)).toEqual([]);
  });

  it("matches a token URL to a metadata row by bucket path", () => {
    const content = `[Attachment: notes.pdf] (url: ${DOC_URL})`;
    const md = JSON.stringify({
      attachments: [
        { filename: "notes.pdf", mime: "application/pdf", size: 20, bucket_path: DOC_PATH },
      ],
    });
    expect(visible(content, md)).toEqual([]);
  });

  it("shows files for a message with empty content", () => {
    const md = JSON.stringify({
      attachments: [
        { filename: "photo.jpg", mime: "image/jpeg", size: 10, bucket_path: PHOTO_PATH },
      ],
    });
    const out = visible("", md);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ filename: "photo.jpg", isImage: true, bucketPath: PHOTO_PATH });
  });

  it("shows metadata files that tokens do not cover alongside text", () => {
    const content = `two files\n\n[Image: photo.jpg] (url: ${PHOTO_URL})`;
    const md = JSON.stringify({ attachment_urls: [PHOTO_URL, DOC_URL] });
    const out = visible(content, md);
    expect(out.map((a) => a.filename)).toEqual(["notes.pdf"]);
  });

  it("returns nothing without metadata attachments", () => {
    expect(userMessageExtraAttachments("hello", undefined)).toEqual([]);
  });
});

describe("contentTokenAttachmentUrls", () => {
  it("collects image and attachment token URLs, skipping local paths", () => {
    const content = [
      `[Image: photo.jpg] (url: ${PHOTO_URL})`,
      `[Attachment: notes.pdf] (url: ${DOC_URL})`,
      "[Attachment: local (1).txt] (path: /tmp/local (1).txt)",
    ].join("\n\n");
    expect(contentTokenAttachmentUrls(content)).toEqual([PHOTO_URL, DOC_URL]);
  });
});

describe("outgoingAttachmentMeta", () => {
  it("builds a metadata.attachments row from an uploaded file", () => {
    expect(
      outgoingAttachmentMeta({
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        size: 99,
        signedUrl: PHOTO_URL,
      }),
    ).toEqual({ filename: "photo.jpg", mime: "image/jpeg", size: 99, bucket_path: PHOTO_PATH });
  });

  it("skips files whose URL is not a public attachments URL", () => {
    expect(
      outgoingAttachmentMeta({
        fileName: "x.png",
        mimeType: "image/png",
        size: 1,
        signedUrl: "https://elsewhere.test/x.png",
      }),
    ).toBeNull();
  });
});
