import { describe, expect, it } from "vitest";
import {
  PDF_PAGE_WINDOW_MAX,
  classifyPdfLoadError,
  inspectPdfContent,
  pdfBytesFromDataUrl,
  pdfPageIsMounted,
  preparePdfContent,
} from "@/components/viewers/pdf-preview";

function dataUrl(bytes: number[]): string {
  const binary = String.fromCharCode(...bytes);
  return `data:application/pdf;base64,${btoa(binary)}`;
}

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34];

describe("pdf page window", () => {
  it("mounts at most a bounded window, clamped to the document", () => {
    expect(PDF_PAGE_WINDOW_MAX).toBeLessThanOrEqual(5);

    const mountedOnFirst = [1, 2, 3, 4, 5, 100].filter((page) =>
      pdfPageIsMounted(page, 1, 100),
    );
    expect(mountedOnFirst).toEqual([1, 2, 3, 4]);

    const mountedInMiddle = [48, 49, 50, 51, 52, 53, 54].filter((page) =>
      pdfPageIsMounted(page, 50, 100),
    );
    expect(mountedInMiddle).toEqual([49, 50, 51, 52, 53]);
    expect(mountedInMiddle.length).toBeLessThanOrEqual(PDF_PAGE_WINDOW_MAX);

    const mountedOnLast = [97, 98, 99, 100, 101].filter((page) =>
      pdfPageIsMounted(page, 100, 100),
    );
    expect(mountedOnLast).toEqual([99, 100]);
  });
});

describe("inspectPdfContent", () => {
  it("accepts a PDF data URL from the workspace reader", () => {
    const url = dataUrl(PDF_HEADER);
    expect(inspectPdfContent(url)).toEqual({ ok: true, source: "data-url" });
    expect(Array.from(pdfBytesFromDataUrl(url)!)).toEqual(PDF_HEADER);
    expect(preparePdfContent(url)).toEqual({ bytes: new Uint8Array(PDF_HEADER) });
  });

  it("treats the reader's too-large error as its own reason", () => {
    const content =
      "Error loading file: Error: File '/docs/合同.pdf' is too large to open (30000000 bytes; limit is 26214400 bytes)";
    expect(inspectPdfContent(content)).toEqual({
      reason: "too-large",
      detail:
        "Error: File '/docs/合同.pdf' is too large to open (30000000 bytes; limit is 26214400 bytes)",
    });
  });

  it("keeps other reader failures, and rejects payloads that are not a PDF data URL", () => {
    expect(inspectPdfContent("Error loading file: Error: Failed to read binary file '/docs/a.pdf': denied")).toMatchObject({
      reason: "unreadable",
    });
    expect(inspectPdfContent("")).toEqual({ reason: "empty" });
    expect(inspectPdfContent("data:text/plain;base64,JVBERi0=")).toEqual({ reason: "invalid" });
    expect(inspectPdfContent("data:application/pdf,not-base64")).toEqual({ reason: "invalid" });
    expect(preparePdfContent("data:application/pdf;base64,@@@")).toEqual({ reason: "invalid" });
  });

  it("passes an asset URL through for pdf.js to fetch", () => {
    const url = "asset://localhost/%2Fdocs%2F%E5%90%88%E5%90%8C.pdf?v=3";
    expect(inspectPdfContent(url)).toEqual({ ok: true, source: "url" });
    expect(preparePdfContent(url)).toEqual({ url });
  });
});

describe("classifyPdfLoadError", () => {
  it("maps password, damaged, and unexpected parser failures", () => {
    const password = new Error("No password given");
    password.name = "PasswordException";
    expect(classifyPdfLoadError(password)).toEqual({ reason: "password" });

    const invalid = new Error("Invalid PDF structure.");
    invalid.name = "InvalidPDFException";
    expect(classifyPdfLoadError(invalid)).toEqual({
      reason: "invalid",
      detail: "Invalid PDF structure.",
    });

    expect(classifyPdfLoadError(new Error("Setting up fake worker failed"))).toEqual({
      reason: "unreadable",
      detail: "Setting up fake worker failed",
    });
  });
});
