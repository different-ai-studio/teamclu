import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Presentation } from "lucide-react";
import {
  classifyOfficePreviewFailure,
  fetchPreviewBuffer,
  isOleCompoundFile,
  isZipPackage,
  type OfficePreviewFailure,
} from "@/lib/office-preview/detect";
import { extractPptxSlideTexts } from "@/lib/office-preview/pptx-text";
import { sanitizeRenderedDocx } from "./DocxViewer";
import { ViewerHeader, ViewerSpinner } from "./ViewerHeader";
import { OfficePreviewFallback } from "./OfficePreviewFallback";

type ViewerState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "text"; slides: string[] }
  | { status: "error"; reason: OfficePreviewFailure; detail: string | null };

/** PowerPoint (.pptx) rendered in-app. Used on Windows and Linux; macOS keeps Quick Look. */
export default function PptxViewer({ src, filePath }: { src: string; filePath: string }) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<ViewerState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | undefined;
    setState({ status: "loading" });

    (async () => {
      let bytes: Uint8Array | undefined;
      let buffer: ArrayBuffer | undefined;
      try {
        buffer = await fetchPreviewBuffer(src);
        bytes = new Uint8Array(buffer);
        if (isOleCompoundFile(bytes)) {
          throw Object.assign(new Error("Encrypted Office package"), { name: "PasswordError" });
        }
        if (!isZipPackage(bytes)) throw new Error("Invalid PPTX package");
        if (!hostRef.current) return;

        const [{ PptxViewer: Engine }] = await Promise.all([
          import("@file-viewer/pptx"),
          import("@file-viewer/pptx/styles.css"),
        ]);
        if (cancelled || !hostRef.current) return;
        hostRef.current.replaceChildren();
        const viewer = await Engine.open(buffer, hostRef.current, {
          fitMode: "contain",
          zoomPercent: 100,
          externalLinkPolicy: "block",
          mediaProcess: false,
          workerFactory: () =>
            new Worker(new URL("@file-viewer/pptx/worker/pptx.worker.js", import.meta.url), {
              type: "module",
            }),
        });
        destroy = () => viewer.destroy();
        await viewer.ready;
        if (cancelled) return;
        sanitizeRenderedDocx(hostRef.current);
        setState({ status: "ready" });
      } catch (err) {
        if (cancelled) return;
        console.error("[PptxViewer] Failed to render:", err);
        try {
          if (buffer && bytes && isZipPackage(bytes)) {
            const slides = await extractPptxSlideTexts(buffer);
            if (!cancelled && slides.some((slide) => slide.trim())) {
              setState({ status: "text", slides });
              return;
            }
          }
        } catch (fallbackErr) {
          console.warn("[PptxViewer] Text fallback failed:", fallbackErr);
        }
        if (cancelled) return;
        setState({
          status: "error",
          reason: classifyOfficePreviewFailure(err, bytes, "zip"),
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [src]);

  return (
    <div className="flex flex-col h-full" data-testid="pptx-viewer">
      <ViewerHeader icon={Presentation} filePath={filePath} />
      <div className="relative flex-1 min-h-0 overflow-auto bg-muted/20">
        {state.status === "loading" && (
          <div className="absolute inset-0">
            <ViewerSpinner />
          </div>
        )}
        {state.status === "error" && (
          <OfficePreviewFallback filePath={filePath} reason={state.reason} detail={state.detail} />
        )}
        {state.status === "text" && (
          <div className="flex flex-col gap-4 p-6" data-testid="pptx-text-fallback">
            <p className="text-xs text-muted-foreground">
              {t(
                "app.officePreviewTextFallback",
                "Showing extracted text because the slide layout could not be drawn.",
              )}
            </p>
            {state.slides.map((slide, index) => (
              <article key={index} className="rounded-lg border bg-paper p-4">
                <p className="mb-2 text-[11px] font-mono text-faint">
                  {t("app.officeSlide", { defaultValue: "Slide {{n}}", n: index + 1 })}
                </p>
                <pre className="whitespace-pre-wrap font-sans text-[13px] leading-6 text-foreground">
                  {slide || t("app.officePreviewEmpty", "This file has nothing to display.")}
                </pre>
              </article>
            ))}
          </div>
        )}
        <div
          ref={hostRef}
          className="h-full min-h-[24rem] w-full"
          style={{ display: state.status === "ready" || state.status === "loading" ? undefined : "none" }}
        />
      </div>
    </div>
  );
}
