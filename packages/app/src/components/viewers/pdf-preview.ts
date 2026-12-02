/**
 * In-app PDF preview shared by 资料库 and the workspace file tab.
 *
 * Pages are painted with pdf.js (react-pdf), not the webview's built-in PDF
 * plugin. WebKit on macOS and Linux does not ship a plugin we can rely on, and
 * Windows WebView2's plugin is blocked by this app's CSP (`object-src 'none'`).
 * pdf.js runs in the same webview on all three.
 *
 * Only a few pages around the viewport are mounted. A canvas plus text and
 * annotation layers for every page of a long file exhausted the WebView2
 * renderer and quit the app.
 *
 * A library PDF is normally an `asset:` URL: pdf.js fetches it, with range
 * requests, instead of decoding the whole file on the UI thread. A
 * `data:application/pdf;base64,…` URL is still accepted.
 *
 * Refused, with a message in the viewer:
 * - password-protected files — we do not prompt; a password would have to be
 *   typed into the webview
 * - a reader error, including one that says the file is too large to open
 * - bytes that are not a PDF, or that pdf.js cannot parse (damaged files, and
 *   a few unusual encodings)
 *
 * JPEG 2000 and JBIG2 images need pdf.js's WASM decoders, which this package
 * does not serve. Those images may stay blank; the rest of the page still
 * opens when the file itself parses. Standard fonts that are not embedded fall
 * back to the system fonts the webview already has.
 */

export const PDF_PAGE_WINDOW_BEFORE = 1;
export const PDF_PAGE_WINDOW_AFTER = 3;

/** How many pages may be real `<Page>` mounts at once. */
export const PDF_PAGE_WINDOW_MAX =
  PDF_PAGE_WINDOW_BEFORE + PDF_PAGE_WINDOW_AFTER + 1;

export type PdfBlockReason =
  | "too-large"
  | "password"
  | "invalid"
  | "unreadable"
  | "empty";

export interface PdfFailure {
  reason: PdfBlockReason;
  /** Reader or parser text. Omitted for cases whose own message is enough. */
  detail?: string;
}

/**
 * Whether page `page` (1-based) is inside the mounted window.
 * The window is clamped to the document, so page 1 never asks for page 0 and
 * the last page never mounts past `numPages`.
 */
export function pdfPageIsMounted(
  page: number,
  current: number,
  numPages: number,
): boolean {
  if (numPages < 1 || page < 1 || page > numPages) return false;
  const start = Math.max(1, current - PDF_PAGE_WINDOW_BEFORE);
  const end = Math.min(numPages, current + PDF_PAGE_WINDOW_AFTER);
  return page >= start && page <= end;
}

/** `asset:` (and the http form Tauri uses on some platforms) or a remote URL. */
export function isPdfFetchUrl(content: string): boolean {
  return /^(asset:|https?:|tauri:)/i.test(content.trim());
}

/**
 * What the workspace reader handed the viewer, before pdf.js sees it.
 * A successful open is an `asset:` URL or `data:application/pdf;base64,…`.
 * Anything else is a failure the reader already reported, or not a PDF payload.
 */
export function inspectPdfContent(
  content: string,
): { ok: true; source: "data-url" | "url" } | PdfFailure {
  const text = content ?? "";
  if (!text.trim()) return { reason: "empty" };
  if (text.startsWith("Error loading file:")) {
    const detail = text.slice("Error loading file:".length).trim();
    if (/too large to open/i.test(detail)) return { reason: "too-large", detail };
    return { reason: "unreadable", detail: detail || undefined };
  }
  if (isPdfFetchUrl(text)) return { ok: true, source: "url" };
  const comma = text.indexOf(",");
  const meta = (comma === -1 ? text : text.slice(0, comma)).toLowerCase();
  if (!meta.startsWith("data:application/pdf") || !meta.includes(";base64") || comma === -1) {
    return { reason: "invalid" };
  }
  return { ok: true, source: "data-url" };
}

/**
 * One pass over what the reader returned: a URL pdf.js can fetch, bytes it
 * can open, or a reason to show instead.
 */
export function preparePdfContent(
  content: string,
): { bytes: Uint8Array } | { url: string } | PdfFailure {
  const inspected = inspectPdfContent(content);
  if (!("ok" in inspected)) return inspected;
  if (inspected.source === "url") return { url: content };
  const bytes = pdfBytesFromDataUrl(content);
  if (!bytes || bytes.length === 0) return { reason: "invalid" };
  return { bytes };
}

/** Decode a PDF data URL. Returns null when the base64 is not decodable. */
export function pdfBytesFromDataUrl(content: string): Uint8Array | null {
  const comma = content.indexOf(",");
  if (comma === -1) return null;
  try {
    const binary = atob(content.slice(comma + 1).replace(/\s/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
    return bytes;
  } catch {
    return null;
  }
}

/** Map a pdf.js load error onto a reason the viewer can say in words. */
export function classifyPdfLoadError(error: unknown): PdfFailure {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name: unknown }).name)
      : "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (name === "PasswordException" || /password/i.test(message)) {
    return { reason: "password" };
  }
  if (
    name === "InvalidPDFException" ||
    /invalid pdf/i.test(message) ||
    /missing pdf header/i.test(message) ||
    /unknown header/i.test(message)
  ) {
    return { reason: "invalid", detail: message || undefined };
  }
  return { reason: "unreadable", detail: message || undefined };
}
