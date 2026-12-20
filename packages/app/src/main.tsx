import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { initSentry, withSentry } from './lib/telemetry/capture'
import { invoke } from '@tauri-apps/api/core'
import { ErrorBoundary } from './components/ErrorBoundary'
import { AuthGate } from './components/auth/AuthGate'
import { LocalAgentPanelApp } from './components/LocalAgentPanelApp'
import { MainWindowRoot } from './components/MainWindowRoot'
import './styles/globals.css'
import './stores/dev-expose'
import { i18nReady } from './lib/i18n'; // Initialize i18n
import { appShortName, appStoragePrefix, buildConfig } from '@/lib/config/build-config'
import { getDesktopDeviceId } from '@/lib/backend/cloud-api/device-id'
import { fetchPublicConfig } from '@/lib/config/bootstrap'
import { isChromeExtension } from '@/lib/config/platform'
import { readExtensionDiagnosticsOptIn } from '@/lib/extension/page-access'

import { ensureBundledAmuxdCurrent } from '@/lib/daemon/daemon-version-upgrade'
import { installConsoleCapture, redactSentryBreadcrumb } from '@/lib/diagnostics/console-capture'
import { markStartup } from '@/lib/telemetry/startup-perf'
import { isWindowsPlatform } from '@/lib/platform'
import { isTauri, removeStartupSkeleton } from './lib/utils'

markStartup('main:start')

// Pull the public (unauthenticated) config: the Web SSO target and the
// login-method feature flags.
//
// Unconditional, and here rather than in useAppInit, because `App` renders
// INSIDE <AuthGate> — the login screen never reaches useAppInit, and the login
// screen is precisely what these flags configure. Fire-and-forget: the last
// known snapshot already painted, and this only updates it.
void fetchPublicConfig()
void ensureBundledAmuxdCurrent()

// Sentry's own v10-compatible denylist (header / query-param names matched as
// substrings): proxy chains, client IPs and user identity headers.
const SENTRY_PII_HEADER_DENYLIST = ['forwarded', '-ip', 'remote-', 'via', '-user']

// Initialize Sentry for frontend error tracking. The import is dynamic (see
// `initSentry`) so the SDK stays out of the startup chunk; captures raised
// before it settles are queued rather than dropped.
void initSentry({
  dsn: 'https://87ad99c36806946fe743be71ed87fffe@o60909.ingest.us.sentry.io/4511110370295808',
  // Sentry Release Health is our DAU and version-adoption source (Aptabase
  // was dropped: it never received events from users on mainland networks).
  // Sessions can only be split by release and environment, not by tag, so the
  // brand goes into the release name — every brand reports to this one DSN.
  release: `${appShortName}-web@${import.meta.env.PACKAGE_VERSION ?? '0.0.0'}`,
  environment: import.meta.env.DEV ? 'development' : 'production',
  // Dev builds report into the same Sentry project as shipped ones, and the
  // org is on the free tier: 5,000 errors per *month*, no on-demand budget.
  // Over 2026-08-19..09-18, `environment:development` was 1,507 of 4,930
  // events (31%) — enough that the quota ran out on 09-02 and every
  // production report was dropped for the rest of the period. A dev error is
  // already visible in the console and in Settings → Diagnostics, so it does
  // not need to cost quota.
  //
  // `enabled` is Sentry's own switch: the client is still constructed, so
  // every capture path behaves exactly as in production, it just never
  // transmits. `VITE_SENTRY_DEBUG=1` opts a dev run back in to verify the
  // pipeline end-to-end without cutting a release build — same escape hatch,
  // same reasoning as `EXPO_PUBLIC_SENTRY_DEBUG` in
  // `apps/expo/src/lib/telemetry/sentry.ts`.
  //
  // Chrome extension: error reports are opt-in (Settings → General → Privacy),
  // as promised in the extension privacy policy. Default off.
  enabled:
    (!import.meta.env.DEV || import.meta.env.VITE_SENTRY_DEBUG === '1') &&
    (!isChromeExtension() || readExtensionDiagnosticsOptIn()),
  // SEC-4: no IP / user identity by default, and every breadcrumb (console
  // arguments, fetch URLs) goes through the same redaction the Diagnostics
  // viewer uses. The Rust process applies the same policy in main.rs.
  //
  // Sentry 11 removed `sendDefaultPii` and flipped the default: with no
  // `dataCollection` it collects user info (and lets ingest infer the IP),
  // cookies, headers, bodies and query params. This block is the SDK's
  // documented "keep the v10 defaults" set, i.e. what `sendDefaultPii: false`
  // gave us. `userInfo: false` is the one that keeps the IP out: the browser
  // client then sends `infer_ip: "never"` and skips the session `{{auto}}` IP.
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: {
      request: { deny: SENTRY_PII_HEADER_DENYLIST },
      response: { deny: SENTRY_PII_HEADER_DENYLIST },
    },
    httpBodies: [],
    urlQueryParams: { deny: SENTRY_PII_HEADER_DENYLIST },
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    graphQL: { document: false, variables: false },
  },
  // Sentry 11 also attaches a stack trace to captureMessage(). Our reporters
  // group messages by an explicit fingerprint and never needed one; keep the
  // v10 payload rather than grow every event.
  attachStacktrace: false,
  // The random per-install id the client-version report already uses — no
  // account, email or IP. Set as the initial scope so the session opened at
  // init carries it: Release Health counts users from the session's id, and
  // without one every session counted as zero users.
  initialScope: { user: { id: getDesktopDeviceId() } },
  beforeBreadcrumb: redactSentryBreadcrumb,
})

