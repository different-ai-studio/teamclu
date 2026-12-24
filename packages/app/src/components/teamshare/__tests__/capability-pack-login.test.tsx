import { cleanup, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { ConnectorLogin } from '@/lib/daemon/capability-connectors'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

vi.mock('qrcode.react', () => ({
  QRCodeSVG: ({ value }: { value: string }) => <svg data-value={value} />,
}))

import { LoginOutput } from '../capability-pack-login'

const verify = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-EF12'

function view(output: string, state: ConnectorLogin['state'] = 'running'): ConnectorLogin {
  return {
    id: 'login-1',
    loginMode: 'device_code',
    state,
    exitCode: state === 'exited' ? 1 : null,
    output,
    qrPngBase64: null,
  }
}

function qrValue(): string | null {
  return screen.getByRole('img', { name: 'Sign-in QR code' }).querySelector('svg')?.getAttribute('data-value') ?? null
}

describe('LoginOutput', () => {
  afterEach(() => cleanup())

  test('a Feishu device login shows the verification URL as a QR code', () => {
    const output = [
      '在浏览器中打开以下链接进行认证:',
      ` ${verify}`,
      'MUST generate QR code AND display it. See https://open.feishu.cn/document/home/index',
    ].join('\n')
    const { rerender } = render(<LoginOutput view={view(output)} />)
    expect(qrValue()).toBe(verify)
    expect(screen.queryByText(/MUST generate QR/)).toBeNull()
    const link = screen.getByRole('button', { name: verify })
    expect(link.className).toContain('overflow-hidden')
    expect(link.querySelector('span')?.className).toContain('truncate')

    rerender(<LoginOutput view={view('See https://open.feishu.cn/document/home/index')} />)
    expect(qrValue()).toBe(verify)
  })

  test('a failed device login shows the CLI output instead of a QR code', () => {
    render(<LoginOutput view={view(`device authorization failed\n${verify}`, 'exited')} />)
    expect(screen.queryByRole('img', { name: 'Sign-in QR code' })).toBeNull()
    expect(screen.getByText(/device authorization failed/)).toBeTruthy()
  })
})
