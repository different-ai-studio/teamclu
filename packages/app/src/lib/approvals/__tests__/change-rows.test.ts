import { expect, it } from 'vitest'
import { approvalChangeRows } from '../change-rows'

it('labels the request line and keeps the line breaks of the body', () => {
  const body = '{\n  "phone": "139"\n}'
  expect(
    approvalChangeRows({
      params: { request: 'PATCH /customers/C001', body },
      paramLabels: { request: '请求', body: '内容' },
    }),
  ).toEqual([
    { key: 'request', label: '请求', value: 'PATCH /customers/C001' },
    { key: 'body', label: '内容', value: body },
  ])
})

it('falls back to the key and marks an empty value', () => {
  expect(approvalChangeRows({ params: { body: '' } })).toEqual([{ key: 'body', label: 'body', value: '—' }])
  expect(approvalChangeRows({})).toEqual([])
})
