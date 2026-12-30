import { Bot, Globe, Plus } from 'lucide-react'
import { PromotionRequests } from './PromotionRequests'
import { EnvironmentPreview } from './EnvironmentPreview'
import { copyVariables, type VariableCopy } from '@/lib/apps/copy-environment-variables'
import { usePanelActive } from './use-panel-target'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { getBackend } from '@/lib/backend'
import type { AppRow, AppSummary, EnvironmentBranchPage, EnvironmentRecycleBin } from '@/lib/backend/types'
import type { EnvironmentChoice } from '@/lib/apps/environment-target'
import { appStatusMeta, isDeployInFlight } from '@/lib/apps/app-list-helpers'
import { openAppAccess } from '@/lib/tabs/app-tabs'
import { useAppEnvironmentStore } from '@/stores/app-environment-store'
import { appsCacheKey, useAppsStore } from '@/stores/apps-store'
import { EnvironmentTable } from './EnvironmentTable'
import type { EnvironmentOverview } from './AppEnvironmentPicker'

type Props = EnvironmentOverview & { app: AppRow | AppSummary }
type Action = { recycle?: boolean; title: string; subject: string; hint: string; run: () => Promise<void | VariableCopy> }
const selectStyle = 'min-w-0 rounded-[7px] border border-border bg-paper px-2 py-1.5 text-[13px] text-foreground'
const group = 'space-y-3 rounded-[14px] border border-border-soft bg-paper p-4'
const controls = 'flex flex-wrap items-center gap-2'

type Draft = {
  editing: EnvironmentChoice | null
  name: string
  existing: string
  create: boolean
  newBranch: string
  branchEdited?: boolean
  baseBranch?: string
  sha: string
  keys: Map<string, string>
}

function startDraft(editing: EnvironmentChoice | null): Draft {
  return { editing, name: editing?.name ?? '', existing: editing?.branch ?? '', create: false,
    newBranch: 'env-' + crypto.randomUUID().slice(0, 8), sha: '', keys: new Map() }
}

type EditorState = {
  draft: Draft | null
  setDraft: React.Dispatch<React.SetStateAction<Draft | null>>
}

/** Scope, selected ID and management capability key this component. Only the
 * local draft and write lock survive a refresh, never a confirmation or grant. */
export function ApplicationEnvironments(props: Props) {
  const { t } = useTranslation()
  const active = usePanelActive()
  const [pending, setPending] = React.useState<VariableCopy | null>(null)
  const [draft, setDraft] = React.useState<Draft | null>(() => {
    const row = props.page?.items.find(item => item.appEnvironmentId === props.editOnOpen)
    return row ? startDraft(row) : null
  })
  const writing = React.useRef(false)
  const [busy, setBusy] = React.useState(false)
  const { scope } = props
  async function copy(plan: VariableCopy) {
    const current = () => active.current && scope.accountKey === appsCacheKey(scope.teamId)
    setBusy(true)
    try {
      const keys = await copyVariables(getBackend().apps, plan, current)
      if (current()) setPending(previous => {
        const rest = previous?.keys.filter(key => !plan.keys.includes(key)) ?? []
        return keys.length || rest.length ? { ...plan, keys: [...rest, ...keys] } : null
      })
    } finally { setBusy(false) }
  }
  if (props.refreshing) return null
  return <>
    {pending && <div className={controls}>
      {pending.keys.map(key => <Button key={key} size="sm" variant="outline" disabled={busy}
        onClick={() => void copy({ ...pending, keys: [key] })}>{t('apps.environmentPicker.retry')} · {key}</Button>)}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPending(null)}>{t('common.close')}</Button>
    </div>}
    <VerifiedSettings pendingCopy={!!pending} copy={copy} key={props.request} {...props} draft={draft} setDraft={setDraft}
      writing={writing} busy={busy} setBusy={setBusy} />
  </>
}

