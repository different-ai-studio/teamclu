import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, FileText, ZoomIn, ZoomOut } from "lucide-react";
import { ViewerHeader, ViewerSpinner, openWithDefaultApp } from "./ViewerHeader";

const SAFE_LINK = /^(https?:|mailto:|#)/i;

/**
 * Strip whatever a crafted document could use to run code in the app origin,
 * which holds every IPC command (withGlobalTauri). docx-preview builds DOM
 * nodes rather than parsing HTML, so this is belt and braces on top of
 * `renderAltChunks: false` — the one path where it does put document-supplied
 * HTML into an unsandboxed same-origin iframe.
 */
export function sanitizeRenderedDocx(root: ParentNode): void {
  root
    .querySelectorAll("script, iframe, object, embed, frame, frameset, form, base, meta, link")
    .forEach((el) => el.remove());
  root.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) el.removeAttribute(attr.name);
      const value = attr.value.trim();
      const isImageData = /^(blob:|data:image\/)/i.test(value);
      if (name === "href" || name === "xlink:href") {
        // SVG <image> points at the extracted picture the same way <img> does.
        const ok = SAFE_LINK.test(value) || (el.localName === "image" && isImageData);
        if (!ok) el.removeAttribute(attr.name);
      }
      if (name === "src" && !isImageData) {
        el.removeAttribute(attr.name);
      }
    }
  });
}

/** Word (.docx) rendered read-only by docx-preview, from an `asset:` URL. */
export default function DocxViewer({ src, filePath }: { src: string; filePath: string }) {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const styleRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [scale, setScale] = useState(1);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    (async () => {
      try {
        const [{ renderAsync }, response] = await Promise.all([
          import("docx-preview"),
          fetch(src),
        ]);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (cancelled || !bodyRef.current || !styleRef.current) return;
        await renderAsync(buffer, bodyRef.current, styleRef.current, {
          inWrapper: true,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          renderAltChunks: false,
          renderComments: false,
          renderChanges: false,
          experimental: false,
        });
        if (cancelled) return;
        sanitizeRenderedDocx(bodyRef.current);
        // docx-preview paints its wrapper solid gray with 30px padding; let
        // the pane's own background show and keep the pages closer together.
        const wrapper = bodyRef.current.querySelector<HTMLElement>(".docx-wrapper");
        if (wrapper) {
          wrapper.style.background = "transparent";
          wrapper.style.padding = "16px";
        }
        setState("ready");
      } catch (err) {
        if (cancelled) return;
        console.error("[DocxViewer] Failed to render:", err);
        setError(err instanceof Error ? err.message : String(err));
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  // A link inside the page would navigate the whole app window; send web
  // links to the browser and swallow everything else.
  const handleClick = (event: React.MouseEvent) => {
    const anchor = (event.target as HTMLElement).closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (href.startsWith("#")) return;
    event.preventDefault();
    if (/^(https?:|mailto:)/i.test(href)) void openWithDefaultApp(href);
  };

  return (
    <div className="flex flex-col h-full" data-testid="docx-viewer">
      <ViewerHeader icon={FileText} filePath={filePath}>
        <button
          className="p-1.5 rounded hover:bg-muted text-muted-foreground disabled:opacity-30"
          onClick={() => setScale((s) => Math.max(0.5, +(s - 0.1).toFixed(2)))}
          disabled={scale <= 0.5}
        >
          <ZoomOut className="h-4 w-4" />
        </button>
        <span className="text-xs text-muted-foreground w-10 text-center">
          {Math.round(scale * 100)}%
        </span>
        <button
          className="p-1.5 rounded hover:bg-muted text-muted-foreground disabled:opacity-30"
          onClick={() => setScale((s) => Math.min(2, +(s + 0.1).toFixed(2)))}
          disabled={scale >= 2}
        >
          <ZoomIn className="h-4 w-4" />
        </button>
      </ViewerHeader>
      <div className="relative flex-1 min-h-0 overflow-auto bg-muted/20">
        {state === "loading" && (
          <div className="absolute inset-0">
            <ViewerSpinner />
          </div>
        )}
        {state === "error" && (
          <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-3">
            <AlertCircle className="h-12 w-12 opacity-50 text-destructive" />
            <p className="text-sm font-medium">
              {t("app.previewLoadError", "Failed to load preview")}
            </p>
            {error && (
              <p className="text-xs text-muted-foreground/70 max-w-md text-center">{error}</p>
            )}
          </div>
        )}
        <div ref={styleRef} />
        <div
          ref={bodyRef}
          onClick={handleClick}
          style={{
            zoom: scale,
            display: state === "error" ? "none" : undefined,
          }}
        />
      </div>
    </div>
  );
}
