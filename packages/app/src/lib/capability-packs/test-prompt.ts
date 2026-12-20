/**
 * Whether a pack can be tried in a chat.
 *
 * Every connector has to be installed and signed in. A probe that has not
 * come back yet, or one that still needs a login, keeps the authorize button.
 */
export function packReadyToTest(
  pack: { installed: boolean; connectors: readonly { key: string }[] },
  probes: Readonly<Record<string, { status: string } | undefined>>,
): boolean {
  if (!pack.installed || pack.connectors.length === 0) return false;
  return pack.connectors.every((connector) => probes[connector.key]?.status === "available");
}

/**
 * One message, not one per skill. With no pinned skills the sentence only
 * checks that the CLI is signed in. Pinned skills are lines in that same message.
 */
export function assembleCapabilityPackTestPrompt(parts: {
  bins: readonly string[];
  skillSlugs: readonly string[];
  intro: string;
  identity: string;
  checklistLead: string;
  separator?: string;
}): string {
  if (parts.skillSlugs.length === 0) {
    if (parts.bins.length === 0) return parts.intro;
    return `${parts.intro}${parts.separator ?? "："}${parts.identity}`;
  }
  return [parts.intro, parts.checklistLead, ...parts.skillSlugs.map((slug) => `- ${slug}`)].join("\n");
}

/** Open the seated local-agent session, or start a new chat when there isn't one. */
export function packTestTarget(input: {
  localAgentId: string | null;
  sessionId: string | null;
  localAgentSeated: boolean;
}): { kind: "session"; sessionId: string } | { kind: "new-chat" } {
  if (input.localAgentId && input.sessionId && input.localAgentSeated) {
    return { kind: "session", sessionId: input.sessionId };
  }
  return { kind: "new-chat" };
}
