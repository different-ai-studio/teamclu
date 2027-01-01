import { toast } from 'sonner'
import i18n from '@/lib/i18n'
import { notificationService } from '@/lib/ui/notification-service'
import { useUIStore } from '@/stores/ui'
import type { WeComBotStatus } from '@/stores/channels-types'

/** Transient reconnects finish well under this; stay quiet until then. */
export const WECOM_DISCONNECT_ALERT_SECS = 90

const shownEpisodes = new Set<string>()

/**
 * In-app + OS prompt when a WeCom bot stays disconnected past a normal
 * reconnect. One alert per bot per disconnect episode.
 */
export async function noteWecomDisconnectAlerts(
  bots: WeComBotStatus[],
  channelEnabled: boolean,
): Promise<void> {
  if (!channelEnabled) return
  for (const bot of bots) {
    const id = bot.botId?.trim()
    if (!id) continue
    if (bot.connected) {
      for (const key of [...shownEpisodes]) {
        if (key.startsWith(`${id}:`)) shownEpisodes.delete(key)
      }
      continue
    }
    const downFor = bot.disconnectedSecs ?? 0
    if (downFor < WECOM_DISCONNECT_ALERT_SECS) continue
    const episode = `${id}:${Math.floor(downFor / WECOM_DISCONNECT_ALERT_SECS)}`
    if (shownEpisodes.has(episode)) continue
    shownEpisodes.add(episode)

    const title = i18n.t(
      'settings.channels.wecom.disconnectAlertTitle',
      'WeCom bot disconnected',
    )
    const body = i18n.t(
      'settings.channels.wecom.disconnectAlertBody',
      'Bot {{bot}} has been disconnected for {{secs}} seconds. Open channel settings to check the connection.',
      { bot: id, secs: downFor },
    )

    toast.warning(title, {
      description: body,
      action: {
        label: i18n.t('settings.channels.wecom.disconnectAlertAction', 'Open WeCom settings'),
        onClick: () => useUIStore.getState().openSettings?.('channels'),
      },
    })

    await notificationService.send(
      'action_required',
      title,
      body,
      `wecom-disconnect:${id}`,
      () => useUIStore.getState().openSettings?.('channels'),
    )
  }
}

export function resetWecomDisconnectAlertForTests(): void {
  shownEpisodes.clear()
}
