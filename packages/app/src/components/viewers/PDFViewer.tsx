// Must run before pdf.js iterates a ReadableStream (text layer) — see the file.
import "@/lib/polyfills/readable-stream-async-iterator";
import { useState, useMemo, useCallback, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import "./pdfjs-runtime-polyfill";
import { Document, Page, pdfjs } from "react-pdf";
import pdfWorkerUrl from "./pdf.worker-entry?worker&url";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import {
  FileType,
  ZoomIn,
  ZoomOut,
  Loader2,
  ChevronUp,
  ChevronDown,
  AlertCircle,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  classifyPdfLoadError,
  pdfPageIsMounted,
  preparePdfContent,
  type PdfFailure,
} from "@/components/viewers/pdf-preview";

// The API comes from react-pdf's pdfjs-dist; the worker is our top-level one,
// bundled with the runtime polyfill (see pdf.worker-entry.ts). pdf.js compares
// the two versions with `!==` and throws on any difference, so the pnpm
// override must keep a single pdfjs-dist. `pdfjs-worker-version.test.ts`
// fails when they drift.
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// US-Letter-ish fallback until the first painted page reports its real size.
const DEFAULT_PAGE_WIDTH = 816;
const DEFAULT_PAGE_HEIGHT = 1056;

interface PDFViewerProps {
  content: string;
  filename: string;
  filePath: string;
  onClose?: () => void;
}

const FAILURE_MESSAGE: Record<PdfFailure["reason"], { key: string; fallback: string }> = {
  "too-large": {
    key: "app.pdfTooLarge",
    fallback: "This PDF is too large to open inside the app.",
  },
  password: {
    key: "app.pdfPassword",
    fallback: "This PDF is password-protected. TeamClu can't unlock it inside the app.",
  },
  invalid: {
    key: "app.pdfInvalid",
    fallback:
      "This file isn't a PDF the app can display. It may be damaged, or it uses an encoding the viewer doesn't support.",
  },
  unreadable: {
    key: "app.pdfUnreadable",
    fallback: "This PDF couldn't be opened inside the app.",
  },
  empty: {
    key: "app.pdfEmpty",
    fallback: "This PDF has nothing to display.",
  },
};

export default function PDFViewer({ content, filePath }: PDFViewerProps) {
  const { t } = useTranslation();
  const [numPages, setNumPages] = useState<number | null>(null);
  const [scale, setScale] = useState(1.0);
  const [loadFailure, setLoadFailure] = useState<PdfFailure | null>(null);
  const [pageErrors, setPageErrors] = useState<Record<number, string>>({});
  const containerRef = useRef<HTMLDivElement>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  // Measured CSS size of a painted page, used for off-window placeholders so
  // mounting and unmounting pages does not jump the scroll position. Most
  // library PDFs share one page size; the first paint sets it, zoom updates it.
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null);
  // 100% means "fit the pane's width": the viewer often sits in a narrow side
  // column, where an A4 page at its natural size runs off the right edge.
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  // Reset when the open file changes. Doing it during render (rather than in an
  // effect) keeps the previous document's pages from flashing under the new one.
  const [openedContent, setOpenedContent] = useState(content);
  if (content !== openedContent) {
    setOpenedContent(content);
    setNumPages(null);
    setLoadFailure(null);
    setPageErrors({});
    setCurrentPage(1);
    setPageSize(null);
  }

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth - 32; // py-4 gutter on both sides
      setFitWidth(width > 0 ? width : null);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Normally an `asset:` URL (see `loadPreviewContent` in stores/workspace):
  // pdf.js fetches it itself, with Range requests, off the UI thread. A data
  // URL is still accepted and decoded here. A reader error never reaches pdf.js.
  const prepared = useMemo(() => preparePdfContent(content), [content]);
  const contentFailure = "reason" in prepared ? prepared : null;
  const failure = contentFailure ?? loadFailure;

  const fileData = useMemo(() => {
    if ("bytes" in prepared) {
      // react-pdf copies this buffer before handing it to the worker, so the
      // transfer that detaches an ArrayBuffer does not ruin a later open.
      return { data: prepared.bytes };
    }
    if ("url" in prepared) return prepared.url;
    return null;
  }, [prepared]);

  const measurePage = useCallback((pageNumber: number) => {
    const canvas = pageRefs.current.get(pageNumber)?.querySelector("canvas");
    if (!canvas) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width < 1 || height < 1) return;
    setPageSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height },
    );
  }, []);

  const onDocumentLoadSuccess = useCallback(({ numPages: loaded }: { numPages: number }) => {
    if (!loaded) {
      setLoadFailure({ reason: "empty" });
      setNumPages(null);
      return;
    }
    setNumPages(loaded);
    setLoadFailure(null);
  }, []);

  const onDocumentLoadError = useCallback((error: Error) => {
    console.error("[PDFViewer] Failed to load PDF:", error);
    setLoadFailure((current) => current?.reason === "password" ? current : classifyPdfLoadError(error));
  }, []);

  // react-pdf's default calls window.prompt(). Cancel instead: pass an Error so
  // pdf.js rejects the load (a null password makes it ask again).
  const onPassword = useCallback((callback: (password: string | null) => void) => {
    setLoadFailure({ reason: "password" });
    // An Error rejects the load. Null would resolve and pdf.js would ask again.
    const cancelled = new Error("No password given");
    cancelled.name = "PasswordException";
    (callback as (password: string | Error | null) => void)(cancelled);
  }, []);

  const handleZoomIn = () => setScale((prev) => Math.min(prev + 0.25, 3.0));
  const handleZoomOut = () => setScale((prev) => Math.max(prev - 0.25, 0.5));

  const scrollToPage = useCallback(
    (page: number) => {
      if (page < 1 || (numPages && page > numPages)) return;
      const el = pageRefs.current.get(page);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        setCurrentPage(page);
      }
    },
    [numPages],
  );

  const handleScroll = useCallback(() => {
    const container = containerRef.current;
    if (!container || !numPages) return;

    const containerRect = container.getBoundingClientRect();
    const marker = containerRect.top + containerRect.height / 3;

    for (let i = 1; i <= numPages; i++) {
      const el = pageRefs.current.get(i);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top <= marker && rect.bottom > marker) {
        setCurrentPage(i);
        break;
      }
    }
  }, [numPages]);

  const openExternally = useCallback(async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(filePath);
    } catch (err) {
      console.error("[PDFViewer] Failed to open externally:", err);
    }
  }, [filePath]);

  return (
    <div className="flex flex-col h-full" data-testid="pdf-viewer">
      <div className="flex items-center h-10 px-3 border-b bg-muted/30 shrink-0 gap-3">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <FileType className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="text-xs text-muted-foreground truncate">{filePath}</span>
        </div>

        {numPages && !failure && (
          <div className="flex items-center gap-1 ml-auto">
            {numPages > 1 && (
              <div className="flex items-center gap-0.5 mr-2">
                <button
                  type="button"
                  className="p-1 rounded hover:bg-muted text-muted-foreground disabled:opacity-30"
                  onClick={() => scrollToPage(currentPage - 1)}
                  disabled={currentPage <= 1}
                  aria-label={t("app.pdfPrevPage", "Previous page")}
                >
                  <ChevronUp className="h-4 w-4" />
                </button>
                <span className="text-xs text-muted-foreground min-w-[4rem] text-center">
                  {currentPage} / {numPages}
                </span>
                <button
                  type="button"
                  className="p-1 rounded hover:bg-muted text-muted-foreground disabled:opacity-30"
                  onClick={() => scrollToPage(currentPage + 1)}
                  disabled={currentPage >= numPages}
                  aria-label={t("app.pdfNextPage", "Next page")}
                >
                  <ChevronDown className="h-4 w-4" />
                </button>
              </div>
            )}

            <button
              type="button"
              className="p-1.5 rounded hover:bg-muted text-muted-foreground"
              onClick={handleZoomOut}
              disabled={scale <= 0.5}
              aria-label={t("app.pdfZoomOut", "Zoom out")}
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <span className="text-xs text-muted-foreground w-10 text-center">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              className="p-1.5 rounded hover:bg-muted text-muted-foreground"
              onClick={handleZoomIn}
              disabled={scale >= 3.0}
              aria-label={t("app.pdfZoomIn", "Zoom in")}
            >
              <ZoomIn className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      <div
        ref={containerRef}
        className="flex-1 overflow-auto bg-muted/20"
        onScroll={handleScroll}
      >
        {failure ? (
          <PdfFailureView failure={failure} onOpenExternal={openExternally} />
        ) : (
          <Document
            file={fileData}
            suspense={false}
            onLoadSuccess={onDocumentLoadSuccess}
            onLoadError={onDocumentLoadError}
            onPassword={onPassword}
            loading={
              <div className="flex items-center justify-center h-full py-16">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            }
          >
            <div className="flex flex-col items-center py-4 gap-4">
              {numPages &&
                Array.from({ length: numPages }, (_, i) => i + 1).map((pageNumber) => {
                  const mounted = pdfPageIsMounted(pageNumber, currentPage, numPages);
                  const pageError = pageErrors[pageNumber];
                  return (
                    <div
                      key={pageNumber}
                      ref={(el) => {
                        if (el) pageRefs.current.set(pageNumber, el);
                        else pageRefs.current.delete(pageNumber);
                      }}
                      className="shadow-md bg-white"
                    >
                      {pageError ? (
                        <div
                          data-page-error={pageNumber}
                          className="flex items-center justify-center px-6 text-center text-xs text-muted-foreground"
                          style={{
                            width: pageSize?.width ?? fitWidth ?? DEFAULT_PAGE_WIDTH,
                            height: pageSize?.height ?? DEFAULT_PAGE_HEIGHT,
                          }}
                        >
                          {t("app.pdfPageFailed", "This page couldn't be drawn.")}
                        </div>
                      ) : mounted ? (
                        <Page
                          pageNumber={pageNumber}
                          width={fitWidth ?? undefined}
                          scale={scale}
                          canvasBackground="#ffffff"
                          onRenderSuccess={() => measurePage(pageNumber)}
                          onRenderError={(error) => {
                            console.error("[PDFViewer] Failed to draw page", pageNumber, error);
                            setPageErrors((prev) => ({ ...prev, [pageNumber]: error.message }));
                          }}
                          loading={
                            <div
                              className="flex items-center justify-center"
                              style={{
                                width: pageSize?.width ?? fitWidth ?? DEFAULT_PAGE_WIDTH,
                                height: pageSize?.height ?? DEFAULT_PAGE_HEIGHT,
                              }}
                            >
                              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                            </div>
                          }
                        />
                      ) : (
                        <div
                          data-placeholder-page={pageNumber}
                          className="flex items-center justify-center bg-white text-xs text-faint"
                          style={{
                            width: pageSize?.width ?? fitWidth ?? DEFAULT_PAGE_WIDTH,
                            height: pageSize?.height ?? DEFAULT_PAGE_HEIGHT,
                          }}
                        >
                          {pageNumber}
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          </Document>
        )}
      </div>
    </div>
  );
}

function PdfFailureView({
  failure,
  onOpenExternal,
}: {
  failure: PdfFailure;
  onOpenExternal: () => void;
}) {
  const { t } = useTranslation();
  const copy = FAILURE_MESSAGE[failure.reason];
  const showDetail = failure.detail && failure.reason !== "password";

  return (
    <div
      className="flex flex-col items-center justify-center h-full text-muted-foreground gap-3 px-6"
      data-pdf-block={failure.reason}
      role="alert"
    >
      <AlertCircle className="h-12 w-12 opacity-50 text-destructive" />
      <p className="text-sm font-medium text-foreground">
        {t("app.pdfLoadError", "Couldn't open this PDF")}
      </p>
      <p className="text-sm text-muted-foreground max-w-md text-center">
        {t(copy.key, copy.fallback)}
      </p>
      {showDetail && (
        <p className="text-xs text-muted-foreground/70 max-w-md text-center break-words">
          {failure.detail}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="gap-2 mt-1"
        data-testid="pdf-open-external"
        onClick={onOpenExternal}
      >
        <ExternalLink className="h-4 w-4" />
        {t("app.openWithExternalApp", "Open with default app")}
      </Button>
    </div>
  );
}
