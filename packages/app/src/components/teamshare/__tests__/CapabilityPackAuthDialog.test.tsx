import { beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import type { CapabilityPack } from '@/lib/backend/cloud-api/capability-packs'
import type { ConnectorProbe } from '@/lib/daemon/capability-connectors'

const startManagedConnectorLogin = vi.fn()
const readManagedConnectorLogin = vi.fn()
const cancelManagedConnectorLogin = vi.fn()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, vars?: Record<string, string>) => {
      const template = fallback ?? (key === 'common.close' ? 'Close' : key)
      return vars ? template.replace(/\{\{(\w+)\}\}/g, (_m, name) => vars[name] ?? '') : template
    },
  }),
}))

vi.mock('@/lib/daemon/capability-connectors', () => ({
  startManagedConnectorLogin: (...args: unknown[]) => startManagedConnectorLogin(...args),
  readManagedConnectorLogin: (...args: unknown[]) => readManagedConnectorLogin(...args),
  cancelManagedConnectorLogin: (...args: unknown[]) => cancelManagedConnectorLogin(...args),
  probeManagedConnector: vi.fn(),
}))

import { CapabilityPackAuthDialog } from '../CapabilityPackAuthDialog'
import { resetConnectorLoginRuntimes } from '../capability-pack-login'

function pack(connectors: CapabilityPack['connectors']): CapabilityPack {
  return {
    id: 'pack-1',
    teamId: 'team-1',
    slug: 'wecom',
    displayName: '企业微信',
    summary: '',
    skills: [],
    connectors,
    installed: true,
    createdBy: null,
    updatedBy: null,
    createdAt: null,
    updatedAt: null,
  }
}

function connector(key: string, loginMode: CapabilityPack['connectors'][number]['loginMode']): CapabilityPack['connectors'][number] {
  return {
    key,
    npmPackage: key,
    lockedVersion: '1.0.0',
    detectBin: key,
    detectArgs: ['--version'],
    minVersion: '1.0.0',
    loginCheckArgs: ['auth', 'status'],
    loginArgs: loginMode === 'token' || loginMode === 'none' ? [] : ['auth', 'login'],
    loginMode,
    source: 'npm',
    registryUrl: null,
  }
}

const loggedOut: ConnectorProbe = {
  status: 'not_logged_in',
  installedVersion: '1.0.0',
  updateAvailable: false,
  detail: null,
}

describe('CapabilityPackAuthDialog', () => {
  const onClose = vi.fn()
  const onOpenKeyVault = vi.fn()

  beforeEach(() => {
    resetConnectorLoginRuntimes()
    cleanup()
    onClose.mockClear()
    onOpenKeyVault.mockClear()
    startManagedConnectorLogin.mockReset()
    readManagedConnectorLogin.mockReset()
    cancelManagedConnectorLogin.mockReset()
    startManagedConnectorLogin.mockResolvedValue('login-1')
    readManagedConnectorLogin.mockResolvedValue({
      id: 'login-1',
      loginMode: 'qrcode',
      state: 'exited',
      exitCode: 0,
      output: '',
      qrPngBase64: null,
    })
    cancelManagedConnectorLogin.mockResolvedValue({ cancelled: true })
  })

  test('one interactive connector starts as soon as the panel opens', async () => {
    const cli = connector('wecom-cli', 'qrcode')
    render(
      <CapabilityPackAuthDialog
        open
        pack={pack([cli])}
        probes={{ 'wecom-cli': loggedOut }}
        onClose={onClose}
        onOpenKeyVault={onOpenKeyVault}
      />,
    )
    await waitFor(() => expect(startManagedConnectorLogin).toHaveBeenCalledTimes(1))
    expect(startManagedConnectorLogin).toHaveBeenCalledWith(cli)
  })

  test('several connectors wait until one of them is chosen', async () => {
    const first = connector('wecom-cli', 'qrcode')
    const second = connector('other-cli', 'browser')
    render(
      <CapabilityPackAuthDialog
        open
        pack={pack([first, second])}
        probes={{ 'wecom-cli': loggedOut, 'other-cli': loggedOut }}
        onClose={onClose}
        onOpenKeyVault={onOpenKeyVault}
      />,
    )
    expect(startManagedConnectorLogin).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Authorize other-cli' }))
    await waitFor(() => expect(startManagedConnectorLogin).toHaveBeenCalledTimes(1))
    expect(startManagedConnectorLogin).toHaveBeenCalledWith(second)
  })

  test('a token connector opens the key vault instead of a login command', () => {
    render(
      <CapabilityPackAuthDialog
        open
        pack={pack([connector('api', 'token')])}
        probes={{ api: loggedOut }}
        onClose={onClose}
        onOpenKeyVault={onOpenKeyVault}
      />,
    )
    expect(startManagedConnectorLogin).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Open the key vault' }))
    expect(onOpenKeyVault).toHaveBeenCalledTimes(1)
  })

  test('closing the panel cancels a login that is still running', async () => {
    readManagedConnectorLogin.mockReturnValue(new Promise(() => {}))
    render(
      <CapabilityPackAuthDialog
        open
        pack={pack([connector('wecom-cli', 'qrcode')])}
        probes={{ 'wecom-cli': loggedOut }}
        onClose={onClose}
        onOpenKeyVault={onOpenKeyVault}
      />,
    )
    await waitFor(() => expect(startManagedConnectorLogin).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(cancelManagedConnectorLogin).toHaveBeenCalledWith('login-1'))
  })

  test('remounting while a login is waiting does not start a second one', async () => {
    readManagedConnectorLogin.mockReturnValue(new Promise(() => {}))
    const cli = connector('wecom-cli', 'qrcode')
    const props = {
      open: true,
      pack: pack([cli]),
      probes: { 'wecom-cli': loggedOut },
      onClose,
      onOpenKeyVault,
    }
    const first = render(<CapabilityPackAuthDialog {...props} />)
    await waitFor(() => expect(startManagedConnectorLogin).toHaveBeenCalledTimes(1))
    first.unmount()
    render(<CapabilityPackAuthDialog {...props} />)
    expect(startManagedConnectorLogin).toHaveBeenCalledTimes(1)
  })
})
