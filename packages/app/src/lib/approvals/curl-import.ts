/**
 * Turn one pasted "change this record" cURL request into an approval action.
 *
 * Runs only in this window. The credential is handed back separately, so the
 * caller can show `maskedSource` and keep the secret out of the text on screen.
 * Limits mirror services/fc/src/lib/approvals/validation.ts: https, one
 * credential header, a flat JSON body of strings and integers.
 */

import type { ApprovalParamField, ApprovalRequestTemplate } from '@/lib/backend/cloud-api/approvals'

export type CurlImportErrorCode =
  | 'notCurl'
  | 'quotes'
  | 'url'
  | 'https'
  | 'query'
  | 'readRequest'
  | 'method'
  | 'format'
  | 'body'
  | 'emptyBody'
  | 'nestedField'
  | 'fieldName'
  | 'fieldValue'
  | 'tooManyFields'
  | 'credential'
  | 'recordId'

export class CurlImportError extends Error {
  constructor(
    readonly code: CurlImportErrorCode,
    readonly detail = '',
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'CurlImportError'
  }
}

export interface ImportedField {
  /** Param name; also the body key for `in: 'body'`. */
  name: string
  in: 'path' | 'body'
  /** Path fields: the resource the id belongs to, e.g. `customer`. */
  resource?: string
  sample: string | number
}

export interface ImportedRequest {
  origin: string
  /** Path with ids replaced, e.g. `/api/customers/{customerId}`. */
  path: string
  method: 'POST' | 'PUT' | 'PATCH'
  authHeader: string
  secret: string
  resource: string
  fields: ImportedField[]
  /** Body key to template, all fields variable. */
  body: Record<string, string>
  /** Headers that carry meaning but will not be sent. */
  droppedHeaders: string[]
  maskedSource: string
}

export const SECRET_MASK = '••••••'

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const CREDENTIAL_HEADERS = [
  'authorization', 'x-api-key', 'api-key', 'apikey', 'x-auth-token', 'x-access-token', 'access-token', 'token', 'cookie',
]
const BROWSER_HEADER_RE =
  /^(content-type|content-length|accept|accept-.*|user-agent|origin|referer|host|connection|cache-control|pragma|priority|dnt|sec-.*|upgrade-insecure-requests|idempotency-key)$/i
const DATA_FLAGS = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--json'])
const FORM_FLAGS = new Set(['-F', '--form', '--form-string', '--data-urlencode', '-G', '--get', '-u', '--user', '-T', '--upload-file'])
const IGNORED_WITH_VALUE = new Set([
  '-o', '--output', '-A', '--user-agent', '-e', '--referer', '-m', '--max-time', '--connect-timeout',
  '-w', '--write-out', '-x', '--proxy', '--retry', '-c', '--cookie-jar', '--cacert', '--resolve',
])
const MAX_PARAMS = 20

function tokenize(source: string): string[] {
  // "Copy as cURL (cmd)" escapes every special character with a caret.
  const text = /\^"/.test(source)
    ? source.replace(/\^\r?\n/g, ' ').replace(/\^([\s\S])/g, '$1')
    : source.replace(/\\\r?\n/g, ' ')
  const out: string[] = []
  let current = ''
  let started = false
  let i = 0
  const quoted = (quote: string, escapes: boolean, ansi: boolean) => {
    started = true
    for (; i < text.length; i++) {
      const c = text[i]
      if (c === quote) {
        i++
        return
      }
      if (c === '\\' && escapes && i + 1 < text.length) {
        const next = text[++i]
        if (ansi && next === 'u' && /^[0-9a-fA-F]{4}/.test(text.slice(i + 1))) {
          current += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16))
          i += 4
        } else if (ansi) {
          current += ({ n: '\n', r: '\r', t: '\t' } as Record<string, string>)[next] ?? next
        } else {
          current += '"\\$`'.includes(next) ? next : `\\${next}`
        }
      } else {
        current += c
      }
    }
    throw new CurlImportError('quotes')
  }
  while (i < text.length) {
    const c = text[i++]
    if (c === "'") quoted("'", false, false)
    else if (c === '"') quoted('"', true, false)
    else if (c === '$' && text[i] === "'") {
      i++
      quoted("'", true, true)
    } else if (/\s/.test(c)) {
      if (started || current) out.push(current)
      current = ''
      started = false
    } else if (c === '\\' && i < text.length) current += text[i++]
    else current += c
  }
  if (started || current) out.push(current)
  return out
}

