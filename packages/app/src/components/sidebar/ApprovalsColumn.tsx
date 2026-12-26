import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import { useActorDisplayName } from '@/hooks/use-actor-display-name'
import { formatMessageBubbleTime } from '@/lib/ui/date-format'
import type { ApprovalRequest } from '@/lib/backend/cloud-api/approvals'
import { useCurrentTeamStore } from '@/stores/current-team'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

function changeRows(request: ApprovalRequest): Array<{ key: string; before: string; after: string }> {
  const keys = new Set([...Object.keys(request.beforeValues ?? {}), ...Object.keys(request.params ?? {})])
  return [...keys].map((key) => ({
    key,
    before: request.beforeValues?.[key] == null ? '—' : String(request.beforeValues[key]),
    after: request.params?.[key] == null ? '—' : String(request.params[key]),
  }))
}

function Moment({ at }: { at: string }) {
  const time = formatMessageBubbleTime(at)
  if (!time) return <>—</>
  return <time dateTime={time.iso} title={time.title}>{time.label}</time>
}

/** The shared hook answers an unresolved name with a slice of the id; an approver cannot act on that. */
function ActorName({ id }: { id: string }) {
  const { t } = useTranslation()
  const name = useActorDisplayName(id)
  if (name && name !== id.slice(0, 8)) return <>{name}</>
  return <span title={id}>{t('approvals.nameUnavailable', '名称不可见')}</span>
}

/** Who asked, through which agent, and how long the request stays open. */
function RequestFacts({ item }: { item: ApprovalRequest }) {
  const { t } = useTranslation()
  const facts: Array<[string, React.ReactNode]> = [
    [
      t('approvals.requester', '发起人'),
      item.requesterActorId
        ? <ActorName key="requester" id={item.requesterActorId} />
        : t('approvals.requesterGone', '已不在团队'),
    ],
    ...(item.agentActorId
      ? [[t('approvals.agent', '经手'), <ActorName key="agent" id={item.agentActorId} />] as [string, React.ReactNode]]
      : []),
    [t('approvals.submittedAt', '提交时间'), <Moment key="submitted" at={item.createdAt} />],
    [t('approvals.expiresAt', '有效期至'), <Moment key="expires" at={item.expiresAt} />],
  ]
  return (
    <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[12px]">
      {facts.map(([label, value]) => (
        <React.Fragment key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="break-words text-ink-2">{value}</dd>
        </React.Fragment>
      ))}
    </dl>
  )
}

export function ApprovalsColumn() {
  const { t } = useTranslation()
  const teamId = useCurrentTeamStore((s) => s.team?.id) ?? null
  const [items, setItems] = React.useState<ApprovalRequest[] | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const [notes, setNotes] = React.useState<Record<string, string>>({})

  const load = React.useCallback(async () => {
    if (!teamId) return
    setError(null)
    try {
      setItems(await getBackend().approvals.listRequests(teamId, 'to_approve'))
      setLoadFailed(false)
    } catch (e) {
      setLoadFailed(true)
      setError(e instanceof Error ? e.message : String(e))
      setItems([])
    }
  }, [teamId])

  React.useEffect(() => {
    void load()
  }, [load])

  const decide = async (id: string, kind: 'approve' | 'reject') => {
    if (!teamId) return
    const note = (notes[id] ?? '').trim()
    if (kind === 'reject' && !note) {
      setError(t('approvals.noteRequired', '拒绝时必须填写说明'))
      return
    }
    setBusyId(id)
    setError(null)
    try {
      if (kind === 'approve') await getBackend().approvals.approve(teamId, id, note || undefined)
      else await getBackend().approvals.reject(teamId, id, note)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="approvals-column">
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-[15px] font-bold">{t('sidebar.approvals', '待我审批')}</h2>
        {loadFailed ? null : <span className="font-mono text-[11px] text-faint">{items?.length ?? 0}</span>}
      </div>
      {error ? <p className="px-4 text-[12.5px] text-destructive">{error}</p> : null}
      <div className="min-h-0 flex-1 overflow-auto px-3 pb-4">
        {items === null ? (
          <Loader2 className="mx-auto mt-8 h-4 w-4 animate-spin text-muted-foreground" />
        ) : loadFailed ? null : items.length === 0 ? (
          <p className="px-1 text-[12.5px] text-muted-foreground">{t('approvals.empty', '没有待你审批的申请。')}</p>
        ) : (
          <ul className="space-y-3">
            {items.map((item) => (
              <li key={item.id} className="rounded-[14px] border border-border bg-paper p-3 [overflow-wrap:anywhere]">
                <p className="text-[13px] font-semibold">{item.actionName}</p>
                <RequestFacts item={item} />
                <p className="mt-1 text-[12px] text-muted-foreground">{item.reason || t('approvals.noReason', '无申请说明')}</p>
                <dl className="mt-2 grid grid-cols-[fit-content(45%)_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
                  {changeRows(item).map((row) => (
                    <React.Fragment key={row.key}>
                      <dt className="text-muted-foreground">{row.key}</dt>
                      <dd>
                        <span className="font-mono text-[11px]">{row.before}</span>
                        {' → '}
                        <span className="font-mono text-[11px]">{row.after}</span>
                      </dd>
                    </React.Fragment>
                  ))}
                </dl>
                <Input
                  className="mt-2"
                  aria-label={t('approvals.note', '审批说明')}
                  placeholder={t('approvals.notePlaceholder', '拒绝时必填')}
                  value={notes[item.id] ?? ''}
                  onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                />
                <div className="mt-2 flex flex-wrap justify-end gap-2">
                  <Button size="sm" variant="outline" disabled={busyId === item.id} onClick={() => void decide(item.id, 'reject')}>
                    {t('approvals.reject', '拒绝')}
                  </Button>
                  <Button size="sm" disabled={busyId === item.id} onClick={() => void decide(item.id, 'approve')}>
                    {t('approvals.approve', '批准并执行')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
