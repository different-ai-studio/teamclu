import { describe, expect, it } from 'vitest'
import {
  CurlImportError,
  SECRET_MASK,
  compileAction,
  isValidRequestPath,
  parseCurlRequest,
  pathWithinConnection,
  suggestActionCode,
} from '../curl-import'

const ORDER = `curl -X PUT 'https://erp.example.com/v1/sales-orders/SO20261225' \\
  -H 'X-API-Key: demo-key' \\
  -H 'Content-Type: application/json' \\
  -d '{"amount":1200,"currency":"CNY","remark":"老客户优惠"}'`

const errorCode = (source: string) => {
  try {
    parseCurlRequest(source)
  } catch (e) {
    if (e instanceof CurlImportError) return e.code
    throw e
  }
  return null
}
const patch = (body: string, url = 'https://a.example.com/orders/1') =>
  `curl -X PATCH '${url}' -H 'Token: t' -d '${body}'`

describe('parseCurlRequest', () => {
  it('reads the target, credential and fields', () => {
    const r = parseCurlRequest(ORDER)
    expect(r).toMatchObject({
      origin: 'https://erp.example.com',
      path: '/v1/sales-orders/{salesOrderId}',
      method: 'PUT',
      authHeader: 'X-API-Key',
      secret: 'demo-key',
    })
    expect(r.fields.map((f) => [f.name, f.in, f.sample])).toEqual([
      ['salesOrderId', 'path', 'SO20261225'],
      ['amount', 'body', 1200],
      ['currency', 'body', 'CNY'],
      ['remark', 'body', '老客户优惠'],
    ])
  })

  it('masks the credential, drops other credentials, and the masked text parses again', () => {
    const r = parseCurlRequest(ORDER.replace("-H 'Content", "-H 'Cookie: sid=abc' -H 'X-Tenant: 7' -H 'Content"))
    expect(r.maskedSource).not.toMatch(/demo-key|sid=abc/)
    expect(r.droppedHeaders).toEqual(['Cookie', 'X-Tenant'])
    const again = parseCurlRequest(r.maskedSource)
    expect(again.secret).toBe(SECRET_MASK)
    expect(again.fields).toEqual(r.fields)
  })

  it('accepts a quote in a value after masking', () => {
    const r = parseCurlRequest(`curl -X PATCH "https://a.example.com/users/9" -H "Token: t" -d "{\\"name\\":\\"O'Neil\\"}"`)
    expect(parseCurlRequest(r.maskedSource).fields).toEqual(r.fields)
  })

  it("reads the browser's bash and cmd variants", () => {
    const bash = String.raw`curl 'https://a.example.com/users/9' -X 'PATCH' -H 'authorization: Bearer x' --data-raw $'{"name":"it\'s\u0021"}' --compressed`
    expect(parseCurlRequest(bash).fields[1]).toMatchObject({ name: 'name', sample: "it's!" })
    const cmd = 'curl ^"https://a.example.com/users/9^" ^\r\n  -X ^"PATCH^" ^\r\n  -H ^"authorization: Bearer x^" ^\r\n  --data-raw ^"^{^\\^"name^\\^":^\\^"Li^\\^"^}^"'
    expect(parseCurlRequest(cmd)).toMatchObject({ secret: 'Bearer x', method: 'PATCH', body: { name: '{name}' } })
  })

  it('shares one param when the body repeats the id, and renames it when it differs', () => {
    expect(parseCurlRequest(patch('{"orderId":"1","remark":"x"}')).fields.map((f) => f.name)).toEqual(['orderId', 'remark'])
    const r = parseCurlRequest(patch('{"orderId":"8"}'))
    expect(r.path).toBe('/orders/{orderId2}')
    expect(r.fields.map((f) => f.name)).toEqual(['orderId2', 'orderId'])
  })

  it('explains what it cannot use', () => {
    expect(errorCode('wget https://a.example.com')).toBe('notCurl')
    expect(errorCode("curl 'https://a.example.com/orders/1")).toBe('quotes')
    expect(errorCode("curl 'https://a.example.com/orders/1' -H 'Token: t'")).toBe('readRequest')
    expect(errorCode(patch('{"a":"b"}', 'http://a.example.com/orders/1'))).toBe('https')
    expect(errorCode(patch('{"a":"b"}', 'https://a.example.com/orders/1?x=1'))).toBe('query')
    expect(errorCode(patch('{"a":"b"}', 'https://a.example.com/v1/orders'))).toBe('recordId')
    expect(errorCode(patch('{"a":{"b":1}}'))).toBe('nestedField')
    expect(errorCode(patch('{"a":1.5}'))).toBe('fieldValue')
    expect(errorCode(patch('{}'))).toBe('emptyBody')
    expect(errorCode(patch('a=b'))).toBe('body')
    expect(errorCode("curl -X DELETE 'https://a.example.com/orders/1' -H 'Token: t'")).toBe('method')
    expect(errorCode(`curl -X PATCH https://a.example.com/orders/1 -d '{"a":"b"}'`)).toBe('credential')
  })
})

describe('building the action', () => {
  it('never suggests a code that is taken', () => {
    const r = parseCurlRequest(ORDER)
    expect(suggestActionCode(r, [])).toBe('sales_order.update_amount')
    expect(suggestActionCode(r, ['sales_order.update_amount'])).toBe('sales_order.update_amount_2')
  })

  it('compiles variable and fixed fields', () => {
    const r = parseCurlRequest(ORDER)
    const out = compileAction(r, { path: r.path, readPath: r.path, labels: { amount: '金额' }, fixed: new Set(['currency', 'amount']) })
    expect(out.params.map((p) => [p.name, p.label, p.type])).toEqual([
      ['salesOrderId', 'salesOrderId', 'string'],
      ['amount', '金额', 'integer'],
      ['remark', 'remark', 'string'],
    ])
    expect(out.readRequest.fields).toEqual({ amount: 'amount', remark: 'remark' })
    expect(out.writeRequest.body).toEqual({ amount: '{amount}', currency: 'CNY', remark: '{remark}' })
  })

  it('matches a saved connection by whole path segments', () => {
    const r = parseCurlRequest(ORDER)
    expect(pathWithinConnection(r, 'https://erp.example.com')).toBe(r.path)
    expect(pathWithinConnection(r, 'https://erp.example.com/v1')).toBe('/sales-orders/{salesOrderId}')
    expect(pathWithinConnection(r, 'https://erp.example.com/v')).toBeNull()
    expect(pathWithinConnection(r, 'https://erp.example.co')).toBeNull()
  })

  it('checks paths the way the server does', () => {
    expect(isValidRequestPath('/a/{id}', ['id'])).toBe(true)
    for (const bad of ['a', '//a', '/a?x', '/a/../b', '/a/{other}']) expect(isValidRequestPath(bad, ['id'])).toBe(false)
  })
})
