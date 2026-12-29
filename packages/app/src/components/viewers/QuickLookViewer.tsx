import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Eye, FileType2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isMacPlatform } from "@/lib/platform";
import { readRootForPath } from "@/stores/workspace";
import { ViewerHeader, ViewerSpinner } from "./ViewerHeader";
import UnsupportedFileViewer from "./UnsupportedFileViewer";

/**
 * Keynote/Numbers/Pages, and on macOS also pptx / legacy Office / RTF /
 * OpenDocument: Quick Look remains the macOS path so existing preview
 * behaviour does not change. The pane shows Quick Look's first-page thumbnail,
 * and a button opens the system Quick Look panel for the whole document.
 * Elsewhere those Office formats use the in-app JS viewers; iWork files fall
 * back to "open with default app".
 */
export default function QuickLookViewer({
  filename,
  filePath,
}: {
  filename: string;
  filePath: string;
}) {
  const { t } = useTranslation();
  const supported = isMacPlatform();
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    setThumbnail(null);
    setFailed(false);
    (async () => {
      try {
        const workspacePath = readRootForPath(filePath);
        if (!workspacePath) throw new Error("No workspace path set");
        const { invoke } = await import("@tauri-apps/api/core");
        const base64 = await invoke<string>("quicklook_thumbnail", {
          workspacePath,
          path: filePath,
          size: 1600,
        });
        if (!cancelled) setThumbnail(`data:image/png;base64,${base64}`);
      } catch (err) {
        console.warn("[QuickLookViewer] No thumbnail:", err);
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [filePath, supported]);

  if (!supported || failed) {
    return <UnsupportedFileViewer filename={filename} filePath={filePath} />;
  }

  const openQuickLook = async () => {
    try {
      const workspacePath = readRootForPath(filePath);
      if (!workspacePath) return;
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("quicklook_open", { workspacePath, path: filePath });
    } catch (err) {
      console.error("[QuickLookViewer] Failed to open Quick Look:", err);
    }
  };

  return (
    <div className="flex flex-col h-full" data-testid="quicklook-viewer">
      <ViewerHeader icon={FileType2} filePath={filePath}>
        <Button variant="ghost" size="sm" className="h-7 gap-1.5 text-xs" onClick={openQuickLook}>
          <Eye className="h-3.5 w-3.5" />
          {t("app.quickLookFull", "View all pages")}
        </Button>
      </ViewerHeader>
      <div className="flex-1 min-h-0 overflow-auto bg-muted/20">
        {thumbnail ? (
          <div className="flex flex-col items-center gap-3 p-6">
            <img
              src={thumbnail}
              alt={filename}
              className="max-w-full shadow-md bg-white cursor-zoom-in"
              onClick={openQuickLook}
            />
            <p className="text-xs text-muted-foreground">
              {t(
                "app.quickLookFirstPageHint",
                "First page only — click to view the whole document in Quick Look.",
              )}
            </p>
          </div>
        ) : (
          <ViewerSpinner />
        )}
      </div>
    </div>
  );
}
