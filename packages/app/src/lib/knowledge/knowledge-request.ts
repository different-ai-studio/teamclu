/**
 * `@知识库` in a message: look in the team library for this one turn, even when
 * the session has lookup switched off.
 *
 * It stays plain text in the bubble, so typing it by hand works the same as
 * picking it from the `@` menu.
 */
const REQUEST_RE = /(^|\s)@(?:知识库|knowledge(?![\w.@/-]))/i

export function requestsKnowledge(text: string): boolean {
  return REQUEST_RE.test(text)
}

/** Message metadata the daemon reads; empty when the text does not ask. */
export function knowledgeRequestMetadata(
  text: string,
): { knowledge: { requested: true } } | Record<string, never> {
  return requestsKnowledge(text) ? { knowledge: { requested: true } } : {}
}
