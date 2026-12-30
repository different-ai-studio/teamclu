import { AlertCircle, Check, Clock, Loader2, RotateCcw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  cancelPendingAttachmentUpload,
  retryPendingAttachmentUpload,
} from "@/lib/attachments/optimistic-upload";
import { formatAttachmentBytes } from "@/lib/attachments/composer-attachment";
import {
  summarizePendingUpload,
  usePendingAttachmentUploadStore,
  type PendingAttachmentItem,
} from "@/stores/pending-attachment-upload-store";
import { cn } from "@/lib/utils";

function PendingAttachmentChip({
  item,
  surface,
}: {
  item: PendingAttachmentItem;
  surface: "self" | "other";
}) {
  const { t } = useTranslation();
  const sizeLabel = formatAttachmentBytes(item.size);
  const titleParts = [item.fileName];
  if (sizeLabel) titleParts.push(sizeLabel);
  if (item.error) titleParts.push(item.error);

  const statusText =
    item.status === "uploaded"
      ? t("chat.attachment.uploadedShort", "已上传")
      : item.status === "failed"
        ? t("chat.attachment.uploadFailedShort", "失败")
        : item.status === "queued"
          ? t("chat.attachment.uploadQueuedShort", "排队")
          : `${item.percent}%`;

  const showProgressBar = item.status === "uploading" || item.status === "queued";

  return (
    <div
      className={cn(
        "relative flex flex-col overflow-hidden rounded-[7px] border w-[210px] max-w-full shrink-0",
        surface === "self"
          ? "border-foreground/14 bg-paper/90 text-foreground shadow-[inset_0_1px_0_0_rgba(255,255,255,0.35)] dark:border-white/22 dark:bg-white/[0.08] dark:shadow-none"
          : "border-border bg-panel/80 text-ink-2",
        item.status === "failed" && "border-destructive/45",
      )}
      title={titleParts.join(" · ")}
      data-testid="pending-upload-item"
      data-upload-status={item.status}
    >
      <div className="flex items-center gap-1.5 min-h-7 px-2 py-1 text-xs">
        {item.isImage && item.previewUrl ? (
          <img
            src={item.previewUrl}
            alt={item.fileName}
            className={cn(
              "size-5 shrink-0 rounded-[4px] object-cover border border-border/60",
              item.status !== "uploaded" && "opacity-75",
            )}
          />
        ) : item.status === "uploading" ? (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
        ) : item.status === "uploaded" ? (
          <Check className="h-3 w-3 shrink-0 text-[#2eb872]" />
        ) : item.status === "failed" ? (
          <AlertCircle className="h-3 w-3 shrink-0 text-destructive" />
        ) : (
          <Clock className="h-3 w-3 shrink-0 text-faint" />
        )}
        <span className="block flex-1 min-w-0 truncate font-medium leading-tight text-left">
          {item.fileName}
        </span>
        <span
          className={cn(
            "font-mono text-[10.5px] shrink-0 tabular-nums",
            item.status === "failed"
              ? "text-destructive"
              : item.status === "uploaded"
                ? "text-muted-foreground"
                : "text-faint",
          )}
        >
          {statusText}
        </span>
      </div>
      {showProgressBar ? (
        <div
          className="h-[2px] w-full bg-foreground/10 dark:bg-white/15"
          role="progressbar"
          aria-valuenow={item.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={item.fileName}
        >
          <div
            className="h-full bg-foreground/55 dark:bg-white/70 transition-[width] duration-150"
            style={{ width: `${Math.max(item.status === "uploading" ? 4 : 0, item.percent)}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Renders live attachment upload progress, cancel, and retry controls inside an
 * optimistic user message bubble while cloud files are uploading.
 */
export function PendingAttachmentUploadSection({
  messageId,
  surface,
  hasTextContent = false,
}: {
  messageId: string;
  surface: "self" | "other";
  hasTextContent?: boolean;
}) {
  const { t } = useTranslation();
  const entry = usePendingAttachmentUploadStore((s) => s.byMessageId[messageId]);
  if (!entry || entry.items.length === 0) return null;

  const { totalCount, completedCount, overallPercent } = summarizePendingUpload(entry);
  const summaryLabel =
    totalCount > 1
      ? t("chat.attachment.uploadingProgressCount", "上传中 {{done}}/{{total}} · {{percent}}%", {
          done: completedCount,
          total: totalCount,
          percent: overallPercent,
        })
      : t("chat.attachment.uploadingProgressSingle", "上传中 {{percent}}%", {
          percent: overallPercent,
        });

  return (
    <div
      className={cn("flex flex-col gap-1.5", hasTextContent && "mt-1.5")}
      data-testid="pending-upload-section"
      data-upload-state={entry.status}
    >
      <div className="flex flex-wrap gap-1.5">
        {entry.items.map((item) => (
          <PendingAttachmentChip key={item.id} item={item} surface={surface} />
        ))}
      </div>
      <div className="flex items-center justify-between gap-2 text-[11px] leading-tight">
        {entry.status === "failed" ? (
          <span
            className="truncate text-destructive"
            title={entry.error}
            data-testid="pending-upload-error"
          >
            {entry.error || t("chat.attachment.uploadFailedShort", "上传失败")}
          </span>
        ) : (
          <span
            className="font-mono text-muted-foreground tabular-nums"
            data-testid="pending-upload-summary"
          >
            {summaryLabel}
          </span>
        )}
        <div className="flex items-center gap-1.5 shrink-0">
          {entry.status === "failed" ? (
            <button
              type="button"
              onClick={() => retryPendingAttachmentUpload(messageId)}
              className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-paper/80 px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-selected/50 transition-colors cursor-pointer"
              data-testid="pending-upload-retry"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("common.retry", "重试")}</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => cancelPendingAttachmentUpload(messageId)}
            className="inline-flex items-center gap-0.5 rounded-[5px] px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-foreground/[0.06] transition-colors cursor-pointer"
            data-testid="pending-upload-cancel"
          >
            <X className="h-3 w-3" />
            <span>{t("common.cancel", "取消")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
