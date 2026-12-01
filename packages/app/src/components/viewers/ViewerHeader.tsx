import type { ComponentType, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, Loader2 } from "lucide-react";
import { useWorkspaceStore } from "@/stores/workspace";
import { relativePathUnder } from "@/lib/fs-path";

/** Hand a file to the OS default application. */
export async function openWithDefaultApp(filePath: string): Promise<void> {
  try {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(filePath);
  } catch (err) {
    console.error("[viewer] Failed to open externally:", err);
  }
}

/** The 40px bar every read-only viewer starts with: icon, path, actions. */
export function ViewerHeader({
  icon: Icon,
  filePath,
  children,
  showOpenExternal = true,
}: {
  icon: ComponentType<{ className?: string }>;
  filePath: string;
  children?: ReactNode;
  showOpenExternal?: boolean;
}) {
  const { t } = useTranslation();
  const workspacePath = useWorkspaceStore((s) => s.workspacePath);
  const displayPath =
    (workspacePath && relativePathUnder(filePath, workspacePath)) || filePath;

  return (
    <div className="flex items-center h-10 px-3 border-b bg-muted/30 shrink-0 gap-3">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
        <span className="text-xs text-muted-foreground truncate">{displayPath}</span>
      </div>
      <div className="flex items-center gap-1 ml-auto">
        {children}
        {showOpenExternal && (
          <button
            className="p-1.5 rounded hover:bg-muted text-muted-foreground"
            onClick={() => void openWithDefaultApp(filePath)}
            title={t("app.openWithExternalApp", "Open with default app")}
          >
            <ExternalLink className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}

export function ViewerSpinner() {
  return (
    <div className="flex items-center justify-center h-full">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
    </div>
  );
}
