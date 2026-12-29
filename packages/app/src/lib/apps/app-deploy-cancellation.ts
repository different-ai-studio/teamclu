import { stripStructuredAgentMentionLine } from '@/lib/actor/outgoing-mention-content'
import type { AppRow } from '@/lib/backend/types'
import { MessageKind, type Message } from '@/lib/proto/teamclu_pb'

function isDeploymentCancelCommand(content: string, app: Pick<AppRow, 'name' | 'slug'>): boolean {
  // The first clause must itself ask to stop the deployment. A mention of
  // cancellation elsewhere in a message can be a question or quoted text.
  const body = stripStructuredAgentMentionLine(content).trimEnd()
  const clause = body.split(/[。！？，!?,;；\n]|\.(?:\s|$)/u, 1)[0].trim()
  if (/^(?:please\s+)?(?:cancel|stop)\s+(?:(?:the current|this|the)\s+)?(?:app\s+)?deploy(?:ment)?(?:\s+(?:task|request))?$/i.test(clause)) return true

  const command = /^(?:请\s*)?(?:取消|停止)\s*(?:(?:本轮|本次|这次|当前)\s*)?/.exec(clause)
  if (!command) return false
  const target = clause.slice(command[0].length).trim()
  const deployment = /^(?:应用\s*)?部署(?:请求|任务|验收)?$/
  if (deployment.test(target)) return true
  return [app.name, app.slug].some(value => {
    const name = value?.trim().toLowerCase()
    return name && target.toLowerCase().startsWith(name) && deployment.test(target.slice(name.length).trim())
  })
}

function mentionedActors(message: Message): string[] {
  try {
    const actors: unknown = JSON.parse(message.metadataJson || '{}')?.mention_actor_ids
    return Array.isArray(actors) ? actors.filter((actor): actor is string => typeof actor === 'string') : []
  } catch {
    return []
  }
}

function isCancellationAcknowledgement(content: string): boolean {
  return /^(?:(?:部署(?:请求|任务)?\s*)?(?:已取消|已停止)|(?:deployment\s+)?(?:cancelled|canceled|stopped))[。.!！]?$/i.test(content.trim())
}

/** A free-text follow-up has its own reply link, separate from the deploy prompt. */
export function hasConfirmedAppDeployCancellation(
  messages: readonly Message[],
  deployMessageId: string,
  app: Pick<AppRow, 'name' | 'slug' | 'appEnvironmentId'>,
): boolean {
  const deployIndex = messages.findIndex(message => message.messageId === deployMessageId)
  const deployMessage = messages[deployIndex]
  if (!deployMessage?.senderActorId) return false
  const recipients = mentionedActors(deployMessage)
  const conversation = messages.slice(deployIndex + 1).filter(
    message => message.kind === MessageKind.TEXT || message.kind === MessageKind.AGENT_REPLY,
  )
  return conversation.some((command, index) => {
    if (command.kind !== MessageKind.TEXT || command.senderActorId !== deployMessage.senderActorId ||
        !command.messageId || !isDeploymentCancelCommand(command.content, app)) return false

    // Scoped requests require a direct link on both hops. An adjacent
    // acknowledgement can belong to a prior attempt in this work session.
    if (app.appEnvironmentId && command.replyToMessageId !== deployMessageId) return false
    return conversation.slice(index + 1).some((reply, offset) => {
      if (reply.kind !== MessageKind.AGENT_REPLY || !reply.senderActorId ||
          (recipients.length > 0 && !recipients.includes(reply.senderActorId)) ||
          !isCancellationAcknowledgement(reply.content)) return false
      if (reply.replyToMessageId) return reply.replyToMessageId === command.messageId
      if (app.appEnvironmentId) return false
      // Older replies may lack a parent. Require the addressed agent and an
      // adjacent conversational reply so another turn cannot release the lock.
      return offset === 0 && recipients.includes(reply.senderActorId)
    })
  })
}
