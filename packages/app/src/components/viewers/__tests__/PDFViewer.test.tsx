/**
 * The documents library opens a PDF in this viewer. Two things have to hold:
 * a long file only paints a few pages (painting every page crashed WebView2),
 * and a file we cannot paint says why instead of failing silently or prompting
 * for a password.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import React from "react";

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn() }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: unknown) => (typeof fallback === "string" ? fallback : _key),
  }),
}));

vi.mock("@tauri-apps/plugin-shell", () => ({
  open: (...args: unknown[]) => openExternal(...args),
}));

type Mode = "ok" | "password" | "invalid" | "page-error";
let mode: Mode = "ok";

vi.mock("react-pdf", () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: ({
    onLoadSuccess,
    onLoadError,
    onPassword,
    children,
  }: {
    onLoadSuccess?: (arg: { numPages: number }) => void;
    onLoadError?: (error: Error) => void;
    onPassword?: (callback: (password: string | null) => void, reason: number) => void;
    children: React.ReactNode;
  }) => {
    React.useEffect(() => {
      if (mode === "password") {
        if (onPassword) onPassword(() => {}, 1);
        else window.prompt("Enter the password to open this PDF file.");
        return;
      }
      if (mode === "invalid") {
        const error = new Error("Invalid PDF structure.");
        error.name = "InvalidPDFException";
        onLoadError?.(error);
        return;
      }
      onLoadSuccess?.({ numPages: 100 });
      // The load callbacks are the fixture for this mount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return React.createElement("div", { "data-testid": "pdf-document" }, children);
  },
  Page: ({
    pageNumber,
    onRenderSuccess,
    onRenderError,
  }: {
    pageNumber: number;
    onRenderSuccess?: () => void;
    onRenderError?: (error: Error) => void;
  }) => {
    React.useEffect(() => {
      if (mode === "page-error" && pageNumber === 1) {
        onRenderError?.(new Error("canvas failed"));
        return;
      }
      onRenderSuccess?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return React.createElement(
      "div",
      { "data-testid": `pdf-page-${pageNumber}` },
      `page ${pageNumber}`,
    );
  },
}));

const CONTENT = "data:application/pdf;base64,JVBERi0xLjQK";

async function renderViewer(content = CONTENT, filePath = "/docs/big.pdf") {
  const { default: PDFViewer } = await import("@/components/viewers/PDFViewer");
  return render(
    React.createElement(PDFViewer, {
      content,
      filename: "big.pdf",
      filePath,
    }),
  );
}

beforeEach(() => {
  mode = "ok";
  openExternal.mockReset();
  vi.spyOn(window, "prompt").mockReturnValue(null);
});

describe("PDFViewer page window", () => {
  it("mounts only the pages near the viewport, not all 100", async () => {
    await renderViewer();
    await waitFor(() => expect(screen.getByTestId("pdf-page-1")).toBeTruthy());

    expect(screen.getByTestId("pdf-page-4")).toBeTruthy();
    expect(screen.queryByTestId("pdf-page-5")).toBeNull();
    expect(screen.queryByTestId("pdf-page-100")).toBeNull();
    expect(document.querySelector('[data-placeholder-page="5"]')).toBeTruthy();
    expect(document.querySelector('[data-placeholder-page="100"]')).toBeTruthy();

    const mounted = document.querySelectorAll('[data-testid^="pdf-page-"]');
    expect(mounted.length).toBeLessThanOrEqual(5);
  });

  it("moves the window when the next page is requested", async () => {
    await renderViewer();
    await waitFor(() => expect(screen.getByTestId("pdf-page-1")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));

    await waitFor(() => expect(screen.getByTestId("pdf-page-5")).toBeTruthy());
    expect(screen.getByText("2 / 100")).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="pdf-page-"]').length).toBeLessThanOrEqual(5);
  });
});

describe("PDFViewer failures", () => {
  it("says a password-protected PDF cannot be opened, and does not prompt", async () => {
    mode = "password";
    await renderViewer();

    expect(await screen.findByText(/password-protected/i)).toBeTruthy();
    expect(screen.getByTestId("pdf-viewer").querySelector("[data-pdf-block]")?.getAttribute("data-pdf-block")).toBe(
      "password",
    );
    expect(window.prompt).not.toHaveBeenCalled();
    expect(screen.queryByTestId("pdf-document")).toBeNull();
  });

  it("says when the file is not a PDF pdf.js can parse", async () => {
    mode = "invalid";
    await renderViewer();

    expect(await screen.findByText(/isn't a PDF the app can display/i)).toBeTruthy();
    expect(screen.getByText("Invalid PDF structure.")).toBeTruthy();
  });

  it("says when the reader rejected the file as too large, and can hand it to another app", async () => {
    await renderViewer(
      "Error loading file: Error: File '/docs/big.pdf' is too large to open (30000000 bytes; limit is 26214400 bytes)",
      "/docs/big.pdf",
    );

    expect(await screen.findByText(/too large to open inside the app/i)).toBeTruthy();
    expect(screen.getByText(/30000000 bytes/)).toBeTruthy();
    expect(screen.queryByTestId("pdf-document")).toBeNull();

    fireEvent.click(screen.getByTestId("pdf-open-external"));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("/docs/big.pdf"));
  });

  it("keeps the rest of the document when one page cannot be drawn", async () => {
    mode = "page-error";
    await renderViewer();
    await waitFor(() =>
      expect(document.querySelector('[data-page-error="1"]')?.textContent).toContain(
        "couldn't be drawn",
      ),
    );
    expect(screen.queryByTestId("pdf-page-1")).toBeNull();
  });
});
