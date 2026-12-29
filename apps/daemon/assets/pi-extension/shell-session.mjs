/**
 * Tell a shell command which conversation runs it.
 *
 * One pi host serves many sessions, so the host's own environment cannot name
 * the session. `amuxd approval request` needs it: with two conversations
 * answering at once the daemon cannot tell which person asked.
 *
 * The name is an environment variable rather than a flag, so a skill script
 * that calls amuxd inherits it and nobody has to pass it on. It is a claim, not
 * proof: amuxd resolves it only together with the host's runtime-context token.
 */

/** Same name as `TEAMCLU_BACKEND_SESSION_ID_ENV` in teamclu-runtime-env. */
export const BACKEND_SESSION_ENV = "TEAMCLU_BACKEND_SESSION_ID";

/**
 * The id is `pi:<absolute path>`. Percent-encoded it holds no quote, space,
 * colon or slash: it needs no per-shell escaping, and Git Bash does not rewrite
 * it as a path when it starts a Windows program.
 */
export function encodeSessionId(backendSessionId) {
  return encodeURIComponent(backendSessionId).replace(/'/g, "%27");
}

/** `command` with the session named first; unchanged for any other tool. */
export function withShellSession(toolName, command, backendSessionId) {
  const id = String(backendSessionId ?? "").trim();
  if (!id || typeof command !== "string" || !command.trim()) return command;
  if (toolName === "bash") {
    return `export ${BACKEND_SESSION_ENV}='${encodeSessionId(id)}'\n${command}`;
  }
  if (toolName === "powershell") {
    return `$env:${BACKEND_SESSION_ENV} = '${encodeSessionId(id)}'\n${command}`;
  }
  return command;
}
