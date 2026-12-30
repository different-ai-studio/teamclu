import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { getBackend } from '@/lib/backend'
import type { AppTarget, EnvironmentChoice } from '@/lib/apps/environment-target'
import type {
  EnvironmentDecision, EnvironmentDeploymentAttempt, EnvironmentRequest, EnvironmentRequestPage, RequestTarget,
} from '@/lib/backend/types'
import { useActorDirectory } from '@/stores/actor-directory-store'
import { EnvironmentPolicyEditor, policyModeLabel } from './EnvironmentPermissions'
import { RequestExecution } from './RequestExecution'
import { RequestDiff } from './RequestDiff'
import { usePanelActive } from './use-panel-target'

const kindLabel = {
  promotion: 'apps.requests.promotion',
  configuration: 'apps.requests.configuration',
  uninstall: 'apps.requests.uninstall',
}

const stateLabel = {
  pending: 'apps.requests.pending',
  ready: 'apps.requests.ready',
  released: 'apps.requests.released',
  cancelled: 'apps.requests.cancelled',
  rejected: 'apps.requests.rejected',
  incomplete: 'apps.requests.incomplete',
  running: 'apps.requests.running',
}

type Props = {
  target: AppTarget
  environments: EnvironmentChoice[]
  requestOnlyRevision?: string
  observations?: Map<string, Set<string>>
  onReleased?: (id: string) => void
  onPolicyChange?: () => void
  isCurrent?: () => boolean
}
type Write = (action: () => Promise<void>) => void
const row = 'flex flex-wrap items-center gap-2'
const field = 'rounded-[7px] border border-border bg-paper px-2 py-1.5 text-[13px] text-foreground'

/** Request-only targets never participate in the environment picker or detail loads. */
export function RequestSections({ appId, current, ...props }: Omit<Props, 'target' | 'requestOnlyRevision'> & {
  appId: string
  current?: EnvironmentChoice
}) {
  const { t } = useTranslation()
  const [extra, setExtra] = useState<RequestTarget[]>([])
  // Keep the last observation across collapse without keeping any hidden
  // request panels, approval controls or polling timers mounted.
  const [observations] = useState(() => new Map<string, Set<string>>())
  const [open, setOpen] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let stale = false
    void getBackend().apps.listRequestTargets(appId).then(items => {
      if (!stale) setExtra(items)
    }).catch(() => { if (!stale) setFailed(true) })
    return () => { stale = true }
  }, [appId])
  const hidden = extra.filter(e => !props.environments.some(row => row.appEnvironmentId === e.appEnvironmentId))
  return <>
    {failed && <p className="text-muted-foreground">{t('apps.requests.targetsFailed')}</p>}
    {(current ? [current, ...hidden] : hidden).map(({ appEnvironmentId: id, name, bindingRevision }) =>
      <section key={id} className="space-y-3 rounded-[14px] border border-border-soft bg-paper p-4">
        <Button size="sm" variant="ghost" aria-expanded={open === id} className="max-w-full"
          onClick={() => setOpen(open === id ? '' : id)}>
          <span className="truncate">{t('apps.requests.title')} · {name}</span>
          <span aria-hidden="true">{open === id ? '▾' : '▸'}</span>
        </Button>
        {open === id && <PromotionRequests {...props} observations={observations} target={{ appId, appEnvironmentId: id }}
          requestOnlyRevision={current?.appEnvironmentId === id ? undefined : bindingRevision} />}
      </section>)}
  </>
}

export function PromotionRequests(props: Props) {
  return <TargetRequests key={props.target.appId + '/' + props.target.appEnvironmentId} {...props} />
}