function VerifiedSettings({ pendingCopy, copy, app, scope, page, detail, editOnOpen, selectForEdit, draft, setDraft, writing, busy, setBusy }: Props & EditorState & {
  pendingCopy: boolean
  copy: (plan: VariableCopy) => Promise<void>
  writing: React.RefObject<boolean>
  busy: boolean
  setBusy: (value: boolean) => void
}) {
  const { t } = useTranslation()
  const { appId } = scope
  const admin = app.environmentCapabilities?.canManageEnvironments === true
  const [requestsOpen, setRequestsOpen] = React.useState(false)
  const [bin, setBin] = React.useState<EnvironmentRecycleBin | null>(null)
  const [binError, setBinError] = React.useState(false)
  const [branches, setBranches] = React.useState<EnvironmentBranchPage | null>(null)
  const [remoteError, setRemoteError] = React.useState(false)
  const [action, setAction] = React.useState<Action | null>(null)
  const [error, setError] = React.useState('')
  const apps = getBackend().apps
  const current = page?.items.find(row => row.appEnvironmentId === detail?.appEnvironmentId)
  const target = current && { appId, appEnvironmentId: current.appEnvironmentId }
  const offline = detail?.fcStatus === 'not_deployed' || detail?.fcStatus === 'uninstalled'
  const defaultTarget = current && [page?.defaultEnvironmentId, page?.defaultWorkEnvironmentId].includes(current.appEnvironmentId)
  const reload = () => useAppEnvironmentStore.getState().refreshObserved(scope)

  const editing = draft?.editing
  const validDraft = page && (!editing || (detail?.canManageDeployment === true &&
    current?.appEnvironmentId === editing.appEnvironmentId && current.bindingRevision === editing.bindingRevision &&
    current.name === editing.name && current.branch === editing.branch))

  React.useEffect(() => {
    if (!validDraft || binError) setDraft(null)
  }, [validDraft, binError, setDraft])

  React.useEffect(() => {
    if (!admin) return
    let stale = false
    void apps.listEnvironmentRecycleBin(appId).then(result => {
      if (!stale) setBin(result)
    }).catch(() => { if (!stale) setBinError(true) })
    if (page) void apps.listEnvironmentBranches(appId).then(result => {
      if (!stale) setBranches(result)
    }).catch(() => { if (!stale) setRemoteError(true) })
    return () => { stale = true }
  }, [admin, appId, apps, page])

  function ask(next: Action) {
    setError('')
    setAction(next)
  }

  async function confirm() {
    if (!action || writing.current || scope.accountKey !== appsCacheKey(scope.teamId)) return
    writing.current = true
    setBusy(true)
    try {
      const plan = await action.run()
      setDraft(null)
      if (plan) await copy(plan)
      // The first registration makes multi-environment mode sticky.
      if (scope.accountKey !== appsCacheKey(scope.teamId)) return
      reload()
      const state = useAppsStore.getState()
      if (app.environmentMode === 'pilot' && state.teamId === scope.teamId) {
        void state.load(scope.teamId, { force: true })
      }
    } catch (reason) {
      const status = (reason as { status?: number } | null)?.status
      setError(status === 409 && action.recycle
        ? t('apps.environments.last') + ' ' + t('apps.environments.conflict')
        : t(status === 409 ? 'apps.environments.conflict' : 'apps.environments.failed'))
    } finally {
      writing.current = false
      setBusy(false)
      setAction(null)
    }
  }

  const managed = admin && !!bin
  const targetAdmin = managed && detail?.canManageDeployment === true
  const status = detail && appStatusMeta(detail)
  return (
    <div className="space-y-4 text-[12.5px] text-ink-2">
      <section className="min-w-0 space-y-4">
        <div className={controls}>
          <div className="mr-auto min-w-0 flex-1 basis-48">
            <h2 className="text-[18px] font-bold text-foreground">{t('apps.environments.title')}</h2>
            <p className="mt-1 text-[12px] text-muted-foreground">{t('apps.environments.description')}</p>
          </div>
          <Button size="sm" variant="ghost" onClick={reload}>{t('apps.environments.refresh')}</Button>
          {managed && <Button size="sm" variant="outline"
            onClick={() => openAppAccess(app, t('apps.environments.permissions'))}>{t('apps.environments.permissions')}</Button>}
          {managed && page && <Button size="sm" disabled={pendingCopy || bin.atCapacity || !branches || !!draft || busy}
            onClick={() => setDraft(startDraft(null))}><Plus className="size-3.5" />{t('apps.environments.add')}</Button>}
        </div>
        {binError && <p role="alert">{t('apps.environments.binError')}</p>}
        {remoteError && <p>{t('apps.environments.remote')}</p>}
        {bin?.atCapacity && <p>{t('apps.environments.full')}</p>}
        {page && page.items.length > 0 && <>
          <EnvironmentTable appId={appId} page={page} selectedId={current?.appEnvironmentId} busy={busy || !!draft}
            onEdit={managed && (branches || remoteError) && selectForEdit ? id => {
              if (current?.appEnvironmentId !== id) selectForEdit(id)
              else if (targetAdmin) setDraft(startDraft(current))
              else setError(t('apps.environments.cannotEdit'))
            } : undefined}
            onSelect={id => { void useAppEnvironmentStore.getState().select(scope, id) }} />
          <div className="flex flex-wrap justify-between gap-2 text-[12px] text-muted-foreground">
            {managed && <span>{t('apps.environments.usage', { count: page.items.length, recycled: bin.items.length })}</span>}
            <span>{t('apps.environments.selectionHint')}</span>
          </div>
          {editOnOpen && current?.appEnvironmentId === editOnOpen && detail?.canManageDeployment !== true &&
            <p role="status">{t('apps.environments.cannotEdit')}</p>}
        </>}
        {page && current && target && detail && status && <>
          <div className={controls + " border-t border-border-soft pt-3"}>
            <strong className="break-all text-[13px]">{current.name}</strong>
            <span className="break-all font-mono text-[12px]">{current.branch ?? t('apps.environments.unbound')}</span>
            <span className="mr-auto text-muted-foreground">
              {status.key === 'apps.ready' ? t('apps.environmentPicker.unpublished') : t(status.key, status.fallback)}
            </span>
            <EnvironmentPreview app={detail} />
            {detail.canManageDeployment === true && !offline && !!detail.fcStatus && (
              <Button size="sm" variant="outline" disabled={detail.fcStatus === 'uninstalling' || isDeployInFlight(detail)}
                onClick={() => ask({ title: t('apps.environments.undeploy'), subject: current.name,
                  hint: t('apps.environments.undeployHint'), run: () => apps.undeployEnvironment(target) })}>
                {t('apps.environments.undeploy')}
              </Button>
            )}
            {targetAdmin && offline && <Button size="sm" variant="outline" disabled={defaultTarget}
              onClick={() => ask({ recycle: true, title: t('apps.environments.recycle'), subject: current.name,
                hint: t('apps.environments.recycleHint'), run: () => apps.recycleEnvironment(target) })}>
              {t('apps.environments.recycle')}
            </Button>}
          </div>
          {targetAdmin && offline && defaultTarget && <p>{t('apps.environments.last')}</p>}
        </>}
        {managed && page && draft && validDraft && (branches || remoteError) && !busy &&
          <Dialog open onOpenChange={open => { if (!open && !action) { setDraft(null); setError('') } }}>
            <DialogContent aria-describedby={undefined} className="max-h-[85vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>{editing ? t('apps.environments.edit') + ' · ' + editing.name : t('apps.environments.add')}</DialogTitle>
              </DialogHeader>
              <EnvironmentEditor sourceId={current?.appEnvironmentId} appId={appId} draft={draft} update={patch => setDraft({ ...draft, ...patch })}
                items={page.items} bin={bin} branches={branches}
                onCancel={() => { setDraft(null); setError('') }} ask={ask} />
              {error && <p role="alert" className="text-destructive">{error}</p>}
            </DialogContent>
          </Dialog>}
        {!draft && error && <p role="alert" className="text-destructive">{error}</p>}
      </section>
      {page && target && current && app.environmentMode === 'multi' &&
        <section className={group}>
          <Button size="sm" variant="ghost" aria-expanded={requestsOpen} className="max-w-full"
            onClick={() => setRequestsOpen(!requestsOpen)}>
            <span className="truncate">{t('apps.requests.title')} · {current.name}</span>
            <span aria-hidden="true">{requestsOpen ? '▾' : '▸'}</span>
          </Button>
          {requestsOpen && <PromotionRequests target={target} environments={page.items}
            creatorId={app.createdByActorId} targetAdmin={detail?.canManageDeployment === true}
            isCurrent={() => scope.accountKey === appsCacheKey(scope.teamId)}
            onPolicyChange={reload} />}
        </section>}
      {managed && page && page.items.length > 0 && <section className={group}>
        <h2 className="text-[15px] font-bold text-foreground">{t('apps.environments.defaults')}</h2>
        {(['open', 'work'] as const).map(kind => {
          const field = kind === 'open' ? 'defaultEnvironmentId' : 'defaultWorkEnvironmentId'
          const title = kind === 'open' ? t('apps.environments.open') : t('apps.environments.work')
          const hint = kind === 'open' ? t('apps.environments.openHint') : t('apps.environments.workHint')
          const Icon = kind === 'open' ? Globe : Bot
          return <div key={kind} className="flex flex-wrap items-center gap-3 border-t border-border-soft pt-3">
            <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-40 flex-1">
              <div className="font-semibold text-foreground">{title}</div>
              <p className="mt-1 text-[12px] text-muted-foreground">{hint}</p>
            </div>
            <select aria-label={title} disabled={busy} className={selectStyle} value={page[field] ?? ''} onChange={event => {
              const next = page.items.find(row => row.appEnvironmentId === event.target.value)
              if (!next || next.appEnvironmentId === page[field]) return
              ask({ title, subject: next.name, hint, run: () => apps.setEnvironmentDefaults(appId, kind === 'open'
                ? { defaultEnvironmentId: next.appEnvironmentId } : { defaultWorkEnvironmentId: next.appEnvironmentId }) })
            }}>
              <option disabled value="">{t('apps.environmentPicker.choose')}</option>
              {page.items.map(row => <option key={row.appEnvironmentId} value={row.appEnvironmentId}>{row.name}</option>)}
            </select>
          </div>
        })}
      </section>}
      {managed && bin.items.length > 0 && <section className={group}>
        <h2 className="text-[13px] font-semibold">{t('apps.environments.bin')}</h2>
        {bin.items.map(({ appEnvironmentId, name, purgeAfter, restorable }) => {
          const deadline = new Date(purgeAfter).toLocaleString()
          return <div className={controls} key={appEnvironmentId}>
            <span className="mr-auto break-all">{name}</span>
            <span>{t('apps.environments.deadline')} <time className="font-mono text-[11px]" dateTime={purgeAfter}>{deadline}</time></span>
            <Button size="sm" variant="outline" disabled={!restorable || Date.parse(purgeAfter) <= Date.now()}
              onClick={() => ask({ title: t('apps.environments.restore'), subject: name,
                hint: t('apps.environments.restoreHint') + ' · ' + deadline,
                run: () => apps.restoreEnvironment({ appId, appEnvironmentId }) })}>
              {t('apps.environments.restore')}
            </Button>
          </div>
        })}
      </section>}
      <AlertDialog open={!!action} onOpenChange={open => { if (!open && !writing.current) setAction(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle className="break-all">{action?.title} · {action?.subject}</AlertDialogTitle>
            <AlertDialogDescription className="break-words">{action?.hint}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={event => { event.preventDefault(); void confirm() }}>
              {t('apps.environments.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function EnvironmentEditor({ sourceId, appId, draft, update, items, bin, branches, onCancel, ask }: {
  sourceId?: string
  appId: string
  draft: Draft
  update: (patch: Partial<Draft>) => void
  items: EnvironmentChoice[]
  bin: EnvironmentRecycleBin
  branches: EnvironmentBranchPage | null
  onCancel: () => void
  ask: (action: Action) => void
}) {
  const { t } = useTranslation()
  const { name, existing, create, newBranch, sha, editing, keys } = draft
  const [optIn, setOptIn] = React.useState(false)
  const [available, setAvailable] = React.useState<{key: string; version: string}[]>([])
  const [selected, setSelected] = React.useState<string[]>([])
  React.useEffect(() => {
    if (editing || !sourceId) return
    let stale = false
    // A successful candidate lookup is also the capability check. Old
    // services and unavailable sources leave creation usable without copy.
    void getBackend().apps.listVariableCopyCandidates({ appId, appEnvironmentId: sourceId }).then(items => {
      if (!stale) setAvailable(items)
    }, () => { if (!stale) setAvailable([]) })
    return () => { stale = true }
  }, [appId, sourceId, editing])
  const [refs, setRefs] = React.useState(branches)
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const branch = (create ? newBranch : existing).trim()
  const displayName = name.trim()
  const others = items.filter(item => item.appEnvironmentId !== editing?.appEnvironmentId)
  const duplicate = [...others, ...bin.items].some(item => item.name === displayName)
  const shared = !!branch && others.some(item => item.branch === branch)
  const changedBranch = branch !== (editing?.branch ?? '')
  const input = { name: displayName, branch, ...(create ? { createFromSha: sha } : {}) }
  const fingerprint = JSON.stringify(input)
  const invalid = !displayName || duplicate || new TextEncoder().encode(displayName).length > 255 ||
    (!changedBranch && displayName === editing?.name) || (!editing && !branch) ||
    ((!editing || changedBranch) && !refs) ||
    (create && (!/^[a-f0-9]{40}$/.test(sha) || (!keys.has(fingerprint) && refs?.items.some(item => item.name === branch))))
  const apps = getBackend().apps

  async function more() {
    if (!refs?.nextCursor || loading) return
    setLoading(true)
    setFailed(false)
    try {
      const next = await apps.listEnvironmentBranches(appId, refs.nextCursor)
      const names = new Set(refs.items.map(item => item.name))
      setRefs({ ...next, items: [...refs.items, ...next.items.filter(item => !names.has(item.name))] })
    } catch { setFailed(true) } finally { setLoading(false) }
  }

  function save() {
    if (invalid) return
    const idempotencyKey = keys.get(fingerprint) ?? crypto.randomUUID()
    const rename = displayName === editing?.name ? {} : { name: displayName }
    ask({
      title: t(editing ? 'apps.environments.edit' : 'apps.environments.add'),
      subject: [displayName, branch, create && sha, ...selected].filter(Boolean).join(' · '),
      hint: [t('apps.environments.saveHint'), shared && t('apps.environments.shared')].filter(Boolean).join(' '),
      run: async () => {
        if (editing) return apps.patchEnvironment({ appId, appEnvironmentId: editing.appEnvironmentId }, changedBranch
          ? { ...rename, branch, expectedBindingRevision: editing.bindingRevision } : { name: displayName })
        // Reconcile a lost response only for an actually submitted request.
        update({ keys: new Map(keys).set(fingerprint, idempotencyKey) })
        const destination = await apps.createEnvironment(appId, { ...input, idempotencyKey })
        if (sourceId && optIn && selected.length) {
          return { source: { appId, appEnvironmentId: sourceId }, destination, keys: selected,
            versions: new Map(available.map(({ key, version }) => [key, version])) }
        }
      },
    })
  }

  return <div className="space-y-3 border-t border-border-soft pt-3">
    <label className="grid gap-1">{t('apps.environments.name')}
      <Input value={name} onChange={event => {
        const value = event.target.value
        const slug = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
        update({ name: value, ...(!editing && !draft.branchEdited && slug ? { newBranch: slug } : {}) })
      }} />
    </label>
    {duplicate && <p className="text-destructive">{t('apps.environments.duplicate')}</p>}
    {!editing && <label className={controls}>
      <input type="checkbox" checked={create} onChange={event => update({ create: event.target.checked })} />
      {t('apps.environments.newBranch')}
    </label>}
    {create ? <>
      <label className="grid gap-1">{t('apps.environments.branch')}
        <Input className="font-mono" value={newBranch} onChange={event => update({ newBranch: event.target.value, branchEdited: true })} />
      </label>
      <label className="grid gap-1">{t('apps.environments.baseBranch')}
        <select aria-label={t('apps.environments.baseBranch')} className={selectStyle}
          value={refs?.items.some(row => row.name === draft.baseBranch && row.sha === sha) ? draft.baseBranch : ''}
          onChange={event => {
            const source = refs?.items.find(row => row.name === event.target.value)
            update({ baseBranch: source?.name, sha: source?.sha ?? '' })
          }}>
          <option value="">{t('apps.environments.manualSha')}</option>
          {refs?.items.map(row => <option key={row.name} value={row.name}>{row.name} · {row.sha.slice(0, 8)}</option>)}
        </select>
      </label>
      {refs?.nextCursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => void more()}>
        {t('apps.environments.more')}
      </Button>}
      {failed && <p role="alert">{t('apps.environments.remote')}</p>}
      <label className="grid gap-1">{t('apps.environments.sha')}
        <Input className="font-mono" value={sha} onChange={event => update({ baseBranch: undefined, sha: event.target.value.trim() })} />
      </label>
    </> : refs && <div className={controls}>
      <label className={controls}>{t('apps.environments.branch')}
        <select className={selectStyle + ' font-mono'} aria-label={t('apps.environments.branch')} value={existing}
          onChange={event => update({ existing: event.target.value })}>
          <option value="" disabled>{t('apps.environments.chooseBranch')}</option>
          {existing && !refs.items.some(item => item.name === existing) &&
            <option value={existing}>{existing}</option>}
          {refs.items.map(item => <option key={item.name} value={item.name}>{item.name} · {item.sha.slice(0, 8)}</option>)}
        </select>
      </label>
      {refs.nextCursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => void more()}>
        {t('apps.environments.more')}
      </Button>}
      {failed && <span role="alert">{t('apps.environments.failed')}</span>}
    </div>}
    {shared && <p>{t('apps.environments.shared')}</p>}
    {!editing && sourceId && available.length > 0 && <fieldset className="space-y-2">
      <label className={controls}>
        <input type="checkbox" checked={optIn} onChange={event => {
          setOptIn(event.target.checked)
          setSelected([])
        }} />{t('apps.environments.copy')}
      </label>
      {optIn && available.map(({ key }) => <label key={key} className={controls + ' font-mono'}>
        <input type="checkbox" checked={selected.includes(key)} onChange={event =>
          setSelected(event.target.checked ? [...selected, key] : selected.filter(item => item !== key))} />{key}
      </label>)}
    </fieldset>}
    <div className={controls}>
      <Button size="sm" disabled={invalid} onClick={save}>{t('apps.environments.save')}</Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
    </div>
  </div>
}
