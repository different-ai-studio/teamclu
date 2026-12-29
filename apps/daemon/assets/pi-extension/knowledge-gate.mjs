/**
 * Session switch for team library lookup (知识库 · 自动 / 关闭).
 *
 * amuxd reports each session's mode with its prompt data. When it is `off`, the
 * lookup tools are refused unless the user's message for this turn asked for the
 * library with @知识库, which amuxd marks inside the prompt. The decision rests
 * on the session and that message, never on a tool's arguments.
 */

/** Starts the line amuxd adds (`KNOWLEDGE_REQUESTED_LINE` in messaging.rs). */
export const KNOWLEDGE_REQUESTED_MARK = "[teamclu:knowledge-requested]";

export const KNOWLEDGE_OFF_PROMPT =
  `Team library lookup is switched off for this session. Do not call knowledge_search, knowledge_read, document_search or document_read unless the current message contains ${KNOWLEDGE_REQUESTED_MARK}. If an answer needs team knowledge, say the lookup is off and that the user can switch it on below the message box or write @知识库.`;

const LOOKUP_TOOLS = new Set([
  "knowledge_search",
  "knowledge_read",
  "document_search",
  "document_read",
]);

/** The same lookups through the CLI. */
const LOOKUP_COMMAND = /\bamuxd(\.exe)?["']?\s+knowledge\s+(search|read|documents)\b/;

const REFUSAL =
  "knowledge_disabled: the user switched team library lookup off for this session. Answer without it, or tell them they can switch it on below the message box or write @知识库.";

/** Drop the marker line, for places that want only what the user typed. */
export function withoutKnowledgeMark(prompt) {
  const at = prompt.lastIndexOf(KNOWLEDGE_REQUESTED_MARK);
  return at < 0 ? prompt : prompt.slice(0, at).trimEnd();
}

/** Text of a pi message: a string, or a list of parts. */
export function messageText(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function createKnowledgeGate() {
  /** Last reported mode. A failed fetch leaves it alone, so a session that was
   *  switched off does not come back on while offline. */
  const modes = new Map();
  /** Sessions whose latest user message asked for the library. */
  const requested = new Set();

  const isOff = (sessionId) => Boolean(sessionId) && modes.get(sessionId) === "off";

  return {
    isOff,
    setMode(sessionId, mode) {
      if (sessionId && (mode === "auto" || mode === "off")) modes.set(sessionId, mode);
    },
    /** Called with every user message as it reaches the model. One sent while the
     *  agent is answering joins the running turn, and is the latest request. */
    onUserMessage(sessionId, prompt) {
      if (!sessionId) return;
      if (String(prompt ?? "").includes(KNOWLEDGE_REQUESTED_MARK)) requested.add(sessionId);
      else requested.delete(sessionId);
    },
    /** @returns {string | undefined} why the call is refused */
    refusal(sessionId, toolName, input) {
      if (!isOff(sessionId) || requested.has(sessionId)) return undefined;
      const isLookup =
        LOOKUP_TOOLS.has(toolName) ||
        (toolName === "bash" && LOOKUP_COMMAND.test(String(input?.command ?? "")));
      return isLookup ? REFUSAL : undefined;
    },
  };
}
