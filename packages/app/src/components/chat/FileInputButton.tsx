import * as React from "react";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { capabilities } from "@/lib/config/platform";
import { readDesktopPathsAsFiles } from "@/lib/workspace/read-desktop-files";
import { exceedsNonImageLimit } from "@/lib/attachments/attachment-constants";
import type { LocalPathAttachment } from "@/lib/attachments/composer-attachment";

export type FileInputButtonHandle = {
  openPicker: () => void;
};

interface FileInputButtonProps {
  /** Selected or pasted files ready for cloud upload. */
  onFilesSelected: (files: File[]) => void;
  /** Non-image files over 20MB. They stay on disk. */
  onLocalPaths?: (items: LocalPathAttachment[]) => void;
  /** When false, only the hidden picker is rendered. */
  showTrigger?: boolean;
}

export const FileInputButton = React.forwardRef<FileInputButtonHandle, FileInputButtonProps>(
  function FileInputButton({ onFilesSelected, onLocalPaths, showTrigger = true }, ref) {
    const inputRef = React.useRef<HTMLInputElement>(null);
    const { t } = useTranslation();

    const rejectOversize = React.useCallback(async (names: string[]) => {
      if (names.length === 0) return;
      const { toast } = await import("sonner");
      toast.error(
        names.length === 1
          ? t("chat.attachmentTooLarge", '"{{name}}" exceeds the 20MB limit', { name: names[0] })
          : t("chat.attachmentsTooLarge", "{{count}} files exceed the 20MB limit", { count: names.length }),
      );
    }, [t]);

    const handleClick = React.useCallback(async () => {
      if (!capabilities.tauriInvoke) {
        inputRef.current?.click();
        return;
      }

      try {
        const { safeOpenDialog } = await import("@/lib/workspace/safe-open-dialog");
        const selected = await safeOpenDialog({
          multiple: true,
          title: t("chat.selectFiles", "Select files"),
        });
        if (!selected) return;
        const paths = Array.isArray(selected) ? selected : [selected];
        if (paths.length === 0) return;

        const { files, local, failed } = await readDesktopPathsAsFiles(paths);
        if (local.length > 0) onLocalPaths?.(local);
        if (failed.length > 0) {
          const { toast } = await import("sonner");
          toast.error(
            failed.length === 1
              ? t("chat.attachmentReadFailed", 'Could not read "{{name}}"', { name: failed[0] })
              : t("chat.attachmentsReadFailed", "Could not read {{count}} files", {
                  count: failed.length,
                }),
          );
        }
        if (files.length > 0) onFilesSelected(files);
      } catch (error) {
        console.error("[FileInput] Failed to open file dialog:", error);
      }
    }, [onFilesSelected, onLocalPaths, t]);

    React.useImperativeHandle(ref, () => ({
      openPicker: () => {
        void handleClick();
      },
    }), [handleClick]);

    const handleBrowserChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const list = e.target.files;
      if (!list || list.length === 0) return;
      const all = Array.from(list);
      const accepted = all.filter((f) => !exceedsNonImageLimit(f));
      const oversize = all.filter((f) => exceedsNonImageLimit(f)).map((f) => f.name);
      if (oversize.length > 0) void rejectOversize(oversize);
      if (accepted.length > 0) onFilesSelected(accepted);
      e.target.value = "";
    };

    return (
      <>
        {showTrigger ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={() => void handleClick()}
            aria-label={t("chat.attachFiles", "Attach files")}
          >
            <Plus className="h-4 w-4" />
          </Button>
        ) : null}
        {!capabilities.tauriInvoke ? (
          <input
            ref={inputRef}
            type="file"
            multiple
            className="hidden"
            data-testid="file-input-browser"
            onChange={handleBrowserChange}
          />
        ) : null}
      </>
    );
  },
);