// Capture console output for Settings → Diagnostics live viewer (ring buffer in memory).
installConsoleCapture()

// Apply persisted theme immediately to prevent flash of wrong theme
;(() => {
  const theme = localStorage.getItem(`${appStoragePrefix}-theme`) || buildConfig.defaults?.theme || 'system'
  const root = document.documentElement
  if (theme === 'dark') {
    root.classList.add('dark')
  } else if (theme === 'system') {
    if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      root.classList.add('dark')
    }
  }
  // Build-flavor palette (mirrors the index.html early script). No-op for the
  // default Editorial Calm palette.
  const palette = buildConfig.app?.palette
  if (palette && palette !== 'default') {
    root.setAttribute('data-palette', palette)
  }
  if (isWindowsPlatform()) {
    root.classList.add('platform-windows')
  }
})()

// Text entry defaults to command/config/chat style input. Mobile WebView and
// some IMEs otherwise auto-capitalize the first Latin character, which is wrong
// for paths, identifiers, prompts, feedback, and mixed Chinese/English text.
function applyTextEntryDefaults(root: ParentNode) {
  root
    .querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLElement>(
      'input, textarea, [contenteditable="true"]',
    )
    .forEach((el) => {
      if (!el.hasAttribute('autocapitalize')) el.setAttribute('autocapitalize', 'off')
      if (!el.hasAttribute('autocorrect')) el.setAttribute('autocorrect', 'off')
    })
}

applyTextEntryDefaults(document)
new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node instanceof HTMLElement) {
        applyTextEntryDefaults(node)
      }
    }
  }
}).observe(document.documentElement, { childList: true, subtree: true })

// Global unhandled error logging
window.addEventListener('unhandledrejection', (event) => {
  console.error('[Global] Unhandled promise rejection:', event.reason)
  void withSentry((Sentry) => Sentry.captureException(event.reason))
})

// Disable browser context menu for native desktop feel
// Allow it only in dev mode via Ctrl+Shift+RightClick
document.addEventListener('contextmenu', (event) => {
  if (import.meta.env.DEV && event.ctrlKey && event.shiftKey) return
  event.preventDefault()
})

// Mirror the macOS user-chosen accent color onto a CSS variable so focus
// rings and selection states track what the rest of the OS does. Returns
// null on Windows/Linux today; CSS falls back to the brand `--ring`.
invoke<string | null>('get_system_accent_color')
  .then((hex) => {
    if (hex) document.documentElement.style.setProperty('--system-accent', hex)
  })
  .catch(() => { /* non-tauri context or pre-init — fall through */ })

const panelMode =
  typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('panel')
    : null

// PERF-15: the locale catalogue is fetched, not bundled into the startup
// chunk, so the mount waits for it. The `index.html` skeleton is already
// painted, and rendering before the strings land would show a 中文 user a
// frame of English.
await i18nReady

markStartup('react-mount')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary scope="TeamClu">
      {panelMode === 'local-agent' ? (
        <AuthGate>
          <LocalAgentPanelApp />
        </AuthGate>
      ) : (
        <MainWindowRoot />
      )}
    </ErrorBoundary>
  </StrictMode>,
)

// Prove to the Rust watchdog that the main window's renderer is alive, so a
// freeze can be reported from outside the frozen page (ui_watchdog.rs).
if (isTauri() && panelMode !== 'local-agent') {
  void import('./lib/telemetry/ui-heartbeat').then((m) => m.startUiHeartbeat())
}

// Backstop: the skeleton is normally handed off by AuthGate/App once real UI is
// ready (see removeStartupSkeleton call sites). If startup is still on a
// loading gate after this deadline, drop the cover. GateHold is already
// painted underneath, so what shows is the in-app hold rather than an empty
// window. The removal itself does not re-render React.
setTimeout(() => removeStartupSkeleton(), 20000)
