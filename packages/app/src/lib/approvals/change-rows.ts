export interface ApprovalChangeRow {
  key: string
  label: string
  value: string
}

const EMPTY = '—'
const show = (value: unknown) => (value == null || value === '' ? EMPTY : String(value))

/** The request an approver decides on: its request line and body, as sent by the Cloud API. */
export function approvalChangeRows(request: {
  params?: Record<string, unknown>
  paramLabels?: Record<string, string>
}): ApprovalChangeRow[] {
  return Object.entries(request.params ?? {}).map(([key, value]) => ({
    key,
    label: request.paramLabels?.[key] || key,
    value: show(value),
  }))
}
