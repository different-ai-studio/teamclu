import { describe, expect, it } from 'vitest'

import {
  defaultFormState,
  formStateToPayload,
  getRegistryEntry,
  jobToFormState,
} from '@/lib/cron/cron-utils'
import type { CronJob } from '@/stores/cron'

describe('cron-utils timeout compatibility', () => {
  it('does not write timeoutSeconds into new or edited job payloads', () => {
    const payload = formStateToPayload({
      ...defaultFormState,
      message: 'run the report',
    })

    expect(payload).toEqual({ message: 'run the report' })
    expect('timeoutSeconds' in payload).toBe(false)
  })

  it('loads legacy jobs with timeoutSeconds without exposing timeout form state', () => {
    const now = new Date().toISOString()
    const job: CronJob = {
      id: 'job-1',
      name: 'Legacy job',
      enabled: true,
      schedule: { kind: 'every', everyMs: 30 * 60 * 1000 },
      payload: {
        message: 'legacy',
        timeoutSeconds: 30,
      },
      deleteAfterRun: false,
      createdAt: now,
      updatedAt: now,
    }

    const form = jobToFormState(job)

    expect(form.message).toBe('legacy')
    expect('timeoutSeconds' in form).toBe(false)
  })
})

describe('cron-utils permission mode', () => {
  const legacyJob = (payload: CronJob['payload']): CronJob => {
    const now = new Date().toISOString()
    return {
      id: 'job-1',
      name: 'Job',
      enabled: true,
      schedule: { kind: 'every', everyMs: 30 * 60 * 1000 },
      payload,
      deleteAfterRun: false,
      createdAt: now,
      updatedAt: now,
    }
  }

  it('drops a legacy permission mode when the job is saved again', () => {
    const legacy = { message: 'ask me', permissionMode: 'default' }
    const form = jobToFormState(legacyJob(legacy))
    expect('permissionMode' in form).toBe(false)
    expect('permissionMode' in formStateToPayload(form)).toBe(false)
  })

  it('treats a stringified at-schedule stuffed in cron expr as one-time', () => {
    const now = new Date().toISOString()
    const form = jobToFormState({
      id: 'job-1',
      name: 'One-shot ping',
      enabled: true,
      schedule: {
        kind: 'cron',
        expr: '{"kind":"at","at":"2026-09-09T20:10:30+08:00"}',
      },
      payload: { message: 'ping' },
      deleteAfterRun: false,
      createdAt: now,
      updatedAt: now,
    })

    expect(form.scheduleKind).toBe('at')
    expect(form.at).toBe('2026-09-09T20:10:30+08:00')
    expect(form.cronExpr).toBe('')
  })
})

describe('cron-utils wecom delivery registry', () => {
  const entry = getRegistryEntry('wecom')!

  it('keeps the bot a conversation belongs to', () => {
    for (const [mode, values, to] of [
      ['single', { botId: 'b1', userId: 'alice' }, 'bot:b1/single:alice'],
      ['group', { botId: 'b1', chatId: 'g1' }, 'bot:b1/group:g1'],
    ] as const) {
      expect(entry.buildTarget(mode, values)).toBe(to)
      expect(entry.parseTarget(to)).toEqual({ mode, values })
    }
    expect(entry.getTargetDisplay!('bot:b1/group:g1')).toBe('b1 · Group g1')
  })

  it('leaves targets saved without a bot as they were', () => {
    expect(entry.buildTarget('single', { userId: 'alice' })).toBe('single:alice')
    expect(entry.parseTarget('group:g1')).toEqual({ mode: 'group', values: { chatId: 'g1' } })
    expect(entry.parseTarget('alice')).toEqual({ mode: 'single', values: { userId: 'alice' } })
    expect(entry.getTargetDisplay!('single:alice')).toBe('DM @alice')
  })
})

describe('cron-utils seatalk delivery registry', () => {
  it('builds and parses SeaTalk group/DM targets', () => {
    const entry = getRegistryEntry('seatalk')
    expect(entry?.name).toBe('SeaTalk')
    expect(entry?.buildTarget('group', { groupId: 'g1' })).toBe('group:g1')
    expect(entry?.buildTarget('single', { employeeCode: 'E1' })).toBe('single:E1')
    expect(entry?.parseTarget('group:g1')).toEqual({
      mode: 'group',
      values: { groupId: 'g1' },
    })
    expect(entry?.parseTarget('single:E1')).toEqual({
      mode: 'single',
      values: { employeeCode: 'E1' },
    })
    expect(entry?.buildTarget('group', { groupId: 'g1', appId: 'app-1' })).toBe(
      'bot:app-1/group:g1',
    )
    expect(entry?.parseTarget('bot:app-1/single:E1')).toEqual({
      mode: 'single',
      values: { employeeCode: 'E1', appId: 'app-1' },
    })
    expect(entry?.getTargetDisplay('bot:app-1/group:g1')).toBe('app-1 · Group g1')
  })
})
