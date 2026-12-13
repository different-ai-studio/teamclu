import i18n from '@/lib/i18n'
import { AmuxdUnreachableError } from '@/lib/daemon/amuxd-channels'

/** User-facing text for a channel action that failed. */
export function describeChannelError(e: unknown): string {
  if (e instanceof AmuxdUnreachableError) {
    return i18n.t(
      'daemon.connection.notRunning',
      'The local service is not running. Restart TeamClu and try again.',
    )
  }
  return e instanceof Error ? e.message : String(e)
}
