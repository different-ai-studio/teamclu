import { describe, expect, it } from 'vitest'
import { describeJwt, redactLogString, redactObject } from '@/lib/diagnostics/diag-redact'

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) =>
    btoa(JSON.stringify(v)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.c2lnbmF0dXJlX2J5dGVz`
}

describe('diag-redact', () => {
  it('redacts bearer tokens and api keys from log strings', () => {
    const out = redactLogString('Bearer abc.def.ghi sk-1234567890123456')
    expect(out).toContain('Bearer [redacted]')
    expect(out).toContain('[redacted-key]')
    expect(out).not.toContain('abc.def.ghi')
  })

  it('redacts sensitive object keys', () => {
    const out = redactObject({
      password: 'secret',
      label: 'visible',
    })
    expect(out.password).toBe('[redacted]')
    expect(out.label).toBe('visible')
  })

  it('describes jwt metadata without returning the raw token', () => {
    const header = btoa(JSON.stringify({ alg: 'none' }))
    const payload = btoa(JSON.stringify({ sub: 'user-1', exp: 4102444800 }))
    const token = `${header}.${payload}.sig`
    const described = describeJwt(token)
    expect(described).toMatchObject({ kind: 'jwt', sub: 'user-1' })
  })

  it('redacts a jwt embedded in a composite value under a non-token key', () => {
    const jwt = fakeJwt({ sub: 'user-1', exp: 4102444800 })
    const out = redactObject({
      events: [{ data: { mqttAuthKey: `user-1:team-1:${jwt}`, note: `prefix ${jwt} suffix` } }],
    }) as { events: Array<{ data: Record<string, unknown> }> }
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain(jwt)
    expect(serialized).not.toContain(jwt.split('.')[1])
    expect(out.events[0].data.mqttAuthKey).toBe('[redacted]')
    expect(out.events[0].data.note).toBe('prefix [redacted-jwt] suffix')
  })

  it('keeps dotted non-secret text readable in logs', () => {
    const line =
      '[session-flow] outbox_sender.attempt.delivered bind=127.0.0.1:43857 amuxd 0.4.1-beta.134 wss://mqtt.teamclu.cn/mqtt'
    expect(redactLogString(line)).toBe(line)
  })

  it('still redacts real jwts inline in log text', () => {
    const jwt = fakeJwt({ sub: 'user-1' })
    const out = redactLogString(`token=${jwt} ok`)
    expect(out).toBe('token=[redacted-jwt] ok')
  })
})
