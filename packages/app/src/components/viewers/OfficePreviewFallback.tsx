import { useTranslation } from "react-i18next";
import { AlertCircle, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { OfficePreviewFailure } from "@/lib/office-preview/detect";
import { openWithDefaultApp } from "./ViewerHeader";

const FAILURE_COPY: Record<
  OfficePreviewFailure,
  { key: string; fallback: string }
> = {
  password: {
    key: "app.officePreviewPassword",
    fallback:
      "This file is password-protected. TeamClu can't unlock it inside the app.",
  },
  corrupt: {
    key: "app.officePreviewCorrupt",
    fallback:
      "This file couldn't be previewed. It may be damaged or use an unsupported encoding.",
  },
  empty: {
    key: "app.officePreviewEmpty",
    fallback: "This file has nothing to display.",
  },
  unsupported: {
    key: "app.officePreviewUnsupported",
    fallback: "This file couldn't be previewed inside the app.",
  },
};

export function OfficePreviewFallback({
  filePath,
  reason,
  detail,
}: {
  filePath: string;
  reason: OfficePreviewFailure;
  detail?: string | null;
}) {
  const { t } = useTranslation();
  const copy = FAILURE_COPY[reason];

  return (
    <div
      className="flex flex-col items-center justify-center h-full text-muted-foreground gap-3 px-6"
      data-testid="office-preview-fallback"
    >
      <AlertCircle className="h-12 w-12 opacity-50 text-destructive" />
      <p className="text-sm font-medium">{t("app.previewLoadError", "Failed to load preview")}</p>
      <p className="text-xs text-muted-foreground/80 max-w-md text-center">
        {t(copy.key, copy.fallback)}
      </p>
      {detail && (
        <p className="text-xs text-muted-foreground/70 max-w-md text-center break-all">{detail}</p>
      )}
      <Button
        variant="outline"
        size="sm"
        className="gap-2"
        onClick={() => void openWithDefaultApp(filePath)}
      >
        <ExternalLink className="h-4 w-4" />
        {t("app.openWithExternalApp", "Open with default app")}
      </Button>
    </div>
  );
}
