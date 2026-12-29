import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileText, Presentation } from "lucide-react";
import {
  classifyOfficePreviewFailure,
  fetchPreviewBuffer,
  isRtfDocument,
  isZipPackage,
  type OfficePreviewFailure,
} from "@/lib/office-preview/detect";
import { extractOdpPages, extractOdtText } from "@/lib/office-preview/odf";
import { extractRtfText } from "@/lib/office-preview/rtf";
import { ViewerHeader, ViewerSpinner } from "./ViewerHeader";
import { OfficePreviewFallback } from "./OfficePreviewFallback";

type Kind = "rtf" | "odt" | "odp";

/** Readable text preview for RTF and OpenDocument files on platforms without Quick Look. */
export default function OfficeTextViewer({
  src,
  filePath,
  kind,
}: {
  src: string;
  filePath: string;
  kind: Kind;
}) {
  const { t } = useTranslation();
  const [pages, setPages] = useState<string[] | null>(null);
  const [reason, setReason] = useState<OfficePreviewFailure>("unsupported");
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPages(null);
    setDetail(null);
    (async () => {
      let bytes: Uint8Array | undefined;
      try {
        const buffer = await fetchPreviewBuffer(src);
        bytes = new Uint8Array(buffer);
        let next: string[];
        if (kind === "rtf") {
          if (!isRtfDocument(bytes)) throw new Error("Not an RTF document");
          const text = extractRtfText(new TextDecoder().decode(bytes));
          if (!text) throw new Error("OpenDocument text is empty");
          next = [text];
        } else {
          if (!isZipPackage(bytes)) throw new Error("Invalid ZIP package");
          next = kind === "odt" ? [await extractOdtText(buffer)] : (await extractOdpPages(buffer)).pages;
        }
        if (!cancelled) setPages(next);
      } catch (err) {
        if (cancelled) return;
        console.error("[OfficeTextViewer] Failed to render:", err);
        setReason(
          classifyOfficePreviewFailure(err, bytes, kind === "rtf" ? "rtf" : "zip"),
        );
        setDetail(err instanceof Error ? err.message : String(err));
        setPages([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src, kind]);

  const failed = pages !== null && pages.length === 0 && detail;
  const Icon = kind === "odp" ? Presentation : FileText;

  return (
    <div className="flex flex-col h-full" data-testid="office-text-viewer">
      <ViewerHeader icon={Icon} filePath={filePath} />
      <div className="flex-1 min-h-0 overflow-auto bg-muted/20">
        {pages === null && <ViewerSpinner />}
        {failed && <OfficePreviewFallback filePath={filePath} reason={reason} detail={detail} />}
        {pages && pages.length > 0 && (
          <div className="flex flex-col gap-4 p-6">
            {pages.map((page, index) => (
              <article key={index} className="rounded-lg border bg-paper p-4">
                {pages.length > 1 && (
                  <p className="mb-2 text-[11px] font-mono text-faint">
                    {t("app.officeSlide", { defaultValue: "Slide {{n}}", n: index + 1 })}
                  </p>
                )}
                <pre className="whitespace-pre-wrap font-sans text-[13.5px] leading-7 text-foreground">
                  {page}
                </pre>
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
