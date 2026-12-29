import { expect, it } from 'vitest'
import { approvalChangeRows } from '../change-rows'

it('labels rows, and has no before value for a field that is not compared', () => {
  expect(
    approvalChangeRows({
      params: { customerId: 'C001', phone: '139', remark: '' },
      beforeValues: { phone: '138', remark: null },
      paramLabels: { customerId: '客户编号', phone: '手机号' },
    }),
  ).toEqual([
    { key: 'customerId', label: '客户编号', before: null, after: 'C001' },
    { key: 'phone', label: '手机号', before: '138', after: '139' },
    { key: 'remark', label: 'remark', before: '—', after: '—' },
  ])
})
