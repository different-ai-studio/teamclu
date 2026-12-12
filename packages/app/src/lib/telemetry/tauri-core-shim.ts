/**
 * Stands in for `@tauri-apps/api/core` in the desktop build (see
 * `timeTauriInvokes` in `vite.config.ts`), so every `invoke` — ours and the
 * plugin packages' (`@tauri-apps/plugin-fs`, …) alike — is timed by
 * `ipc-timing.ts`. Everything else is the real module, unchanged.
 *
 * The import below resolves to the real module: the Vite plugin leaves
 * imports made from this file alone.
 */
import { invoke as rawInvoke } from '@tauri-apps/api/core'
import { trackInvoke } from './ipc-timing'

export * from '@tauri-apps/api/core'

export const invoke: typeof rawInvoke = (cmd, args, options) =>
  trackInvoke(cmd, () => rawInvoke(cmd, args, options))
