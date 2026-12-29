import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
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
import type { EnvironmentOverview } from './AppEnvironmentPicker'

type Props = EnvironmentOverview & { app: AppRow | AppSummary }
type Action = { title: string; subject: string; hint: string; run: () => Promise<void> }
const selectStyle = 'min-w-0 rounded-[7px] border border-border bg-paper px-2 py-1.5 text-[13px] text-foreground'
const group = 'space-y-3 rounded-[14px] border border-border-soft bg-paper p-4'
const controls = 'flex flex-wrap items-center gap-2'

/** Mounted per verified scope and request. Never pass a summary to legacy runtime controls. */
export function ApplicationEnvironments({ app, scope, page, detail }: Props) {
  const { t } = useTranslation()
  const { appId } = scope
  const admin = app.environmentCapabilities?.canManageEnvironments === true
  const [bin, setBin] = React.useState<EnvironmentRecycleBin | null>(null)
  const [binError, setBinError] = React.useState(false)
  const [branches, setBranches] = React.useState<EnvironmentBranchPage | null>(null)
  const [remoteError, setRemoteError] = React.useState(false)
  const [editor, setEditor] = React.useState<'create' | EnvironmentChoice | null>(null)
  const [action, setAction] = React.useState<Action | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const writing = React.useRef(false)
  const apps = getBackend().apps
  const current = page?.items.find(row => row.appEnvironmentId === detail?.appEnvironmentId)
  const target = current && { appId, appEnvironmentId: current.appEnvironmentId }
  const offline = detail?.fcStatus === 'not_deployed' || detail?.fcStatus === 'uninstalled'
  const defaultTarget = current && [page?.defaultEnvironmentId, page?.defaultWorkEnvironmentId].includes(current.appEnvironmentId)
  const reload = () => useAppEnvironmentStore.getState().refreshObserved(scope)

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
      await action.run()
      // The first registration makes multi-environment mode sticky.
      if (scope.accountKey !== appsCacheKey(scope.teamId)) return
      reload()
      const state = useAppsStore.getState()
      if (app.environmentMode === 'pilot' && state.teamId === scope.teamId) {
        void state.load(scope.teamId, { force: true })
      }
    } catch (reason) {
      const status = (reason as { status?: number } | null)?.status
      setError(t(status === 409 ? 'apps.environments.conflict' : 'apps.environments.failed'))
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
      <section className={group}>
        <div className={controls}>
          <h2 className="mr-auto text-[15px] font-bold text-foreground">{t('apps.environments.title')}</h2>
          <Button size="sm" variant="ghost" onClick={reload}>{t('apps.environments.refresh')}</Button>
          {managed && <Button size="sm" variant="outline"
            onClick={() => openAppAccess(app, t('apps.environments.permissions'))}>{t('apps.environments.permissions')}</Button>}
          {managed && page && <Button size="sm" disabled={bin.atCapacity || !branches || !!editor}
            onClick={() => setEditor('create')}>{t('apps.environments.add')}</Button>}
        </div>
        {binError && <p role="alert">{t('apps.environments.binError')}</p>}
        {remoteError && <p>{t('apps.environments.remote')}</p>}
        {bin?.atCapacity && <p>{t('apps.environments.full')}</p>}
        {page && current && target && detail && status && <>
          <div className={controls}>
            <strong className="break-all text-[13px]">{current.name}</strong>
            <span className="break-all font-mono text-[12px]">{current.branch ?? t('apps.environments.unbound')}</span>
            <span className="mr-auto text-muted-foreground">{t(status.key, status.fallback)}</span>
            {targetAdmin && <Button size="sm" variant="outline" disabled={!!editor || (!branches && !remoteError)}
              onClick={() => setEditor(current)}>{t('apps.environments.edit')}</Button>}
            {detail.canManageDeployment === true && !offline && !!detail.fcStatus && (
              <Button size="sm" variant="outline" disabled={detail.fcStatus === 'uninstalling' || isDeployInFlight(detail)}
                onClick={() => ask({ title: t('apps.environments.undeploy'), subject: current.name,
                  hint: t('apps.environments.undeployHint'), run: () => apps.undeployEnvironment(target) })}>
                {t('apps.environments.undeploy')}
              </Button>
            )}
            {targetAdmin && offline && <Button size="sm" variant="outline" disabled={defaultTarget || page.items.length < 2}
              onClick={() => ask({ title: t('apps.environments.recycle'), subject: current.name,
                hint: t('apps.environments.recycleHint'), run: () => apps.recycleEnvironment(target) })}>
              {t('apps.environments.recycle')}
            </Button>}
          </div>
          {targetAdmin && offline && (defaultTarget || page.items.length < 2) && <p>{t('apps.environments.last')}</p>}
        </>}
        {managed && page && editor && <EnvironmentEditor appId={appId}
          editing={editor === 'create' ? null : editor} items={page.items} bin={bin} branches={branches}
          onCancel={() => { setEditor(null); setError('') }} ask={ask} />}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </section>
      {managed && page && page.items.length > 0 && <section className={group}>
        {(['open', 'work'] as const).map(kind => {
          const field = kind === 'open' ? 'defaultEnvironmentId' : 'defaultWorkEnvironmentId'
          const title = t(`apps.environments.${kind}`)
          const hint = t(`apps.environments.${kind}Hint`)
          return <div key={kind} className="space-y-1.5">
            <label className={controls}>{title}
              <select aria-label={title} className={selectStyle} value={page[field] ?? ''} onChange={event => {
                const next = page.items.find(row => row.appEnvironmentId === event.target.value)
                if (!next || next.appEnvironmentId === page[field]) return
                ask({ title, subject: next.name, hint, run: () => apps.setEnvironmentDefaults(appId, kind === 'open'
                  ? { defaultEnvironmentId: next.appEnvironmentId } : { defaultWorkEnvironmentId: next.appEnvironmentId }) })
              }}>
                <option disabled value="">{t('apps.environmentPicker.choose')}</option>
                {page.items.map(row => <option key={row.appEnvironmentId} value={row.appEnvironmentId}>{row.name}</option>)}
              </select>
            </label>
            <p className="text-[12px] text-muted-foreground">{hint}</p>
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

function EnvironmentEditor({ appId, editing, items, bin, branches, onCancel, ask }: {
  appId: string
  editing: EnvironmentChoice | null
  items: EnvironmentChoice[]
  bin: EnvironmentRecycleBin
  branches: EnvironmentBranchPage | null
  onCancel: () => void
  ask: (action: Action) => void
}) {
  const { t } = useTranslation()
  const [name, setName] = React.useState(editing?.name ?? '')
  const [existing, setExisting] = React.useState(editing?.branch ?? '')
  const [create, setCreate] = React.useState(false)
  const [newBranch, setNewBranch] = React.useState(() => 'env-' + crypto.randomUUID().slice(0, 8))
  const [sha, setSha] = React.useState('')
  const [refs, setRefs] = React.useState(branches)
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const keys = React.useRef(new Map<string, string>())
  const branch = (create ? newBranch : existing).trim()
  const displayName = name.trim()
  const others = items.filter(item => item !== editing)
  const duplicate = [...others, ...bin.items].some(item => item.name === displayName)
  const shared = !!branch && others.some(item => item.branch === branch)
  const changedBranch = branch !== (editing?.branch ?? '')
  const invalid = !displayName || duplicate || new TextEncoder().encode(displayName).length > 255 ||
    (!changedBranch && displayName === editing?.name) || (!editing && !branch) ||
    (create && (!/^[a-f0-9]{40}$/.test(sha) || refs?.items.some(item => item.name === branch)))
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
    const input = { name: displayName, branch, ...(create ? { createFromSha: sha } : {}) }
    const fingerprint = JSON.stringify(input)
    const idempotencyKey = keys.current.get(fingerprint) ?? crypto.randomUUID()
    keys.current.set(fingerprint, idempotencyKey)
    const rename = displayName === editing?.name ? {} : { name: displayName }
    ask({
      title: t(editing ? 'apps.environments.edit' : 'apps.environments.add'),
      subject: [displayName, branch, create && sha].filter(Boolean).join(' · '),
      hint: [t('apps.environments.saveHint'), shared && t('apps.environments.shared')].filter(Boolean).join(' '),
      run: () => editing
        ? apps.patchEnvironment({ appId, appEnvironmentId: editing.appEnvironmentId }, changedBranch
          ? { ...rename, branch, expectedBindingRevision: editing.bindingRevision } : { name: displayName })
        : apps.createEnvironment(appId, { ...input, idempotencyKey }),
    })
  }

  return <div className="space-y-3 border-t border-border-soft pt-3">
    <label className="grid gap-1">{t('apps.environments.name')}
      <Input value={name} onChange={event => setName(event.target.value)} />
    </label>
    {duplicate && <p className="text-destructive">{t('apps.environments.duplicate')}</p>}
    {!editing && <label className={controls}>
      <input type="checkbox" checked={create} onChange={event => setCreate(event.target.checked)} />
      {t('apps.environments.newBranch')}
    </label>}
    {create ? <>
      <label className="grid gap-1">{t('apps.environments.branch')}
        <Input className="font-mono" value={newBranch} onChange={event => setNewBranch(event.target.value)} />
      </label>
      <label className="grid gap-1">{t('apps.environments.sha')}
        <Input className="font-mono" value={sha} onChange={event => setSha(event.target.value.trim())} />
      </label>
    </> : refs && <div className={controls}>
      <label className={controls}>{t('apps.environments.branch')}
        <select className={selectStyle + ' font-mono'} aria-label={t('apps.environments.branch')} value={existing}
          onChange={event => setExisting(event.target.value)}>
          <option value="" disabled>{t('apps.environments.chooseBranch')}</option>
          {editing?.branch && !refs.items.some(item => item.name === editing.branch) &&
            <option value={editing.branch}>{editing.branch}</option>}
          {refs.items.map(item => <option key={item.name} value={item.name}>{item.name} · {item.sha.slice(0, 8)}</option>)}
        </select>
      </label>
      {refs.nextCursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => void more()}>
        {t('apps.environments.more')}
      </Button>}
      {failed && <span role="alert">{t('apps.environments.failed')}</span>}
    </div>}
    {shared && <p>{t('apps.environments.shared')}</p>}
    {!editing && <label className={controls + ' text-muted-foreground'}>
      <input type="checkbox" disabled />{t('apps.environments.copy')}
    </label>}
    <div className={controls}>
      <Button size="sm" disabled={invalid} onClick={save}>{t('apps.environments.save')}</Button>
      <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
    </div>
  </div>
}
