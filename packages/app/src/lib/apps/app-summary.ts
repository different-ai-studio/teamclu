import type { AppRow, AppSummary } from '@/lib/backend/types'

/** Only scoped detail may supply runtime fields for a multi-environment app. */
export function isAppSummary(app: AppRow | AppSummary): app is AppSummary {
  return app.environmentMode === 'unknown' ||
    (app.environmentMode === 'multi' && !('appEnvironmentId' in app && app.appEnvironmentId))
}