function TargetRequests({ target, environments, isCurrent, requestOnlyRevision, onPolicyChange, onReleased, observations }: Props) {
  const { t } = useTranslation()
  const active = usePanelActive()
  const { actors } = useActorDirectory()
  const actor = (id: string) => actors.find(a => a.id === id)?.display_name || id
  const { appId, appEnvironmentId } = target
  const [page, setPage] = useState<EnvironmentRequestPage>()
  const [revision, setRevision] = useState(0)
  const [panel, setPanel] = useState<'new' | 'policy' | null>(null)
  const [error, setError] = useState('')
  const [cleanup, setCleanup] = useState<{ id: string; pending: boolean }>()
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const current = environments.find(e => e.appEnvironmentId === appEnvironmentId)
  const sources = environments.filter(e => e.appEnvironmentId !== appEnvironmentId && e.lifecycle === 'active' && !e.frozen)
  const requestOnly = requestOnlyRevision !== undefined
  const allowed = sources.filter(e => page?.submitSourceEnvironmentIds.includes(e.appEnvironmentId))
  const writable = requestOnly || (current?.lifecycle === 'active' && !current.frozen)
  const legacy = page?.policy.protected && page.policy.revision === 0

  // The execution picker unmounts once a request starts. Keep polling here
  // until completion, or for five minutes before asking for a manual refresh.
  const [observed] = useState(() => observations ?? new Map<string, Set<string>>())
  const notifyRelease = useRef(onReleased)
  useLayoutEffect(() => { notifyRelease.current = onReleased }, [onReleased])
  const currentScope = useRef(isCurrent)
  useLayoutEffect(() => { currentScope.current = isCurrent }, [isCurrent])
  useEffect(() => {
    let stale = false
    let remaining = 60
    let timer: ReturnType<typeof setTimeout>
    const valid = () => !stale && currentScope.current?.() !== false
    async function read() {
      if (!valid()) return
      try {
        const result = await getBackend().apps.listEnvironmentRequests({ appId, appEnvironmentId })
        if (!valid()) return
        // A fast execution can skip running between two reads. Never replay
        // earlier releases on mount or reload the whole settings form.
        const key = appId + '/' + appEnvironmentId
        const previous = observed.get(key)
        const released = result.items.some(row => row.state === 'released' && previous?.has(row.id))
        observed.set(key, new Set(result.items.filter(row => row.state !== 'released').map(row => row.id)))
        setPage(result)
        if (released) notifyRelease.current?.(appEnvironmentId)
        if (!result.items.some(row => row.state === 'running')) return
        if (remaining-- > 0) timer = setTimeout(read, 5000)
        else setError('apps.requests.progressPaused')
      } catch {
        if (valid()) setError(remaining === 60 ? 'apps.requests.failed' : 'apps.requests.progressFailed')
      }
    }
    void read()
    return () => { stale = true; clearTimeout(timer) }
  }, [appId, appEnvironmentId, revision, observed])

  function refresh() {
    setPanel(null)
    setPage(undefined)
    setError('')
    setRevision(value => value + 1)
  }

  async function write(action: () => Promise<void>) {
    if (writing.current || !active.current || isCurrent?.() === false) return
    writing.current = true
    setBusy(true)
    setError('')
    try {
      await action()
      if (active.current) refresh()
    } catch (reason) {
      setError((reason as { status?: number })?.status === 409 ? 'apps.requests.changed' : 'apps.requests.failed')
    } finally {
      writing.current = false
      setBusy(false)
    }
  }

  return <fieldset disabled={busy} className="min-w-0 space-y-3">
    <div className={row}>
      {page && <span className="mr-auto text-muted-foreground">{t(legacy ? 'apps.requests.protected' : policyModeLabel[page.policy.mode])}</span>}
      {page && writable && !legacy && allowed.length > 0 &&
        <Button size="sm" onClick={() => setPanel('new')}>{t('apps.requests.new')}</Button>}
      {!requestOnly && writable && !legacy && page?.canEditPolicy === true &&
        <Button size="sm" variant="outline" onClick={() => setPanel('policy')}>{t('apps.requests.policy')}</Button>}
      <Button size="sm" variant="ghost" onClick={refresh}>{t('apps.environments.refresh')}</Button>
    </div>
    {!page && !error && <p role="status">{t('common.loading')}</p>}
    {cleanup?.pending && <p role="status">{t('apps.requests.cleanupPending')}</p>}
    {error && <p role="alert" className="text-destructive">{t(error)}</p>}
    {panel && page && writable && !legacy && <div className="space-y-2 border-t border-border-soft pt-3">
      {panel === 'new' && <SubmitPromotion target={target} sources={allowed} write={write} />}
      {panel === 'policy' && !requestOnly && page.canEditPolicy === true &&
        <EnvironmentPolicyEditor policy={page.policy} sources={sources}
          onSave={input => write(async () => {
            await getBackend().apps.setEnvironmentPolicy(target, input)
            if (active.current && isCurrent?.() !== false) onPolicyChange?.()
          })} />}
      <Button size="sm" variant="ghost" onClick={() => setPanel(null)}>{t('common.cancel')}</Button>
    </div>}
    {page?.items.length === 0 && !panel && <p className="text-muted-foreground">{t('apps.requests.empty')}</p>}
    {page && page.items.map(item => <Review key={item.id} item={item} page={page} actor={actor} binding={requestOnlyRevision ?? current?.bindingRevision} cleanupDone={cleanup?.id === item.id && !cleanup.pending}
      source={environments.find(e => e.appEnvironmentId === item.sourceEnvironmentId)?.name}
      execution={!requestOnly && writable && !legacy && <RequestExecution item={item} page={page} target={target}
        isCurrent={isCurrent} refresh={refresh} />}
      writable={writable && !legacy}
      decide={input => write(async () => {
        const receipt = await getBackend().apps.decideEnvironmentRequest(target, item.id, input)
        if (input.decision !== 'approve') setCleanup({ id: item.id, pending: receipt?.prCleanupPending === true })
      })} />)}
  </fieldset>
}

