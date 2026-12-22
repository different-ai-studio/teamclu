import * as React from "react"
import { useTranslation } from "react-i18next"
import { ChevronLeft, Command, File, Paperclip, Users } from "lucide-react"
import { cn } from "@/lib/utils"

export type ComposerPlusAction = "upload" | "mention" | "file" | "command"

interface ComposerPlusMenuProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (action: ComposerPlusAction) => void
  showMention?: boolean
}

const ITEMS: Array<{
  id: ComposerPlusAction
  icon: typeof Paperclip
  labelKey: string
  fallback: string
  hint?: string
}> = [
  { id: "upload", icon: Paperclip, labelKey: "chat.composerPlus.upload", fallback: "Upload local files" },
  { id: "mention", icon: Users, labelKey: "chat.composerPlus.mention", fallback: "Mention people or agents", hint: "@" },
  { id: "file", icon: File, labelKey: "chat.composerPlus.file", fallback: "Reference a file", hint: "#" },
  { id: "command", icon: Command, labelKey: "chat.composerPlus.command", fallback: "Skills or commands", hint: "/" },
]

export function useComposerPopoverOutsideClose(
  open: boolean,
  rootRef: React.RefObject<HTMLElement | null>,
  onClose: () => void,
) {
  React.useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target)) return
      if (target instanceof Element && target.closest("[data-composer-plus-trigger]")) return
      onClose()
    }
    document.addEventListener("mousedown", onMouseDown)
    return () => document.removeEventListener("mousedown", onMouseDown)
  }, [open, rootRef, onClose])
}

export function ComposerPopoverBackButton({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      className="inline-flex h-4 w-4 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
      aria-label={t("chat.composerPlus.back", "Back")}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onBack}
    >
      <ChevronLeft className="h-3.5 w-3.5" />
    </button>
  )
}

export function ComposerPlusMenu({ open, onOpenChange, onSelect, showMention = true }: ComposerPlusMenuProps) {
  const { t } = useTranslation()
  const [highlightedIndex, setHighlightedIndex] = React.useState(0)
  const listRef = React.useRef<HTMLDivElement>(null)
  const items = React.useMemo(
    () => ITEMS.filter((item) => showMention || item.id !== "mention"),
    [showMention],
  )

  React.useEffect(() => {
    if (!open) setHighlightedIndex(0)
  }, [open])

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowDown") {
        event.preventDefault()
        event.stopPropagation()
        setHighlightedIndex((index) => (index + 1) % items.length)
      } else if (event.key === "ArrowUp") {
        event.preventDefault()
        event.stopPropagation()
        setHighlightedIndex((index) => (index - 1 + items.length) % items.length)
      } else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) return
        event.preventDefault()
        event.stopPropagation()
        const item = items[highlightedIndex]
        if (item) onSelect(item.id)
      } else if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onOpenChange(false)
      }
    }
    document.addEventListener("keydown", onKeyDown, true)
    return () => document.removeEventListener("keydown", onKeyDown, true)
  }, [open, highlightedIndex, onSelect, onOpenChange, items])

  React.useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (listRef.current?.contains(target)) return
      if (target instanceof Element && target.closest("[data-composer-plus-trigger]")) return
      onOpenChange(false)
    }
    document.addEventListener("mousedown", onMouseDown)
    return () => document.removeEventListener("mousedown", onMouseDown)
  }, [open, onOpenChange])

  if (!open) return null

  return (
    <div
      ref={listRef}
      data-testid="composer-plus-menu"
      className="absolute bottom-full left-0 mb-2 w-72 rounded-lg border bg-popover shadow-lg z-50 animate-in fade-in slide-in-from-bottom-2 duration-200"
    >
      <div className="flex items-center justify-between px-3 py-2 text-[10px] text-muted-foreground border-b bg-muted/30">
        <span className="font-medium">{t("chat.composerPlus.title", "Add")}</span>
      </div>
      <div className="p-1">
        {items.map((item, index) => {
          const Icon = item.icon
          return (
            <div
              key={item.id}
              data-index={index}
              data-testid={`composer-plus-${item.id}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(item.id)}
              onMouseEnter={() => setHighlightedIndex(index)}
              className={cn(
                "flex items-center gap-2 rounded-sm px-2 py-1.5 cursor-pointer select-none transition-colors",
                index === highlightedIndex
                  ? "bg-accent text-accent-foreground"
                  : "text-foreground hover:bg-accent/50",
              )}
            >
              <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
              <span className="text-xs font-medium truncate flex-1">
                {t(item.labelKey, item.fallback)}
              </span>
              {item.hint ? (
                <span className="text-[10px] text-faint font-mono shrink-0">{item.hint}</span>
              ) : null}
            </div>
          )
        })}
      </div>
      <div className="flex items-center gap-3 px-3 py-1.5 text-[10px] text-muted-foreground/60 border-t">
        <span><kbd className="px-1 py-0.5 rounded bg-muted text-[9px] font-mono">↑↓</kbd> {t("chat.commandPopover.navigate", "navigate")}</span>
        <span><kbd className="px-1 py-0.5 rounded bg-muted text-[9px] font-mono">{t("chat.commandPopover.enterOrTab", "↵/Tab")}</kbd> {t("chat.commandPopover.select", "select")}</span>
        <span><kbd className="px-1 py-0.5 rounded bg-muted text-[9px] font-mono">Esc</kbd> {t("chat.commandPopover.close", "close")}</span>
      </div>
    </div>
  )
}