function singular(word: string): string {
  if (/ies$/i.test(word)) return word.replace(/ies$/i, 'y')
  return /[^s]s$/i.test(word) ? word.slice(0, -1) : word
}

function words(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())
}

function snake(value: string, fallback: string): string {
  return words(value).join('_').replace(/^[^a-z]+/, '') || fallback
}

function camel(value: string): string {
  return snake(value, 'item').replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

const isVersion = (segment: string) => /^v\d+(\.\d+)*$/i.test(segment)
const isRecordId = (segment: string) => /\d/.test(segment) && !isVersion(segment)

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`

export function parseCurlRequest(source: string): ImportedRequest {
  const tokens = tokenize(source.trim())
  if (!/^curl(\.exe)?$/i.test(tokens[0] ?? '')) throw new CurlImportError('notCurl')

  let method = ''
  let rawUrl = ''
  let data = ''
  const headers: Array<[string, string]> = []
  for (let i = 1; i < tokens.length; i++) {
    let flag = tokens[i]
    let inline: string | null = null
    const long = /^(--[a-z-]+)=([\s\S]*)$/.exec(flag)
    const short = /^(-[XHdb])([\s\S]+)$/.exec(flag)
    if (long) [, flag, inline] = long
    else if (short) [, flag, inline] = short
    const value = () => inline ?? tokens[++i] ?? ''
    if (flag === '-X' || flag === '--request') method = value().toUpperCase()
    else if (flag === '-H' || flag === '--header') {
      const header = value()
      const at = header.indexOf(':')
      if (at > 0) headers.push([header.slice(0, at).trim(), header.slice(at + 1).trim()])
    } else if (flag === '-b' || flag === '--cookie') headers.push(['Cookie', value()])
    else if (DATA_FLAGS.has(flag)) data = value()
    else if (flag === '--url') rawUrl = value()
    else if (FORM_FLAGS.has(flag)) throw new CurlImportError('format', flag)
    else if (IGNORED_WITH_VALUE.has(flag)) value()
    else if (!flag.startsWith('-') && !rawUrl) rawUrl = flag
  }

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new CurlImportError('url')
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new CurlImportError('https')
  if (url.search || url.hash) throw new CurlImportError('query')
  method ||= data ? 'POST' : 'GET'
  if (method === 'GET') throw new CurlImportError('readRequest')
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') throw new CurlImportError('method', method)

  let body: unknown
  try {
    body = JSON.parse(data)
  } catch {
    throw new CurlImportError('body')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new CurlImportError('body')
  const entries = Object.entries(body as Record<string, unknown>)
  if (!entries.length) throw new CurlImportError('emptyBody')
  for (const [key, value] of entries) {
    if (typeof value === 'object' && value !== null) throw new CurlImportError('nestedField', key)
    if (!NAME_RE.test(key)) throw new CurlImportError('fieldName', key)
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) throw new CurlImportError('fieldValue', key)
  }
  const flat = entries as Array<[string, string | number]>

  const credential = CREDENTIAL_HEADERS.map((name) => headers.find(([k, v]) => k.toLowerCase() === name && v)).find(Boolean)
  if (!credential) throw new CurlImportError('credential')
  const [authHeader, secret] = credential
  const droppedHeaders = headers
    .filter((h) => h !== credential && !BROWSER_HEADER_RE.test(h[0]))
    .map(([name]) => name)

  const segments = url.pathname.replace(/\/+$/, '').split('/').slice(1).map((s) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  })
  const fields: ImportedField[] = []
  const template: Record<string, string> = {}
  const taken = new Set(flat.map(([key]) => key))
  const path = segments.map((segment, index) => {
    if (!isRecordId(segment)) return encodeURIComponent(segment)
    const parent = segments.slice(0, index).reverse().find((s) => !isRecordId(s) && !isVersion(s)) ?? 'item'
    const resource = camel(singular(parent))
    let name = `${resource}Id`
    const inBody = flat.find(([key]) => key === name)
    if (inBody && String(inBody[1]) === segment) template[name] = `{${name}}`
    else for (let n = 2; taken.has(name); n++) name = `${resource}Id${n}`
    taken.add(name)
    fields.push({ name, in: 'path', resource, sample: segment })
    return `{${name}}`
  })
  if (!fields.length) throw new CurlImportError('recordId')
  for (const [key, value] of flat) {
    template[key] = `{${key}}`
    if (!fields.some((f) => f.name === key)) fields.push({ name: key, in: 'body', sample: value })
  }
  if (!fields.some((f) => f.in === 'body')) throw new CurlImportError('emptyBody')
  if (fields.length > MAX_PARAMS) throw new CurlImportError('tooManyFields', String(MAX_PARAMS))

  const lastWord = [...segments].reverse().find((s) => !isRecordId(s) && !isVersion(s)) ?? 'item'
  return {
    origin: url.origin,
    path: `/${path.join('/')}`,
    method,
    authHeader,
    secret,
    resource: camel(singular(lastWord)),
    fields,
    body: template,
    droppedHeaders,
    maskedSource: [
      `curl -X ${method} ${shellQuote(url.href)}`,
      `-H ${shellQuote(`${authHeader}: ${SECRET_MASK}`)}`,
      `-d ${shellQuote(JSON.stringify(body))}`,
    ].join(' \\\n  '),
  }
}

/** `customer.update_phone`, with a suffix when that code already exists. */
export function suggestActionCode(request: ImportedRequest, existing: string[]): string {
  const first = request.fields.find((f) => f.in === 'body')
  const base = `${snake(request.resource, 'item')}.update_${words(first?.name ?? 'value').join('_')}`
  let code = base
  for (let n = 2; existing.includes(code); n++) code = `${base}_${n}`
  return code
}

/** The path below a saved connection's base URL, or null when it is another system. */
export function pathWithinConnection(request: Pick<ImportedRequest, 'origin' | 'path'>, baseUrl: string): string | null {
  const full = `${request.origin}${request.path}`
  const base = baseUrl.replace(/\/+$/, '')
  return full.startsWith(`${base}/`) ? full.slice(base.length) : null
}

export interface CompiledAction {
  params: ApprovalParamField[]
  readRequest: ApprovalRequestTemplate
  writeRequest: ApprovalRequestTemplate
}

/** `fixed` body fields are always sent with the sample value and are not params. */
export function compileAction(
  request: ImportedRequest,
  options: { path: string; readPath: string; labels: Record<string, string>; fixed: ReadonlySet<string> },
): CompiledAction {
  const { path, readPath, labels, fixed } = options
  const isFixed = (f: ImportedField) => f.in === 'body' && typeof f.sample === 'string' && fixed.has(f.name)
  const variable = request.fields.filter((f) => !isFixed(f))
  const body = { ...request.body }
  for (const f of request.fields) if (isFixed(f)) body[f.name] = String(f.sample)
  return {
    params: variable.map((f) => ({
      name: f.name,
      label: (labels[f.name] ?? f.name).trim(),
      type: typeof f.sample === 'number' ? 'integer' : 'string',
      required: true,
      ...(String(f.sample).length > 200 ? { maxLength: 2000 } : {}),
    })),
    readRequest: {
      method: 'GET',
      path: readPath,
      fields: Object.fromEntries(variable.filter((f) => f.in === 'body').map((f) => [f.name, f.name])),
    },
    writeRequest: { method: request.method, path, body },
  }
}

/** Params named by `{placeholders}` in a path. */
export function pathParams(path: string): string[] {
  return [...path.matchAll(/\{([A-Za-z][A-Za-z0-9_]{0,63})\}/g)].map((m) => m[1])
}

export function isValidRequestPath(path: string, params: string[]): boolean {
  return (
    /^\/(?!\/)[^?#\s\\]*$/.test(path) &&
    path.length <= 300 &&
    !path.split('/').some((s) => s === '.' || s === '..') &&
    pathParams(path).every((p) => params.includes(p))
  )
}
