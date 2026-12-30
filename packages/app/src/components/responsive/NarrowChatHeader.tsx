import * as React from 'react'
import { SquarePen, SlidersHorizontal, List, MoreHorizontal, Settings, Loader2, LifeBuoy, Download, BookmarkPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { SidebarSecondColumn } from '@/components/sidebar/SidebarSecondColumn'
import { SidebarCollapseToggle } from '@/components/app-sidebar'
import { isSoloBuild } from '@/lib/config/solo-build'
import { SIDEBAR_INTERACTIVE_CURSOR } from '@/components/sidebar/sidebar-interactive-cursor'
import { cn } from '@/lib/utils'
import { TrafficLights } from '@/components/ui/traffic-lights'
import { hideExtensionSettingsButton } from '@/lib/config/build-config'
import { capabilities } from '@/lib/config/platform'
import { createQuickSession, describeQuickSessionFailure } from '@/lib/session/create-quick-session'
import { useUIStore } from '@/stores/ui'
import { useDiagnosticsStore } from '@/stores/diagnostics-store'
import { useSessionSelectionStore } from '@/stores/session-selection-store'
import { toast } from 'sonner'
import {
  exportTranscriptErrorMessage,
  savePiTranscript,
} from '@/lib/session/pi-transcript-export'
import { proposeSessionToKnowledge } from '@/lib/knowledge/propose-from-session'
import { ContentColumnRestoreButton } from '@/components/content-column/ContentColumn'

export function NarrowChatHeader() {
  const { t } = useTranslation()
  const embedMode = useUIStore((s) => s.embedMode)
  const currentView = useUIStore((s) => s.currentView)
  const activeSessionId = useSessionSelectionStore((s) => s.activeSessionId)
  // In the store so the nav drawer can open it on the section it just picked.
  const sheetOpen = useUIStore((s) => s.narrowListSheetOpen)
  const setSheetOpen = useUIStore((s) => s.setNarrowListSheetOpen)
  // Leaving the narrow layout unmounts this header; a sheet left open must not
  // pop back up the next time the window narrows.
  React.useEffect(() => () => setSheetOpen(false), [setSheetOpen])
  const [moreOpen, setMoreOpen] = React.useState(false)
  const [creatingSession, setCreatingSession] = React.useState(false)
  const creatingSessionRef = React.useRef(false)

  const showHeaderNewChat = currentView === 'chat' && !!activeSessionId
  const showSettingsButton = !hideExtensionSettingsButton
  // Same gate App.tsx uses to mount the sidebar drawer in this layout.
  const showNavToggle = !isSoloBuild() && !embedMode

  const handleQuickNewChat = React.useCallback(() => {
    if (creatingSessionRef.current) return
    creatingSessionRef.current = true
    setCreatingSession(true)
    void createQuickSession()
      .then((result) => {
        if (result.ok) return
        const { title, description } = describeQuickSessionFailure(result.reason, t)
        toast.error(title, {
          description,
          ...(result.reason === 'no_agent'
            ? {
                action: {
                  label: t('chat.quickSessionSetDefaultAgent', 'Set default agent'),
                  onClick: () => useUIStore.getState().openSettings('daemonGeneral'),
                },
              }
            : {}),
        })
      })
      .catch((e) => {
        console.error('[NarrowChatHeader] quick create failed', e)
        const { title, description } = describeQuickSessionFailure('server_error', t)
        toast.error(title, { description })
      })
      .finally(() => {
        creatingSessionRef.current = false
        setCreatingSession(false)
      })
  }, [t])

  const openSettings = React.useCallback(() => {
    setMoreOpen(false)
    // Let the dropdown fully dismiss before mounting the settings dialog —
    // otherwise Radix can leave a blocking overlay in the extension side panel.
    window.setTimeout(() => useUIStore.getState().openSettings(), 0)
  }, [])

  return (
    <div className="flex h-11 shrink-0 items-center border-b border-border bg-background px-2" data-tauri-drag-region="deep">
      <TrafficLights />
      <div className="flex items-center gap-0.5">
        {showNavToggle ? <SidebarCollapseToggle className="h-8 w-8" /> : null}
        {showHeaderNewChat ? (
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={handleQuickNewChat}
            disabled={creatingSession}
            title={t('chat.newChat', 'New Chat')}
          >
            {creatingSession ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <SquarePen className="h-4 w-4" />
            )}
          </Button>
        ) : null}
        {!embedMode ? (
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            onClick={() => useUIStore.getState().openNewSessionDialog()}
            title={t('chat.advancedSession', 'Advanced session')}
          >
            <SlidersHorizontal className="h-4 w-4" />
          </Button>
        ) : null}
      </div>

      <div className="flex-1" />

      <div className="flex items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={() => setSheetOpen(true)}
          title={t('sidebar.sessions', 'Sessions')}
        >
          <List className="h-4 w-4" />
        </Button>

        {showSettingsButton ? (
          capabilities.pageCapture ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              onClick={() => useUIStore.getState().openSettings()}
              title={t('navigation.settings', 'Settings')}
            >
              <Settings className="h-4 w-4" />
            </Button>
          ) : (
            <DropdownMenu open={moreOpen} onOpenChange={setMoreOpen} modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8">
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={openSettings}>
                  <Settings className="mr-2 h-4 w-4" />
                  {t('navigation.settings', 'Settings')}
                </DropdownMenuItem>
                {activeSessionId ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      setMoreOpen(false)
                      void savePiTranscript(activeSessionId)
                        .then((dest) => {
                          if (!dest) return
                          toast.success(t('chat.exportTranscriptSaved', '会话记录已保存'))
                        })
                        .catch((err) => {
                          toast.error(exportTranscriptErrorMessage(err))
                        })
                    }}
                  >
                    <Download className="mr-2 h-4 w-4" />
                    {t('chat.exportTranscript', '导出完整会话记录')}
                  </DropdownMenuItem>
                ) : null}
                {activeSessionId ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      setMoreOpen(false)
                      void proposeSessionToKnowledge(activeSessionId)
                        .then(() => {
                          toast.success(t('knowledgeReview.openedSession', '已打开审稿页，确认后才会存进资料库'))
                        })
                        .catch((err) => {
                          toast.error(err instanceof Error ? err.message : String(err))
                        })
                    }}
                  >
                    <BookmarkPlus className="mr-2 h-4 w-4" />
                    {t('knowledgeReview.sessionAction', '整理会话结论')}
                  </DropdownMenuItem>
                ) : null}
                {activeSessionId ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      setMoreOpen(false)
                      useDiagnosticsStore.getState().requestSessionFocus(activeSessionId)
                      window.setTimeout(() => useUIStore.getState().openSettings('diagnostics'), 0)
                    }}
                  >
                    <LifeBuoy className="mr-2 h-4 w-4" />
                    {t('chat.diagnoseSession', '诊断此会话')}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          )
        ) : null}
        <ContentColumnRestoreButton />
      </div>

      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetContent side="bottom" className="h-[80vh] p-0 flex flex-col" showCloseButton={false}>
          <SheetHeader className="sr-only">
            <SheetTitle>{t('sidebar.sessions', 'Sessions')}</SheetTitle>
          </SheetHeader>
          <div className={cn('flex-1 min-h-0', SIDEBAR_INTERACTIVE_CURSOR)}>
            <SidebarSecondColumn onDismiss={() => setSheetOpen(false)} />
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
