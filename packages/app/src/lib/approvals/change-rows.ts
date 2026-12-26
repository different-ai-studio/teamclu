export interface ApprovalChangeRow {
  key: string
  label: string
  /** Null when the field has no current value to compare, e.g. a record id. */
  before: string | null
  after: string
}

const EMPTY = '—'
const show = (value: unknown) => (value == null || value === '' ? EMPTY : String(value))

/** What an approver compares, under the labels the admin wrote. */
export function approvalChangeRows(request: {
  params?: Record<string, unknown>
  beforeValues?: Record<string, unknown>
  paramLabels?: Record<string, string>
}): ApprovalChangeRow[] {
  const params = request.params ?? {}
  const before = request.beforeValues ?? {}
  const keys = new Set([...Object.keys(params), ...Object.keys(before)])
  return [...keys].map((key) => ({
    key,
    label: request.paramLabels?.[key] || key,
    before: key in before ? show(before[key]) : null,
    after: show(params[key]),
  }))
}
