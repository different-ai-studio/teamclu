import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const mockInvoke = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

vi.mock('i18next', () => ({
  default: {
    language: 'en',
    on: vi.fn(),
    off: vi.fn(),
    changeLanguage: vi.fn(),
  },
}))

vi.mock('@/lib/i18n', () => ({
  changeLanguage: vi.fn(),
  isLocaleLocked: false,
}))

vi.mock('@/lib/config/build-config', () => ({
  appShortName: 'teamclu',
  appStoragePrefix: 'teamclu',
  TEAMCLU_DIR: '.fixture-home',
  buildConfig: {
    app: { shortName: 'teamclu' },
    defaults: { theme: 'system' },
    team: { llm: { models: [] } },
  },
}))

vi.mock('@/lib/locale', () => ({
  LANGUAGE_OPTIONS: [
    { value: 'en', labelKey: 'common.english', fallback: 'English' },
    { value: 'zh-CN', labelKey: 'common.chinese', fallback: '中文' },
  ],
  getPreferredLanguage: () => 'en',
  normalizeSupportedLanguage: (language: string) => language,
  persistLanguage: vi.fn(),
}))

vi.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (value: string) => void
    children: React.ReactNode
  }) => (
    <select
      data-testid="app-select"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectValue: () => null,
}))

vi.mock('../shared', () => ({
  SettingCard: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  SectionHeader: ({ title }: { title: string }) => <h2>{title}</h2>,
  ToggleSwitch: ({
    enabled,
    onChange,
  }: {
    enabled: boolean
    onChange: (enabled: boolean) => void
  }) => (
    <button type="button" onClick={() => onChange(!enabled)}>
      {enabled ? 'on' : 'off'}
    </button>
  ),
}))

// GeneralSection mounts TeamDefaultAgentCard → useActorDirectory → getBackend().
// Without a cloud URL that throws an unhandled rejection and fails the suite.
vi.mock('../TeamDefaultAgentCard', () => ({
  TeamDefaultAgentCard: () => null,
}))

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (state: { session: { user: { id: string }; access_token: string } }) => unknown) =>
    selector({ session: { user: { id: 'u1' }, access_token: 'atk' } }),
}))

describe('GeneralSection password setting', () => {
  beforeEach(() => {
    vi.resetModules()
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(null)
    window.localStorage.clear()

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    })
  })

  it('does not offer a change-password form', async () => {
    const { GeneralSection } = await import('../GeneralSection')

    render(<GeneralSection />)

    expect(screen.queryByLabelText('New password')).toBeNull()
    expect(screen.queryByLabelText('Confirm new password')).toBeNull()
    expect(screen.queryByTestId('account-new-password')).toBeNull()
    expect(screen.queryByText('Set or change the password for this account. After saving, you can sign in with your email and this password.')).toBeNull()
  })
})