function SubmitPromotion({ target, sources, write }: { target: AppTarget; sources: EnvironmentChoice[]; write: Write }) {
  const { t } = useTranslation()
  const [source, setSource] = useState('')
  const [attempt, setAttempt] = useState<EnvironmentDeploymentAttempt | null>()
  const [markdown, setMarkdown] = useState('')
  const [failed, setFailed] = useState(false)
  const submitted = useRef(new Map<string, string>())
  const { appId } = target
  useEffect(() => {
    if (!source) return
    let stale = false
    void getBackend().apps.listEnvironmentDeployments({ appId, appEnvironmentId: source }).then(result => {
      if (!stale) setAttempt(result.servingAttempt)
    }).catch(() => { if (!stale) setFailed(true) })
    return () => { stale = true }
  }, [appId, source])
  const releaseId = attempt?.serving && attempt.status === 'succeeded' && attempt.appEnvironmentId === source &&
    sources.some(e => e.appEnvironmentId === source) && attempt.releaseId

  function submit() {
    if (!releaseId || !markdown.trim()) return
    const input = { kind: 'promotion' as const, sourceEnvironmentId: source, releaseId, markdown }
    const key = JSON.stringify(input)
    const idempotencyKey = submitted.current.get(key) ?? crypto.randomUUID()
    submitted.current.set(key, idempotencyKey)
    write(() => getBackend().apps.submitEnvironmentRequest(target, { ...input, idempotencyKey }))
  }

  return <>
    <label className="grid gap-1">{t('apps.requests.source')}
      <select className={field} aria-label={t('apps.requests.source')} value={source} onChange={event => {
        setSource(event.target.value)
        setAttempt(undefined)
        setFailed(false)
      }}>
        <option value="" disabled>{t('apps.requests.select')}</option>
        {sources.map(e => <option key={e.appEnvironmentId} value={e.appEnvironmentId}>{e.name}</option>)}
      </select>
    </label>
    {source && <p className="break-all font-mono text-[11px] text-muted-foreground">
      {failed ? t('apps.requests.failed') : attempt === undefined ? t('common.loading') : releaseId
        ? [attempt?.branch, attempt?.gitCommitSha, attempt?.artifactDigest, releaseId].filter(Boolean).join(' · ')
        : t('apps.requests.noRelease')}
    </p>}
    <label className="grid gap-1">{t('apps.requests.markdown')}
      <textarea className={field} placeholder={t('apps.requests.hint')} rows={4} maxLength={16000} value={markdown}
        onChange={event => setMarkdown(event.target.value)} />
    </label>
    <Button size="sm" disabled={!releaseId || !markdown.trim()} onClick={submit}>{t('apps.requests.submit')}</Button>
  </>
}

