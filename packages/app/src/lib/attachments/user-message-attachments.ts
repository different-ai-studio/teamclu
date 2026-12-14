/**
 * Files on a human (non-agent_reply) chat message.
 *
 * Every client writes a picture into message metadata: `metadata.attachments`
 * (`{filename, mime, size, bucket_path}`) and/or `metadata.attachment_urls`
 * (public object URLs). Desktop additionally writes an `[Image: …] (url: …)` /
 * `[Attachment: …] (url: …)` token into `content` for older clients. The
 * bubble renders the tokens inline, so this module returns only the metadata
 * files that no token already shows — each file appears once.
 *
 * Identity of a file: its `bucket_path` (relative to the `attachments`
 * bucket), or the path derived from a public URL, or else the URL itself.
 */
import {
  agentReplyAttachmentsFromMessageFields,
  type AgentReplyAttachment,
} from "@/lib/attachments/agent-reply-attachments";
import { isImageFileName } from "@/lib/attachments/attachment-constants";
import {
  normalizeAttachmentUrl,
  parseStoragePathFromAttachmentUrl,
} from "@/lib/attachments/session-attachment-token";
import { parseAttachmentTokenAt } from "@/lib/messages/attachment-message-token";

/** Structured attachment row written to `metadata.attachments`. */
export interface OutgoingAttachmentMeta {
  filename: string;
  mime: string;
  size: number;
  bucket_path: string;
}

function storagePathOf(url: string | undefined): string | undefined {
  if (!url?.trim()) return undefined;
  return parseStoragePathFromAttachmentUrl(url) ?? undefined;
}

/** Keys that identify one stored file; two items sharing any key are the same file. */
export function attachmentIdentityKeys(item: {
  url?: string;
  bucketPath?: string;
}): string[] {
  const keys: string[] = [];
  const path = item.bucketPath?.trim() || storagePathOf(item.url);
  if (path) keys.push(`path:${path}`);
  const url = item.url?.trim();
  if (url) keys.push(`url:${normalizeAttachmentUrl(url)}`);
  return keys;
}

/** Remote URLs carried by `[Image: …] (url: …)` and `[Attachment: …] (url: …)` tokens. */
export function contentTokenAttachmentUrls(content: string): string[] {
  const urls: string[] = [];
  const imageRe = /\[Image: [^\]]+\]\s*\(url:\s*([^)\s]*)\)/g;
  for (const match of content.matchAll(imageRe)) {
    const url = match[1]?.trim();
    if (url && /^https?:\/\//.test(url)) urls.push(url);
  }
  let idx = content.indexOf("[Attachment:");
  while (idx !== -1) {
    const parsed = parseAttachmentTokenAt(content, idx);
    if (parsed?.info.remoteUrl) urls.push(parsed.info.remoteUrl);
    idx = content.indexOf("[Attachment:", parsed ? parsed.end : idx + 1);
  }
  return urls;
}

function parseMetadataUrls(metadataJson: string): string[] {
  if (!metadataJson?.trim()) return [];
  try {
    const md = JSON.parse(metadataJson) as Record<string, unknown>;
    const raw = md.attachment_urls;
    if (!Array.isArray(raw)) return [];
    return raw.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
  } catch {
    return [];
  }
}

function filenameFromUrl(url: string): string {
  const last = normalizeAttachmentUrl(url).split("/").pop() ?? "";
  try {
    return decodeURIComponent(last) || "attachment";
  } catch {
    return last || "attachment";
  }
}

/**
 * All files in a human message's metadata (`attachments` rows plus any
 * `attachment_urls` / proto `attachment_urls` not already covered by a row),
 * de-duplicated.
 */
export function humanMessageMetadataAttachments(
  metadataJson: string,
  protoAttachmentUrls: string[] = [],
): AgentReplyAttachment[] {
  const allUrls = [...protoAttachmentUrls, ...parseMetadataUrls(metadataJson)]
    .map((u) => normalizeAttachmentUrl(u.trim()))
    .filter(Boolean);
  const base = agentReplyAttachmentsFromMessageFields(metadataJson, allUrls);

  // Rows were paired with URLs by index; a row whose bucket_path disagrees
  // with its paired URL gets the URL that matches its path instead (or none,
  // and is fetched by bucket path).
  const rows = base.map((item) => {
    if (!item.bucketPath) return { ...item, bucketPath: storagePathOf(item.url) };
    if (storagePathOf(item.url) === item.bucketPath) return item;
    const match = allUrls.find((u) => storagePathOf(u) === item.bucketPath);
    return { ...item, url: match ?? (storagePathOf(item.url) ? "" : item.url) };
  });

  const out: AgentReplyAttachment[] = [];
  const seen = new Set<string>();
  const push = (item: AgentReplyAttachment) => {
    const keys = attachmentIdentityKeys(item);
    if (keys.length === 0 || keys.some((k) => seen.has(k))) return;
    for (const k of keys) seen.add(k);
    out.push(item);
  };
  for (const item of rows) push(item);
  for (const url of allUrls) {
    const filename = filenameFromUrl(url);
    push({
      filename,
      mime: "",
      size: 0,
      url,
      bucketPath: storagePathOf(url),
      isImage: isImageFileName(filename),
    });
  }
  return out;
}

/**
 * Metadata files that the message's content tokens do not already show.
 * The bubble renders these after the parsed content.
 */
export function userMessageExtraAttachments(
  content: string,
  metadataAttachments: AgentReplyAttachment[] | undefined,
): AgentReplyAttachment[] {
  if (!metadataAttachments?.length) return [];
  const shown = new Set<string>();
  for (const url of contentTokenAttachmentUrls(content)) {
    for (const k of attachmentIdentityKeys({ url })) shown.add(k);
  }
  return metadataAttachments.filter(
    (item) => !attachmentIdentityKeys(item).some((k) => shown.has(k)),
  );
}

/** `metadata.attachments` row for a file this client uploaded. */
export function outgoingAttachmentMeta(uploaded: {
  fileName: string;
  mimeType: string;
  size: number;
  signedUrl: string;
}): OutgoingAttachmentMeta | null {
  const bucketPath = storagePathOf(uploaded.signedUrl);
  if (!bucketPath) return null;
  return {
    filename: uploaded.fileName,
    mime: uploaded.mimeType,
    size: uploaded.size,
    bucket_path: bucketPath,
  };
}
