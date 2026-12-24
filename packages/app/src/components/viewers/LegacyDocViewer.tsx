import { useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import {
  classifyOfficePreviewFailure,
  fetchPreviewBuffer,
  isOleCompoundFile,
  type OfficePreviewFailure,
} from "@/lib/office-preview/detect";
import { sanitizeRenderedDocx } from "./DocxViewer";
import { ViewerHeader, ViewerSpinner, openWithDefaultApp } from "./ViewerHeader";
import { OfficePreviewFallback } from "./OfficePreviewFallback";

/** Legacy Word (.doc) rendered read-only. macOS keeps Quick Look. */
export default function LegacyDocViewer({ src, filePath }: { src: string; filePath: string }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [reason, setReason] = useState<OfficePreviewFailure>("unsupported");
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    (async () => {
      let bytes: Uint8Array | undefined;
      try {
        const buffer = await fetchPreviewBuffer(src);
        bytes = new Uint8Array(buffer);
        if (!isOleCompoundFile(bytes)) throw new Error("Not a Compound File Binary document");
        const { parseMsDoc, renderMsDoc } = await import("@file-viewer/doc");
        const parsed = parseMsDoc(buffer);
        if (parsed.meta.fib.fEncrypted) {
          throw new Error("Encrypted .doc files are not supported yet");
        }
        const rendered = renderMsDoc(parsed, {
          externalLinkPolicy: "block",
          externalResourcePolicy: "block",
        });
        if (cancelled || !bodyRef.current) return;
        bodyRef.current.replaceChildren();
        const style = document.createElement("style");
        style.textContent = rendered.css;
        const root = document.createElement("div");
        root.className = "msdoc-root";
        root.innerHTML = rendered.html;
        bodyRef.current.append(style, root);
        sanitizeRenderedDocx(bodyRef.current);
        setState("ready");
      } catch (err) {
        if (cancelled) return;
        console.error("[LegacyDocViewer] Failed to render:", err);
        setReason(classifyOfficePreviewFailure(err, bytes, "ole"));
        setDetail(err instanceof Error ? err.message : String(err));
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  const handleClick = (event: React.MouseEvent) => {
    const anchor = (event.target as HTMLElement).closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (href.startsWith("#")) return;
    event.preventDefault();
    if (/^(https?:|mailto:)/i.test(href)) void openWithDefaultApp(href);
  };

  return (
    <div className="flex flex-col h-full" data-testid="legacy-doc-viewer">
      <ViewerHeader icon={FileText} filePath={filePath} />
      <div className="relative flex-1 min-h-0 overflow-auto bg-muted/20">
        {state === "loading" && (
          <div className="absolute inset-0">
            <ViewerSpinner />
          </div>
        )}
        {state === "error" && (
          <OfficePreviewFallback filePath={filePath} reason={reason} detail={detail} />
        )}
        <div
          ref={bodyRef}
          onClick={handleClick}
          className="p-4"
          style={{ display: state === "error" ? "none" : undefined }}
        />
      </div>
    </div>
  );
}