function Review({ execution, item, page, actor, binding, source, writable, cleanupDone, decide }: {
  execution: React.ReactNode
  cleanupDone: boolean
  actor: (id: string) => string
  binding?: string
  item: EnvironmentRequest
  page: EnvironmentRequestPage
  source?: string
  writable: boolean
  decide: (input: EnvironmentDecision) => void
}) {
  const { t } = useTranslation()
  const [reason, setReason] = useState('')
  const own = page.viewerActorId === item.actorId
  const withdraw = writable && own && item.state === 'ready' && item.decision === null && item.kind === 'promotion'
  const pending = writable && item.state === 'pending' && item.kind === 'promotion'
  const { snapshot, forgeProof } = item
  const retry = !cleanupDone && item.kind === 'promotion' && item.decidedBy === page.viewerActorId &&
    (forgeProof?.prNumber || item.targetSha) &&
    ((item.state === 'rejected' && item.decision === 'reject') || (item.state === 'cancelled' && item.decision === 'cancel'))
  const stale = snapshot.policyRevision !== page.policy.revision || snapshot.bindingRevision !== binding
  const proof = forgeProof?.requestId === item.id && forgeProof.sourceSha === snapshot.commitSha ? forgeProof : null
  const evidence = {
    'apps.requests.release': item.releaseId, 'apps.requests.commit': snapshot.commitSha,
    'apps.requests.tree': snapshot.treeSha, 'apps.requests.artifact': snapshot.artifactDigest,
    'apps.requests.baseline': snapshot.targetDeploymentId, 'apps.requests.binding': snapshot.bindingRevision, 'apps.requests.migration': snapshot.migrationDigest,
    'apps.requests.pr': proof && (proof.state === 'contained' ? t('apps.requests.contained') : '#' + proof.prNumber),
    'apps.requests.targetSha': proof?.targetSha, 'apps.requests.merge': proof?.mergeSha,
  }
  return <article className="space-y-2 break-all border-t border-border-soft pt-3">
    <header className={row}>
      <strong className="mr-auto text-[13px]">{[t(kindLabel[item.kind]), source, actor(item.actorId)].filter(Boolean).join(' · ')}</strong>
      <time className="font-mono text-[11px] text-muted-foreground">{new Date(item.createdAt).toLocaleString()}</time>
      <span className="rounded-[4px] bg-panel px-2 py-1 font-semibold">{t(stateLabel[item.state])}</span>
    </header>
    <p className="whitespace-pre-wrap leading-relaxed">{item.markdown}</p>
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11.5px]">
      {Object.entries(evidence).map(([name, value]) => value != null && <div key={name} className="contents">
        <dt className="text-muted-foreground">{t(name)}</dt>
        <dd className="font-mono">{value}</dd>
      </div>)}
    </dl>
    {item.kind === 'promotion' && <RequestDiff links={item.reviewLinks} first={snapshot.targetDeploymentId === null} />}
    {item.decidedBy && <p>{[actor(item.decidedBy), item.decidedAt && new Date(item.decidedAt).toLocaleString(), item.reason].filter(Boolean).join(' · ')}</p>}
    {item.expiresAt && <p>{t('apps.requests.expires')} · {new Date(item.expiresAt).toLocaleString()}</p>}
    {!stale && execution}
    {retry && <Button size="sm" variant="outline"
      onClick={() => decide({ decision: item.decision!, reason: item.reason ?? '' })}>{t('apps.requests.retryCleanup')}</Button>}
    {pending && stale && <p>{t('apps.requests.changed')}</p>}
    {pending && !proof && <p>{t('apps.requests.noProof')}</p>}
    {(withdraw || (pending && (own || (page.policy.mode === 'approval_required' && page.canApprove === true)))) && <>
      {!own && <p className="text-muted-foreground">{t('apps.requests.manual')}</p>}
      <div className={row}>
        <Input maxLength={2000} className="min-w-32 flex-1" aria-label={t('apps.requests.reason')} placeholder={t('apps.requests.reason')}
          value={reason} onChange={event => setReason(event.target.value)} />
        {own ? <Button size="sm" variant="outline" onClick={() => decide({ decision: 'cancel', reason })}>{t('apps.requests.cancel')}</Button> : <>
          <Button size="sm" variant="outline" onClick={() => decide({ decision: 'reject', reason })}>{t('apps.requests.reject')}</Button>
          <Button size="sm" disabled={!proof || stale} onClick={() => decide({ decision: 'approve', reason })}>{t('apps.requests.approve')}</Button>
        </>}
      </div>
    </>}
  </article>
}
