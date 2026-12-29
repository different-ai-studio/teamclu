import * as React from 'react'
import type { ApprovalChangeRow } from '@/lib/approvals/change-rows'

export function ApprovalChangeList({ rows }: { rows: ApprovalChangeRow[] }) {
  return (
    <dl className="grid grid-cols-[fit-content(45%)_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px] [overflow-wrap:anywhere]">
      {rows.map((row) => (
        <React.Fragment key={row.key}>
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="whitespace-pre-wrap break-words font-mono text-[11px]">
            {row.before === null ? row.after : `${row.before} → ${row.after}`}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  )
}
