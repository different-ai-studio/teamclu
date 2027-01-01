import { base64UrlToText } from '@/lib/base64'

type DiagData = Record<string, unknown>

// `auth_?key` covers composite keys such as MqttLiveWiring's `mqttAuthKey`
// (`userId:teamId:<access token>`), which leaked a live token before.
// `connector_?bootstrap` and `grant` cover one-time partner CLI bootstrap tickets.
const SENSITIVE_KEY = /(token|password|secret|authorization|jwt|auth_?key|api_?key|cookie|credential|connector_?bootstrap|\bgrant\b)/i
// A JWT's header is base64url JSON, so it always starts with `eyJ` (`{"`).
// Matching any three dot-joined words instead also ate IPs (127.0.0.1),
// versions (0.4.1-beta.134), hostnames and every dotted trace stage name.
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*$/
const BEARER_RE = /(Bearer\s+)\S+/gi
const JWT_INLINE_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g
const SK_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g

function decodeBase64UrlJson(segment: string): unknown {
  return JSON.parse(base64UrlToText(segment))
}

export function describeJwt(token: string | null | undefined): DiagData | null {
  if (!token) return null
  try {
    const payload = decodeBase64UrlJson(token.split('.')[1] ?? '') as {
      exp?: unknown
      iat?: unknown
      sub?: unknown
      role?: unknown
      aud?: unknown
    }
    const exp = typeof payload.exp === 'number' ? payload.exp : null
    const nowSec = Math.floor(Date.now() / 1000)
    return {
      kind: 'jwt',
      sub: typeof payload.sub === 'string' ? payload.sub : undefined,
      role: typeof payload.role === 'string' ? payload.role : undefined,
      aud: typeof payload.aud === 'string' ? payload.aud : undefined,
      iat: typeof payload.iat === 'number' ? payload.iat : undefined,
      exp,
      expiresAt: exp ? new Date(exp * 1000).toISOString() : null,
      secondsUntilExpiry: exp ? exp - nowSec : null,
      expired: exp ? exp <= nowSec : null,
    }
  } catch {
    return { kind: 'jwt', decodeError: true }
  }
}

export function redactValue(key: string, value: unknown): unknown {
  if (value == null) return value
  if (SENSITIVE_KEY.test(key)) {
    if (typeof value === 'string' && JWT_SHAPE.test(value)) {
      const described = describeJwt(value)
      return described?.decodeError ? '[redacted]' : described
    }
    return '[redacted]'
  }
  if (typeof value === 'string' && JWT_SHAPE.test(value)) {
    const described = describeJwt(value)
    return described?.decodeError ? '[redacted-jwt]' : described
  }
  if (typeof value === 'string') return redactSecretsInline(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(key, item))
  if (typeof value === 'object') return redactObject(value as DiagData)
  return value
}

export function redactObject(input: DiagData): DiagData {
  const out: DiagData = {}
  for (const [key, value] of Object.entries(input)) {
    out[key] = redactValue(key, value)
  }
  return out
}

/** Redact JWTs and API keys embedded anywhere in a structured string value
 * (e.g. `userId:teamId:<jwt>`). Leaves `Bearer` alone: the caller's key-based
 * rule handles headers, and the bearer regex is too greedy for field values. */
function redactSecretsInline(input: string): string {
  return input.replace(JWT_INLINE_RE, '[redacted-jwt]').replace(SK_RE, '[redacted-key]')
}

/** Redact bearer tokens, JWTs, and API keys from plain log text. */
export function redactLogString(input: string): string {
  let out = input.replace(BEARER_RE, '$1[redacted]')
  out = out.replace(JWT_INLINE_RE, '[redacted-jwt]')
  out = out.replace(SK_RE, '[redacted-key]')
  return out
}
