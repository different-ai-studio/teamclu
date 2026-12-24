import { describe, expect, it } from 'vitest'
import { describeSendRejection, permanentSendRejection } from '@/lib/messages/send-rejection'
import { CloudApiError } from '@/lib/backend/cloud-api/http'

describe('permanentSendRejection', () => {
  it('names the real reason when RLS refuses the message insert', () => {
    // What a session whose roster lost the sender actually answers. Retrying it
    // 20 times over ten minutes is what left the user watching a spinner.
    const rejection = permanentSendRejection(
      new CloudApiError(
        403,
        'forbidden',
        'new row violates row-level security policy for table "messages"',
        null,
      ),
    )
    expect(rejection).toEqual({
      key: 'chat.sendStatus.rejectedNotParticipant',
      fallback: '你不在这个会话里，消息发不出去。请把自己加回会话成员，或让会话的创建者加你。',
    })
  })

  it('still stops on a refusal it cannot explain', () => {
    expect(permanentSendRejection(new CloudApiError(403, 'forbidden', 'nope', null))).toEqual({
      key: 'chat.sendStatus.rejectedForbidden',
      fallback: '服务器拒绝了这条消息：你没有权限在这个会话里发言。',
    })
  })

  it('names the agents the sender may not use, from the 403 details', () => {
    const rejection = permanentSendRejection(
      new CloudApiError(403, 'agent_not_permitted', "You don't have permission to use 销售助手", 'req-1', {
        agentIds: ['agent-sales', 'agent-finance'],
        agentNames: ['销售助手', '财务助手'],
      }),
    )
    expect(rejection).toEqual({
      key: 'chat.agentNotPermitted',
      fallback: '你没有使用 {{agentNames}} 的权限',
      agentNotPermitted: { agentIds: ['agent-sales', 'agent-finance'], agentNames: ['销售助手', '财务助手'] },
    })
  })

  it('falls back to the agent ids when the 403 carries no names', () => {
    const rejection = permanentSendRejection(
      new CloudApiError(403, 'agent_not_permitted', 'denied', null, { agentIds: ['agent-x'] }),
    )
    expect(rejection?.agentNotPermitted).toEqual({ agentIds: ['agent-x'], agentNames: ['agent-x'] })
  })

  it('stops retrying when the agent has no such folder', () => {
    // The daemon's refusal, not the server's: a directory that is not on that
    // machine does not appear because we asked twelve more times.
    expect(
      permanentSendRejection(
        new Error('workspace path is not available on this machine: /Users/someone/TeamClu'),
      )?.key,
    ).toBe('chat.sendStatus.rejectedWorkspaceUnavailable')
    expect(permanentSendRejection(new Error('runtimeStart failed: WORKSPACE_PATH_UNAVAILABLE'))?.key).toBe(
      'chat.sendStatus.rejectedWorkspaceUnavailable',
    )
  })

  it('keeps retrying everything that might succeed later', () => {
    // 5xx, rate limits and a dropped connection are exactly what the backoff is
    // for; 401 is refreshed and retried a layer below.
    expect(permanentSendRejection(new CloudApiError(500, 'internal', 'boom', null))).toBeNull()
    expect(permanentSendRejection(new CloudApiError(429, 'rate_limited', 'slow down', null))).toBeNull()
    expect(permanentSendRejection(new CloudApiError(401, 'missing_auth', 'expired', null))).toBeNull()
    expect(permanentSendRejection(new Error('network error'))).toBeNull()
    expect(permanentSendRejection(undefined)).toBeNull()
  })
})

describe('describeSendRejection', () => {
  // i18next with only defaults: what the call sites pass is what renders.
  const t = (_key: string, options: { defaultValue: string; [value: string]: unknown }) =>
    options.defaultValue.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(options[name] ?? ''))

  it('joins the refused agent names into the reason', () => {
    const rejection = permanentSendRejection(
      new CloudApiError(403, 'agent_not_permitted', 'denied', null, {
        agentIds: ['a', 'b'],
        agentNames: ['销售助手', '财务助手'],
      }),
    )
    expect(rejection && describeSendRejection(rejection, t)).toBe('你没有使用 销售助手、财务助手 的权限')
  })

  it('leaves the other reasons as they were', () => {
    const rejection = permanentSendRejection(new CloudApiError(403, 'forbidden', 'nope', null))
    expect(rejection && describeSendRejection(rejection, t)).toBe(
      '服务器拒绝了这条消息：你没有权限在这个会话里发言。',
    )
  })
})
