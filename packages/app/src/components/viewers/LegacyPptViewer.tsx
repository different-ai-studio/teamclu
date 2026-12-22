import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight, Presentation } from "lucide-react";
import {
  classifyOfficePreviewFailure,
  fetchPreviewBuffer,
  isOleCompoundFile,
  type OfficePreviewFailure,
} from "@/lib/office-preview/detect";
import { sanitizeRenderedDocx } from "./DocxViewer";
import { ViewerHeader, ViewerSpinner } from "./ViewerHeader";
import { OfficePreviewFallback } from "./OfficePreviewFallback";

/** Legacy PowerPoint (.ppt) rendered as SVG slides. macOS keeps Quick Look. */
export default function LegacyPptViewer({ src, filePath }: { src: string; filePath: string }) {
  const { t } = useTranslation();
  const [slides, setSlides] = useState<Array<{ html: string; css: string }> | null>(null);
  const [active, setActive] = useState(0);
  const [reason, setReason] = useState<OfficePreviewFailure>("unsupported");
  const [detail, setDetail] = useState<string | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSlides(null);
    setActive(0);
    setDetail(null);
    (async () => {
      let bytes: Uint8Array | undefined;
      try {
        const buffer = await fetchPreviewBuffer(src);
        bytes = new Uint8Array(buffer);
        if (!isOleCompoundFile(bytes)) throw new Error("Not a Compound File Binary document");
        const { parsePpt, renderSlide } = await import("@file-viewer/ppt");
        const model = parsePpt(bytes);
        if (!model.slides.length) throw new Error("Presentation has no slides");
        const rendered = model.slides.map((_, index) => renderSlide(model, index));
        if (!cancelled) setSlides(rendered);
      } catch (err) {
        if (cancelled) return;
        console.error("[LegacyPptViewer] Failed to render:", err);
        setReason(classifyOfficePreviewFailure(err, bytes, "ole"));
        setDetail(err instanceof Error ? err.message : String(err));
        setSlides([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  useEffect(() => {
    if (!host || !slides?.[active]) return;
    host.replaceChildren();
    const style = document.createElement("style");
    style.textContent = slides[active].css;
    const root = document.createElement("div");
    root.innerHTML = slides[active].html;
    host.append(style, root);
    sanitizeRenderedDocx(host);
  }, [host, slides, active]);

  const failed = slides !== null && slides.length === 0 && detail;

  return (
    <div className="flex flex-col h-full" data-testid="legacy-ppt-viewer">
      <ViewerHeader icon={Presentation} filePath={filePath}>
        {slides && slides.length > 1 && (
          <>
            <button
              className="p-1.5 rounded hover:bg-muted text-muted-foreground disabled:opacity-30"
              onClick={() => setActive((n) => Math.max(0, n - 1))}
              disabled={active <= 0}
              title={t("app.officePrevSlide", "Previous slide")}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-xs text-muted-foreground w-16 text-center font-mono">
              {active + 1} / {slides.length}
            </span>
            <button
              className="p-1.5 rounded hover:bg-muted text-muted-foreground disabled:opacity-30"
              onClick={() => setActive((n) => Math.min(slides.length - 1, n + 1))}
              disabled={active >= slides.length - 1}
              title={t("app.officeNextSlide", "Next slide")}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </>
        )}
      </ViewerHeader>
      <div className="relative flex-1 min-h-0 overflow-auto bg-muted/20">
        {slides === null && <ViewerSpinner />}
        {failed && <OfficePreviewFallback filePath={filePath} reason={reason} detail={detail} />}
        {slides && slides.length > 0 && (
          <div ref={setHost} className="flex justify-center p-4" data-testid="legacy-ppt-slide" />
        )}
      </div>
    </div>
  );
}
