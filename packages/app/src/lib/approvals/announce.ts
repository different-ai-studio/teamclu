import { toast } from 'sonner'
import i18n from '@/lib/i18n'
import type { ApprovalRequest } from '@/lib/backend/cloud-api/approvals'
import { resolveLayoutBreakpoint } from '@/hooks/use-layout-breakpoint'
import { notificationService } from '@/lib/ui/notification-service'
import { isTauri } from '@/lib/utils'
import { useUIStore } from '@/stores/ui'

let openLists = 0

/** Mark the approvals list as on screen; call the returned function when it leaves. */
export function trackApprovalsListOpen(): () => void {
  openLists += 1
  return () => {
    openLists -= 1
  }
}

function openApprovals(): void {
  const ui = useUIStore.getState()
  if (ui.currentView === 'settings') ui.closeSettings()
  ui.setSidebarFilter({ kind: 'approvals' })
  // On a phone-width window the list lives in a sheet.
  if (resolveLayoutBreakpoint(window.innerWidth) === 'narrow') ui.setNarrowListSheetOpen(true)
}

async function focusWindow(): Promise<void> {
  if (!isTauri()) {
    window.focus()
    return
  }
  try {
    // The desktop command also restores a minimized or hidden window.
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('show_main_window')
  } catch (err) {
    console.warn('[approvals] could not focus the window from a notification', err)
  }
}

/**
 * Tell the approver about requests that just arrived: a toast while they are in
 * the app, a system notification while they are not. Several at once make one
 * reminder. Nothing is shown when the list itself is in front of them.
 */
export async function announceNewApprovals(fresh: ApprovalRequest[]): Promise<void> {
  if (fresh.length === 0) return
  const title = i18n.t('approvals.newTitle', '有新的审批申请')
  const body =
    fresh.length === 1
      ? fresh[0].actionName || fresh[0].actionCode
      : i18n.t('approvals.newBodyMany', '{{count}} 个申请等你审批', { count: fresh.length })

  if (await notificationService.windowIsFocused()) {
    if (openLists > 0 && useUIStore.getState().currentView !== 'settings') return
    toast.info(title, {
      description: body,
      action: { label: i18n.t('approvals.view', '查看'), onClick: openApprovals },
    })
    return
  }
  await notificationService.send('action_required', title, body, `skill-approval:${fresh[0].id}`, () => {
    openApprovals()
    void focusWindow()
  })
}
