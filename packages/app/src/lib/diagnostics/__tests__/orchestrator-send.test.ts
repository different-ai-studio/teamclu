import { describe, expect, it } from 'vitest'
import { diagnose } from '../orchestrator'
import { scopeDiagnosticContext } from '../view'
import { emptyCtx, trace } from './orchestrator-helpers'

describe('diagnose send flow', () => {
  it('emits no send finding when the user has not sent anything', () => {
    const findings = diagnose(emptyCtx())
    expect(findings.filter((f) => f.symptom === 'send' || f.symptom === 'agent')).toEqual([])
  })

  it('reports outbox failed with lastError evidence', () => {
    const findings = diagnose(
      emptyCtx({
        outbox: [
          {
            messageId: 'm1',
            sessionId: 's1',
            state: 'failed',
            lastError: 'Cloud insert 500',
            attemptCount: 3,
            updatedAt: '2026-09-03T00:01:00.000Z',
          },
        ],
      }),
    )
    const failed = findings.find((f) => f.code === 'send.outbox_failed')
    expect(failed?.status).toBe('fail')
    expect(failed?.evidence.some((e) => String(e.data?.lastError).includes('Cloud insert'))).toBe(
      true,
    )
  })

  it('reports workspace busy instead of a network outbox failure', () => {
    const findings = diagnose(
      emptyCtx({
        outbox: [
          {
            messageId: 'm1',
            sessionId: 's1',
            state: 'failed',
            lastError: 'workspace has active turn: 1b4827bf-d1d4-4746-98f1-ae54df3e7e53',
            attemptCount: 1,
            updatedAt: '2026-09-09T06:30:00.000Z',
          },
        ],
      }),
    )
    const busy = findings.find((f) => f.code === 'send.workspace_busy')
    expect(busy?.status).toBe('fail')
    expect(busy?.nextAction).toContain('等当前回复结束后重试')
    expect(busy?.nextAction).not.toBe('检查网络后重试该消息')
    expect(findings.find((f) => f.code === 'send.outbox_failed')).toBeUndefined()
  })

  it('treats remote MQTT publish failure as fail and local_fast as warn', () => {
    const remote = diagnose(
      emptyCtx({
        traces: [
          trace({
            stage: 'mqtt.publish',
            rawStage: 'outbox_sender.mqtt_publish.failed',
            status: 'error',
            path: 'remote',
            errorCode: 'broker down',
          }),
        ],
      }),
    )
    expect(remote.find((f) => f.code === 'send.mqtt_publish_failed')?.status).toBe('fail')

    const local = diagnose(
      emptyCtx({
        traces: [
          trace({
            stage: 'mqtt.publish',
            rawStage: 'outbox_sender.mqtt_publish.failed',
            status: 'error',
            path: 'local_fast',
            errorCode: 'broker down',
          }),
        ],
      }),
    )
    expect(local.find((f) => f.code === 'send.mqtt_publish_failed')?.status).toBe('warn')
  })

  it('warns delivered_no_turn when delivery succeeded and runtime is active', () => {
    const findings = diagnose(
      emptyCtx({
        outbox: [
          {
            messageId: 'm1',
            sessionId: 's1',
            state: 'delivered',
            lastError: null,
            attemptCount: 1,
            updatedAt: '2026-09-03T00:01:00.000Z',
          },
        ],
        traces: [trace({ stage: 'outbox.attempt', status: 'ok' })],
        runtimeActivity: { active: true, lastTurnError: null },
      }),
    )
    expect(findings.find((f) => f.code === 'send.delivered_no_turn')?.status).toBe('warn')
    expect(findings.some((f) => f.code === 'send.path_ok')).toBe(false)
  })

  it('reports the target agent offline mid-turn instead of "waiting for reply"', () => {
    const deliveredAt = '2026-12-04T04:03:10.357Z'
    const findings = diagnose(
      emptyCtx({
        outbox: [
          {
            messageId: 'm1',
            sessionId: 's1',
            state: 'delivered',
            lastError: null,
            attemptCount: 1,
            updatedAt: deliveredAt,
          },
        ],
        traces: [
          trace({
            stage: 'session.flow',
            rawStage: 'send.mentions_resolved',
            startedAt: '2026-12-04T04:03:10.165Z',
            detail: { mentionActorIds: ['agent-1'] },
          }),
          trace({ stage: 'outbox.attempt', status: 'ok', startedAt: deliveredAt }),
        ],
        runtimeActivity: { active: true, lastTurnError: null },
        agentPresence: {
          'agent-1': {
            online: false,
            displayName: '小驰-AI助理',
            lastUpdated: Date.parse('2026-12-04T04:03:54.025Z'),
          },
        },
      }),
    )
    const offline = findings.find((f) => f.code === 'agent.offline')
    expect(offline?.status).toBe('fail')
    expect(offline?.confidence).toBe('high')
    expect(offline?.message).toContain('小驰-AI助理')
    expect(offline?.message).toContain('回复过程中离线')
    expect(findings.some((f) => f.code === 'send.delivered_no_turn')).toBe(false)
  })

  it('keeps delivered_no_turn when the target agent is online', () => {
    const findings = diagnose(
      emptyCtx({
        outbox: [
          {
            messageId: 'm1',
            sessionId: 's1',
            state: 'delivered',
            lastError: null,
            attemptCount: 1,
            updatedAt: '2026-09-03T00:01:00.000Z',
          },
        ],
        traces: [
          trace({ stage: 'outbox.attempt', status: 'ok', detail: { mentionActorIds: ['agent-1'] } }),
        ],
        runtimeActivity: { active: true, lastTurnError: null },
        agentPresence: { 'agent-1': { online: true, displayName: 'A', lastUpdated: 1 } },
      }),
    )
    expect(findings.some((f) => f.code === 'agent.offline')).toBe(false)
    expect(findings.find((f) => f.code === 'send.delivered_no_turn')?.status).toBe('warn')
  })

  it('ignores another session outbox failure when scoped to this session', () => {
    const findings = diagnose(
      scopeDiagnosticContext(
        emptyCtx({
          outbox: [
            {
              messageId: 'm-other',
              sessionId: 's2',
              state: 'failed',
              lastError: 'other session boom',
              attemptCount: 2,
              updatedAt: '2026-09-03T00:02:00.000Z',
            },
          ],
          traces: [trace({ sessionId: 's1', stage: 'outbox.attempt', status: 'ok' })],
        }),
        's1',
      ),
    )
    expect(findings.find((f) => f.code === 'send.outbox_failed')).toBeUndefined()
    expect(findings.some((f) => f.message?.includes('other session boom'))).toBe(false)
  })
})
