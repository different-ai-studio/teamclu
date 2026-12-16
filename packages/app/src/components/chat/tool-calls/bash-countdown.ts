/** Pi's bash `timeout` ceiling: `MAX_TIMEOUT_MS / 1000` in pi-coding-agent. */
const MAX_BASH_TIMEOUT_SECS = 2_147_483.647;

function readTimeoutSeconds(value: unknown): number | null {
  const secs =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(secs) || secs <= 0 || secs > MAX_BASH_TIMEOUT_SECS) return null;
  return secs;
}

/** Seconds the model declared on a bash call. Absent, zero, and non-finite values have no budget. */
export function declaredBashTimeoutSecs(toolCall: {
  arguments?: Record<string, unknown>;
  rawInput?: unknown;
}): number | null {
  const fromArgs = readTimeoutSeconds(toolCall.arguments?.timeout);
  if (fromArgs != null) return fromArgs;
  if (toolCall.rawInput && typeof toolCall.rawInput === "object") {
    return readTimeoutSeconds((toolCall.rawInput as Record<string, unknown>).timeout);
  }
  return null;
}

/** Remaining share of the timeout, 1 at the start and 0 once the budget is spent. */
export function bashCountdownFraction(startMs: number, timeoutSecs: number, now: number): number {
  const total = timeoutSecs * 1000;
  if (!(total > 0) || !Number.isFinite(startMs) || !Number.isFinite(now)) return 0;
  const remaining = total - (now - startMs);
  if (remaining <= 0) return 0;
  if (remaining >= total) return 1;
  return remaining / total;
}

export function toolCallStartMs(startTime: Date | string | number): number {
  const ms = startTime instanceof Date ? startTime.getTime() : new Date(startTime).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}
