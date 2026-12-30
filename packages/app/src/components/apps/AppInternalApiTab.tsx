import { isUuid } from '@/lib/apps/environment-target'
import { isSelectable } from '@/lib/apps/environment-selection'
import { isAppSummary } from '@/lib/apps/app-summary'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Dialog, DialogTitle, DialogContent, DialogDescription } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { AppRow, AppSummary } from '@/lib/backend/types'
import { getBackend } from '@/lib/backend'
import { useAppsStore } from '@/stores/apps-store'
import { useAuthStore } from '@/stores/auth-store'
import { useCurrentTeamStore } from '@/stores/current-team'
import type {
  AccessRequest,
  CatalogDetail,
  CatalogItem,
  Change,
  Confirmation,
  DocumentDiff,
  Diagnosis,
  EntryEvidence,
  EnvironmentCaller,
  EnvironmentProvider,
  OriginStatus,
} from '@/lib/backend/internal-api'

const api = () => getBackend().apps.internalApi
const card = 'space-y-2 rounded-[14px] border border-border bg-paper p-3 break-words'
const row = 'flex flex-wrap items-center gap-2'
const mono = 'font-mono text-[11.5px] break-all'
const useLabel = () => {
  const { t } = useTranslation()
  return (key: string) => t('internalApi.' + key)
}
type Scope = { teamId: string; appId?: string; userId: string }

export function InternalApiDialog({
  teamId,
  appId,
  close,
}: {
  teamId: string
  appId?: string
  close: () => void
}) {
  const current = useCurrentTeamStore((s) => s.team?.id)
  const user = useAuthStore((s) => s.loading ? undefined : s.session?.user)
  const member = useCurrentTeamStore((s) => s.currentMember)
  const teamUserId = useCurrentTeamStore((s) => s.teamUserId)
  const loading = useCurrentTeamStore((s) => s.loading)
  const app = useAppsStore((s) => s.items.find((item) => item.id === appId && item.teamId === teamId))
  const l = useLabel()
  if ((app && isAppSummary(app)) || !user || user.isAnonymous || current !== teamId || teamUserId !== user.id || !member || loading) return null
  const context = JSON.stringify([
    member.id, member.role, member.roles,
    app?.relationship, app?.canManageDeployment, app?.updatedAt, app?.fcStatus,
  ])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent className="flex max-h-[85vh] flex-col gap-2 sm:max-w-3xl">
        <DialogTitle className="text-[15px]">{l('title')}</DialogTitle>
        <DialogDescription className="text-[12px]">{l('intro')}</DialogDescription>
        <AppInternalApiTab key={context} teamId={teamId} userId={user.id} appId={appId} />
      </DialogContent>
    </Dialog>
  )
}

// Every query lives in a keyed subtree. A late reply cannot outlive its team,
// account, app, page, or selected operation.
function Read<T>({ load, children, errorLabel = 'readError' }: {
  load: () => Promise<T>
  children: (data: T) => React.ReactNode
  errorLabel?: string
}) {
  const l = useLabel()
  const [query] = React.useState(() => load)
  const [result, set] = React.useState<{ data: T } | { failed: true }>()
  React.useEffect(() => {
    let active = true
    query().then(
      (data) => {
        if (active) set({ data })
      },
      () => {
        if (active) set({ failed: true })
      },
    )
    return () => {
      active = false
    }
  }, [query])
  if (!result) return <p role="status">{l('loading')}</p>
  return 'failed' in result ? <p role="alert">{l(errorLabel)}</p> : <>{children(result.data)}</>
}
type Submit = (run: () => Promise<unknown>) => void
const SubmitContext = React.createContext<Submit>(() => {})
function Action({
  name,
  run,
  disabled,
  confirm = false,
}: {
  name: string
  run: () => Promise<unknown>
  disabled?: boolean
  confirm?: boolean
}) {
  const l = useLabel()
  const submit = React.useContext(SubmitContext)
  const [armed, set] = React.useState(false)
  return (
    <span className={row}>
      <Button
        size="sm"
        variant="outline"
        type="button"
        disabled={disabled}
        onClick={() => {
          if (confirm && !armed) set(true)
          else submit(run)
        }}
      >
        {armed && l('confirm')}
        {l(name)}
      </Button>
      {armed && (
        <Button size="sm" variant="ghost" onClick={() => set(false)}>
          {l('back')}
        </Button>
      )}
    </span>
  )
}
function Check({
  checked,
  change,
  children,
  disabled,
}: {
  checked: boolean
  change: (value: boolean) => void
  children: React.ReactNode
  disabled?: boolean
}) {
  return (
    <label className={row}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => change(e.target.checked)}
      />
      {children}
    </label>
  )
}
type View = 'origin' | 'credentials' | 'catalog' | 'documents' | 'requests' | 'inbox' | 'confirmations'
export function AppInternalApiTab(scope: Scope) {
  return <Workspace key={JSON.stringify([scope.teamId, scope.userId, scope.appId])} {...scope} />
}
// The app list does not carry deployment permissions. Recheck detail on
// return or list replacement, keeping the existing revoke controls mounted.
function AppPermission({
  appId, teamId, children,
}: {
  appId: string
  teamId: string
  children: (admin?: string, name?: string, check?: React.ReactNode) => React.ReactNode
}) {
  const l = useLabel()
  const { t } = useTranslation()
  const [unavailable, setUnavailable] = React.useState(false)
  const listed = useAppsStore((s) => s.items.find((item) => item.id === appId && item.teamId === teamId))
  const [detail, setDetail] = React.useState<AppRow | null>()
  const [focused, setFocused] = React.useState(() => !document.hidden)
  const [revision, recheck] = React.useReducer((n) => n + 1, 0)
  const [verified, setVerified] = React.useState<{ revision: number; listed?: AppRow | AppSummary }>()

  React.useEffect(() => {
    const blur = () => setFocused(false)
    const focus = () => {
      if (document.hidden) return
      setFocused(true)
      recheck()
    }
    const visibility = () => document.hidden ? blur() : focus()
    window.addEventListener('blur', blur)
    window.addEventListener('focus', focus)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('blur', blur)
      window.removeEventListener('focus', focus)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])

  React.useEffect(() => {
    if (!focused) return
    let active = true
    setUnavailable(false)
    getBackend().apps.getApp(appId, { includeOriginSecurity: false }).then(
      (app) => {
        if (!active) return
        setDetail(app)
        setVerified({ revision, listed })
      },
      (error) => {
        if (!active) return
        setVerified(undefined)
        const status = error?.status
        if (!status || status === 408 || status === 429 || status >= 500) {
          // A failed background read cannot authorize a new report. Preserve
          // the existing revoke action, which rechecks access on the server.
          setUnavailable(true)
        } else {
          setDetail(null)
        }
      },
    )
    return () => { active = false }
  }, [appId, focused, listed, revision])

  const retry = focused && unavailable && (
    <div role="alert" className={row}>
      {l('readError')}
      <Button type="button" size="sm" variant="outline" onClick={recheck}>
        {t('common.retry')}
      </Button>
    </div>
  )
  if (detail === undefined) return retry || <p role="status">{l('loading')}</p>
  if (!detail || detail.teamId !== teamId || detail.id !== appId) return <p role="alert">{l('readError')}</p>
  const admin = detail.canManageDeployment === true ? appId : undefined
  const current = focused && verified?.revision === revision && verified.listed === listed
  const check = admin && current && <EntryCheck app={admin} expire={recheck} />
  return children(admin, detail.name, retry || check)
}

function Workspace({ teamId, userId, appId }: Scope) {
  const l = useLabel()
  const [view, select] = React.useState<View>('catalog')
  const [revision, refresh] = React.useReducer((n) => n + 1, 0)
  const [status, set] = React.useState<'busy' | 'saved' | 'changeRejected' | 'writeError' | 'capacity' | null>(null)
  const locked = React.useRef(false)
  const submit: Submit = async (run) => {
    if (locked.current) return
    locked.current = true
    set('busy')
    try {
      await run()
      set('saved')
      refresh()
    } catch (error) {
      if (view === 'origin') {
        set(error && typeof error === 'object' && 'status' in error && error.status === 409
          ? 'changeRejected' : 'writeError')
        return
      }
      refresh()
      set(
        error instanceof Error &&
          ['Internal API provider capacity reached', 'app_api_provider_limit'].includes(error.message)
          ? 'capacity'
          : 'writeError',
      )
    } finally {
      locked.current = false
    }
  }
  function content(admin?: string, name?: string, check?: React.ReactNode) {
    const tabs: View[] = admin
      ? ['catalog', 'origin', 'documents', 'requests', 'inbox', 'credentials', 'confirmations']
      : ['catalog', 'origin', 'credentials', 'confirmations']
    const current = tabs.includes(view) ? view : 'catalog'
    return (
      <>
        {admin && (
          <div>
            {name} · <span className={mono}>{admin}</span>{current !== 'origin' && <> · {l('single')}</>}
          </div>
        )}
        {status !== 'busy' && current !== 'origin' && check}
        <nav className={row}>
          {tabs.map((v) => (
            <Button
              key={v}
              size="sm"
              variant={v === current ? 'secondary' : 'ghost'}
              aria-pressed={v === current}
              onClick={() => {
                select(v)
                set(null)
              }}
            >
              {l(v)}
            </Button>
          ))}
          <Button
            size="sm"
            variant="outline"
            className="ml-auto"
            onClick={() => {
              refresh()
              set(null)
            }}
          >
            {l('refresh')}
          </Button>
        </nav>
        <div key={current}>
          {current === 'catalog' && <Catalog team={teamId} admin={admin} />}
          {current === 'origin' && (appId ? (
            <OriginPicker team={teamId} appId={appId} />
          ) : (
            <AppPicker team={teamId} label="providerApp">
              {id => <OriginPicker team={teamId} appId={id} />}
            </AppPicker>
          ))}
          {admin && current === 'documents' && <Documents app={admin} />}
          {admin && (current === 'inbox' || current === 'requests') && (
            <Requests app={admin} kind={current} />
          )}
          {current === 'credentials' && <section className={card}><CallerPicker team={teamId} /></section>}
          {current === 'confirmations' && <Confirmations team={teamId} user={userId} />}
        </div>
      </>
    )
  }
  return (
    <SubmitContext.Provider value={submit}>
      <fieldset disabled={status === 'busy'} className="min-w-0 space-y-3 overflow-y-auto text-[12.5px]">
        {status && <p role={status === 'writeError' || status === 'changeRejected' ? 'alert' : 'status'}>{l(status)}</p>}
        <div key={revision} className="space-y-3">
          {appId ? (
            <AppPermission appId={appId} teamId={teamId}>{content}</AppPermission>
          ) : (
            content()
          )}
        </div>
      </fieldset>
    </SubmitContext.Provider>
  )
}
function Next({ cursor, next }: { cursor: string | null; next: (cursor: string) => void }) {
  const l = useLabel()
  return cursor ? (
    <Button size="sm" variant="outline" onClick={() => next(cursor)}>
      {l('next')}
    </Button>
  ) : null
}
function Catalog({ team, admin }: { team: string; admin?: string }) {
  const l = useLabel()
  const [query, set] = React.useState('')
  const [q, search] = React.useState('')
  const [cursor, page] = React.useState('')
  const [selected, open] = React.useState<CatalogItem>()
  if (selected)
    return (
      <div className="space-y-2">
        <Button size="sm" variant="ghost" onClick={() => open(undefined)}>
          {l('back')}
        </Button>
        <Read load={async () => {
          const op = await api().detail(team, selected.id, selected.appEnvironmentId ?? undefined)
          if (op.id !== selected.id || op.appId !== selected.appId ||
            (op.appEnvironmentId ?? null) !== (selected.appEnvironmentId ?? null) ||
            op.path !== selected.path || op.method !== selected.method) throw new Error('Catalog scope changed')
          return op
        }}>
          {(op) => (
            <div className={card}>
              <strong>
                {op.appName} · {op.appId}
                {op.appEnvironmentId && <span className={mono}> · {l('targetEnvironment')} {op.appEnvironmentId}</span>}
              </strong>
              <p className={mono}>
                {op.method} {op.path} · v{op.version}
              </p>
              <p>
                {op.summary} {op.description}
              </p>
              <details>
                <summary>{l('schemas')}</summary>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-[11px]">
                  {JSON.stringify(
                    {
                      operationId: op.operationId,
                      parameters: op.parameters,
                      requestBody: op.requestBody,
                      responses: op.responses,
                    },
                    null,
                    2,
                  )}
                </pre>
              </details>
              <EnvironmentAccess team={team} op={op} />
              {!op.appEnvironmentId && admin &&
                (admin === op.appId ? <Provider app={admin} id={op.id} /> : <Caller app={admin} op={op} />)}
            </div>
          )}
        </Read>
      </div>
    )
  return (
    <div className="space-y-2">
      <form
        className={row}
        onSubmit={(e) => {
          e.preventDefault()
          search(query.trim())
          page('')
        }}
      >
        <Input
          aria-label={l('search')}
          className="flex-1"
          placeholder={l('search')}
          maxLength={200}
          value={query}
          onChange={(e) => set(e.target.value)}
        />
        <Button size="sm" variant="outline">
          {l('search')}
        </Button>
      </form>
      <Read key={JSON.stringify([q, cursor])} load={() => api().catalog(team, q, cursor)}>
        {(data) => (
          <>
            {!data.items.length && <p>{l('empty')}</p>}
            {data.items.map((op) => (
              <button
                key={JSON.stringify([op.id, op.appEnvironmentId])}
                className="block w-full rounded-lg px-3 py-2 text-left hover:bg-selected"
                onClick={() => open(op)}
              >
                <span className="font-semibold">{op.appName}</span> ·{' '}
                <span className={mono}>
                  {op.method} {op.path}
                </span>
                <span className="ml-2 text-muted-foreground">
                  {l('published')} v{op.version} · {l(op.deploymentState)}
                </span>
                {op.appEnvironmentId && (
                  <span className={mono}> · {l('targetEnvironment')} {op.appEnvironmentId}</span>
                )}
                <span className="block break-words">{op.summary}</span>
              </button>
            ))}
            <Next cursor={data.nextCursor} next={page} />
          </>
        )}
      </Read>
    </div>
  )
}
// A partial response from a mixed-version server must not break the surrounding
// workspace (including revoke) or expose arbitrary server text as a label.
function validEvidence(value: EntryEvidence) {
  return value &&
    [true, false, null].includes(value.namespaceReserved) &&
    ['protected', 'legacy_unverified', 'drift', 'unavailable'].includes(value.originStatus) &&
    ['probe_passed', 'risk_accepted', 'unverified', null].includes(value.guardStatus) &&
    typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt)) &&
    Array.isArray(value.reasons)
}

function EntryCheck({ app, expire }: { app: string; expire: () => void }) {
  const l = useLabel()
  const [result, setResult] = React.useState<EntryEvidence | 'loading' | 'failed'>()
  const pending = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => {
    clearTimeout(pending.current)
    pending.current = undefined
  }, [])

  React.useEffect(() => {
    if (typeof result !== 'object') return
    const expiry = setTimeout(expire, 30_000)
    return () => clearTimeout(expiry)
  }, [result, expire])

  async function check() {
    if (pending.current !== undefined) return
    setResult('loading')
    const timer = setTimeout(() => {
      pending.current = undefined
      setResult('failed')
    }, 15_000)
    pending.current = timer
    try {
      const evidence = await api().entryEvidence(app)
      if (pending.current === timer) setResult(validEvidence(evidence) ? evidence : 'failed')
    } catch (error) {
      if (pending.current !== timer) return
      setResult('failed')
      if (error && typeof error === 'object' && 'status' in error &&
        (error.status === 401 || error.status === 403)) expire()
    } finally {
      clearTimeout(timer)
      if (pending.current === timer) pending.current = undefined
    }
  }

  return (
    <section className={card}>
      <Button type="button" size="sm" variant="outline" disabled={result === 'loading'} onClick={check}>
        {l('checkEntry')}
      </Button>
      {result === 'loading' && <p role="status">{l('loading')}</p>}
      {result === 'failed' && <p role="alert">{l('entryFailed')}</p>}
      {typeof result === 'object' && (
        <>
          <p>{l('checkedAt')} <time className={mono}>{result.checkedAt}</time></p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt>{l('publicPath')}</dt>
            <dd>
              {result.namespaceReserved == null
                ? l('namespaceUnknown')
                : result.namespaceReserved ? l('namespaceReserved') : l('namespaceOpen')}
            </dd>
            <dt>{l('originConfig')}</dt>
            <dd>{result.originStatus === 'unavailable' ? l('originMissing') : l(result.originStatus)}</dd>
            <dt>{l('guardReceipt')}</dt>
            <dd>{l(result.guardStatus ?? 'guardMissing')}</dd>
          </dl>
          {result.reasons
            .filter((reason) => ['public_url', 'extra_trigger', 'domain_alias'].includes(reason))
            .map((reason) => <p key={reason}>{l(reason)}</p>)}
          <p className="text-muted-foreground">{l('receiptSource')}</p>
          <p className="text-ink-2">{l('entryAdvice')}</p>
        </>
      )}
    </section>
  )
}
function EnvironmentPicker({
  appId, label, children, only,
}: {
  appId: string
  label: string
  only?: string | null
  children: (environmentId: string) => React.ReactNode
}) {
  const l = useLabel()
  const [id, select] = React.useState('')
  return (
    <Read load={() => getBackend().apps.listAppEnvironments(appId)}>
      {({ items }) => (
        <>
          <label className={row}>
            {l(label)}
            <select aria-label={l(label)} className={picker} value={id} onChange={e => select(e.target.value)}>
              <option value="">{l('chooseEnvironment')}</option>
              {items.filter(env => isSelectable(env) && (only == null || env.appEnvironmentId === only)).map(env => (
                <option key={env.appEnvironmentId} value={env.appEnvironmentId}>
                  {env.name} · {env.appEnvironmentId}
                </option>
              ))}
            </select>
          </label>
          {id && (only == null || id === only) && <React.Fragment key={id}>{children(id)}</React.Fragment>}
        </>
      )}
    </Read>
  )
}

function EnvironmentAdmin({
  appId, id, team, children,
}: {
  appId: string
  id: string
  team: string
  children: React.ReactNode
}) {
  const l = useLabel()
  return (
    <Read load={() => getBackend().apps.getApp(appId, { appEnvironmentId: id, includeOriginSecurity: false })}>
      {detail => detail?.id === appId && detail.teamId === team && detail.appEnvironmentId === id &&
        detail.canManageDeployment === true ? children : <p>{l('environmentAdminRequired')}</p>}
    </Read>
  )
}

const picker = 'min-w-0 max-w-full rounded-lg border border-border bg-paper px-2 py-1 text-[12px]'
function AppPicker({ team, label, exclude, children }: {
  team: string
  label: string
  exclude?: string
  children: (appId: string) => React.ReactNode
}) {
  const l = useLabel()
  const apps = useAppsStore(s => s.items)
  const choices = apps.filter(a => a.teamId === team && a.id !== exclude)
  const [app, select] = React.useState('')
  const id = choices.find(a => a.id === app)?.id
  return (
    <>
      <label className={row}>
        {l(label)}
        <select className={picker} aria-label={l(label)} value={id ?? ''} onChange={e => select(e.target.value)}>
          <option value="">{l('chooseApp')}</option>
          {choices.map(a => <option key={a.id} value={a.id}>{a.name} · {a.id}</option>)}
        </select>
      </label>
      {id && <React.Fragment key={id}>{children(id)}</React.Fragment>}
    </>
  )
}

function OriginPicker({ team, appId }: { team: string; appId: string }) {
  return (
    <EnvironmentPicker appId={appId} label="targetEnvironment">
      {id => (
        <EnvironmentAdmin appId={appId} id={id} team={team}>
          <OriginPanel target={{ targetAppId: appId, targetAppEnvironmentId: id }} />
        </EnvironmentAdmin>
      )}
    </EnvironmentPicker>
  )
}

function CallerPicker({ team, op, target }: { team: string } & (
  { op: CatalogDetail; target: string } | { op?: undefined; target?: undefined }
)) {
  return (
    <AppPicker team={team} label="callerApp" exclude={op?.appId}>
      {id => (
        <EnvironmentPicker appId={id} label="callerEnvironment">
          {env => {
            const caller = { callerAppId: id, callerAppEnvironmentId: env }
            return op ? (
              <GrantCheck caller={caller} op={op} target={target} />
            ) : (
              <EnvironmentAdmin appId={id} id={env} team={team}>
                <CredentialCheck caller={caller} />
              </EnvironmentAdmin>
            )
          }}
        </EnvironmentPicker>
      )}
    </AppPicker>
  )
}

function EnvironmentAccess({ team, op }: { team: string; op: CatalogDetail }) {
  const l = useLabel()
  const [open, toggle] = React.useReducer(v => !v, false)
  return (
    <section className={card}>
      <Button size="sm" variant="outline" aria-expanded={open} onClick={toggle}>
        {l('environmentAccess')}
      </Button>
      {open && (
        <EnvironmentPicker appId={op.appId} label="targetEnvironment" only={op.appEnvironmentId}>
          {id => (
            <EnvironmentAdmin appId={op.appId} id={id} team={team}>
              <CallerPicker team={team} op={op} target={id} />
            </EnvironmentAdmin>
          )}
        </EnvironmentPicker>
      )}
    </section>
  )
}

// The selection keys above scope both readback and confirmation. A 202 clears
// the previous receipt. Only a new metadata read may report confirmation.
function EnvironmentCheck<T>({ load, children }: { load: () => Promise<T>; children: (data: T) => React.ReactNode }) {
  const l = useLabel()
  const [revision, refresh] = React.useReducer(n => n + 1, 0)
  const [state, set] = React.useState<'busy' | 'accepted' | 'writeError' | 'changeRejected'>()
  const pending = React.useRef(false)
  const submit: Submit = async run => {
    if (pending.current) return
    pending.current = true
    set('busy')
    try {
      await run()
      set('accepted')
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
      set(typeof status === 'number' && [401, 403, 404, 409, 422].includes(status) ? 'changeRejected' : 'writeError')
    } finally {
      pending.current = false
    }
  }
  return (
    <SubmitContext.Provider value={submit}>
      <p className="text-muted-foreground">{l('notTested')}</p>
      <Button size="sm" variant="outline" disabled={state === 'busy'} onClick={() => { set(undefined); refresh() }}>
        {l('checkConnection')}
      </Button>
      {state ? <p role={state === 'writeError' || state === 'changeRejected' ? 'alert' : 'status'}>{l(state)}</p> : (
        <Read key={revision} load={load} errorLabel="environmentCheckFailed">{children}</Read>
      )}
    </SubmitContext.Provider>
  )
}

const grantLabels = {
  accepted: 'configuring', pending_deployment: 'waiting_deploy', publication_confirmed: 'confirmed',
  revoking: 'withdrawal_pending', denial_verified: 'denialVerified', revocation_confirmed: 'revoked',
}
function GrantCheck({ caller, op, target }: { caller: EnvironmentCaller; op: CatalogDetail; target: string }) {
  const l = useLabel()
  const provider = { targetAppId: op.appId, targetAppEnvironmentId: target }
  const input = { ...provider, ...caller, operationId: op.id, method: op.method, path: op.path }
  return (
    <EnvironmentCheck load={async () => {
      const receipt = await api().checkEnvironmentGrant(input)
      const grant = receipt.grant
      if (grant !== null && (typeof grant.edgeId !== 'string' || !grant.edgeId ||
        typeof grant.status !== 'string' || !Object.prototype.hasOwnProperty.call(grantLabels, grant.status))) throw new Error('Invalid grant receipt')
      return receipt
    }}>
      {({ grant }) => (
        <>
          <p className={mono}>{caller.callerAppEnvironmentId} → {target} · {op.method} {op.path}</p>
          <p>{l(grant === null ? 'notGranted' : grantLabels[grant.status] ?? 'unknown')}</p>
          <p>{l('environmentImpact')}</p>
          {grant === null || grant.status === 'revocation_confirmed' || grant.status === 'denial_verified' ? (
            <Action confirm name="grantEnvironment" run={() => api().grantEnvironment(input)} />
          ) : ['accepted', 'pending_deployment', 'publication_confirmed'].includes(grant.status) && (
            <Action confirm name="revokeEnvironment" run={() => api().revokeEnvironment(provider, grant.edgeId)} />
          )}
        </>
      )}
    </EnvironmentCheck>
  )
}

function CredentialCheck({ caller }: { caller: EnvironmentCaller }) {
  const l = useLabel()
  return (
    <EnvironmentCheck load={async () => {
      const key = await api().environmentKeyStatus(caller)
      if (!Number.isSafeInteger(key.affectedEdges) || key.affectedEdges < 0 ||
        typeof key.reservationId !== 'string' || !key.reservationId ||
        !['available', 'pending_deployment', 'disabling'].includes(key.status)) throw new Error('Invalid credential status')
      return key
    }}>
      {key => (
        <>
          <p>{l('affectedEdges')} · {key.affectedEdges}</p>
          {key.status === 'pending_deployment' && <p>{l('waiting_deploy')}</p>}
          {key.status === 'disabling' && <p>{l('disabling')}</p>}
          {(key.status === 'disabling' || (key.status === 'available' && key.affectedEdges > 0)) && (
            <>
              <p>{l('rotationImpact')}</p>
              <Action
                confirm
                name={key.status === 'disabling' ? 'renewApproval' : 'reauthorize'}
                run={() => api().reauthorizeEnvironment(caller, key.reservationId)}
              />
            </>
          )}
        </>
      )}
    </EnvironmentCheck>
  )
}

function Guard() {
  const l = useLabel()
  return <p className="rounded-lg bg-panel p-2 text-ink-2">{l('guard')}</p>
}
function Provider({ app, id }: { app: string; id: string }) {
  const l = useLabel()
  const [caller, set] = React.useState('')
  return (
    <Read load={() => api().preview(app, id)}>
      {(b) => (
        <>
          <div>
            {l('existing')} · {l(b.state)} · {l(b.preparationState ?? 'unknown')}
          </div>
          <p>
            {l('gateway')} ·{' '}
            {(b.preparationState === 'ready' || b.preparationState === 'disabled') &&
            b.desiredGeneration != null &&
            b.appliedGeneration != null &&
            b.appliedGeneration >= b.desiredGeneration
              ? l('gateway_confirmed')
              : l('unknown')}
          </p>
          {!b.enabled && <p>{l('notGranted')}</p>}
          {b.enabled &&
            b.callerAppIds.map((c) => (
              <div className={row} key={c}>
                <span className={mono}>{c}</span>
                {b.bound && b.state === 'active' && (
                  <Action confirm name="revoke" run={() => api().revoke(app, b, c)} />
                )}
              </div>
            ))}
          <p>{l('revoking')}</p>
          {b.state === 'active' && (
            <>
              <Guard />
              <p>{l('deploy')}</p>
              {!b.bound && b.routeVersion > 0 ? (
                <Action confirm name="bind" run={() => api().change(app, b, 'bind')} />
              ) : (
                <>
                  <div className={row}>
                    <Input
                      className="flex-1"
                      placeholder={l('caller')}
                      aria-label={l('caller')}
                      value={caller}
                      onChange={(e) => set(e.target.value.trim())}
                    />
                    <Action
                      key={caller}
                      name="grant"
                      confirm
                      disabled={!caller || caller === app || (b.enabled && b.callerAppIds.includes(caller))}
                      run={() => api().grant(app, b, caller)}
                    />
                  </div>
                  <Action confirm name="retire" run={() => api().change(app, b, 'retire')} />
                </>
              )}
            </>
          )}
        </>
      )}
    </Read>
  )
}
function Caller({ app, op }: { app: string; op: CatalogDetail }) {
  const l = useLabel()
  const [purpose, set] = React.useState('')
  return (
    <>
      <p>{l('deploy')}</p>
      <Read load={() => api().access(app, op.id)}>
        {(b) =>
          b.granted ? (
            <Action confirm name="withdraw" run={() => api().withdraw(app, b)} />
          ) : (
            b.state === 'active' && (
              <div className={row}>
                <Input
                  className="flex-1"
                  aria-label={l('purpose')}
                  placeholder={l('purpose')}
                  value={purpose}
                  maxLength={1000}
                  onChange={(e) => set(e.target.value)}
                />
                <Action
                  name="create"
                  disabled={!purpose.trim()}
                  run={() => api().create(app, op.appId, [op.id], purpose.trim())}
                />
              </div>
            )
          )
        }
      </Read>
      <Read load={() => api().diagnose(app, op.id)}>{(d) => <Status data={d} />}</Read>
    </>
  )
}
function Status({ data: d }: { data: Diagnosis }) {
  const l = useLabel()
  return (
    <>
      <dl className="grid gap-2 sm:grid-cols-2">
        {[
          ['desired', d.desired ? 'granted' : 'notGranted'],
          [
            'deployment',
            d.waitingDeployment ? 'waiting_' + d.waitingDeployment : (d.preparationState ?? 'unknown'),
          ],
          ['gateway', d.reason],
          ['publication', d.publicationState ?? 'unknown'],
          ['effective', d.effective === null ? 'unknown' : d.effective ? 'applied' : 'notApplied'],
          ['dataPlane', 'trafficUnverified'],
          ['deploymentGuard', d.guardStatus ?? 'unknown'],
          ['probe', 'notTested'],
        ].map(([label, value]) => (
          <div key={label} className={card}>
            <dt className="text-muted-foreground">{l(label)}</dt>
            <dd>{l(value)}</dd>
          </div>
        ))}
        {d.publicationState === 'confirmed' && d.observedAt && (
          <div className={card}>
            <dt className="text-muted-foreground">{l('observedAt')}</dt>
            <dd>
              <time className={mono} dateTime={d.observedAt}>
                {new Date(d.observedAt).toLocaleString()}
              </time>
            </dd>
          </div>
        )}
      </dl>
      <p>{l('revoking')}</p>
      {!d.guardStatus && <Guard />}
    </>
  )
}
function Changes({ changes }: { changes: Change[] }) {
  const l = useLabel()
  return (
    <section>
      <h3 className="font-semibold">{l('changes')}</h3>
      {changes.map((c) => (
        <div key={c.id} className="border-b border-border-soft py-2">
          {l(c.change)} ·{' '}
          <span className={mono}>
            {c.method} {c.path}
          </span>{' '}
          · {l('impact')} {c.affectedCallerCount}
          <p className={mono}>{c.callerAppIds?.join(', ')}</p>
        </div>
      ))}
    </section>
  )
}
const originStates = ['unconfigured', 'pending_deployment', 'pending', 'passed', 'failed', 'unknown']
const originFailures = ['binding', 'trigger', 'public', 'missing', 'wrong', 'positive', 'unavailable']

// Only fixed labels and formatted times may reach the UI, including on mixed-version servers.
function validOrigin(data: OriginStatus) {
  return data && originStates.includes(data.status) &&
    (data.failure === null || originFailures.includes(data.failure)) &&
    (data.checkedAt === null || (typeof data.checkedAt === 'string' && Number.isFinite(Date.parse(data.checkedAt)))) &&
    (data.status === 'unconfigured' ? data.revision === null :
      data.revision !== null && Number.isSafeInteger(data.revision) && data.revision > 0) &&
    (['unconfigured', 'pending_deployment'].includes(data.status) ? data.deploymentId === null : isUuid(data.deploymentId))
}

function OriginPanel({ target }: { target: EnvironmentProvider }) {
  const l = useLabel()
  const [revision, refresh] = React.useReducer(n => n + 1, 0)
  const [state, set] = React.useState<'busy' | 'writeError' | 'changeRejected'>()
  const [data, receive] = React.useState<OriginStatus | null>()
  const { targetAppId, targetAppEnvironmentId } = target
  React.useEffect(() => {
    if (state === 'busy' || data !== undefined) return
    let active = true
    api().originStatus({ targetAppId, targetAppEnvironmentId }).then(
      result => { if (active) receive(result) },
      () => { if (active) receive(null) },
    )
    return () => { active = false }
  }, [targetAppId, targetAppEnvironmentId, revision, state, data])
  const pending = React.useRef(false)
  const reload = () => {
    receive(undefined)
    set(undefined)
    refresh()
  }
  const submit: Submit = async run => {
    if (pending.current) return
    pending.current = true
    set('busy')
    receive(undefined)
    try {
      await run()
      set(undefined)
    } catch (error) {
      const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
      set(typeof status === 'number' && [401, 403, 404, 409, 422].includes(status) ? 'changeRejected' : 'writeError')
    } finally {
      pending.current = false
      refresh()
    }
  }

  return (
    <div className="space-y-2">
      <section className={card}>
        <div className={row}>
          <strong>{l('originCheck')}</strong>
          <Button size="sm" variant="outline" disabled={state === 'busy'} onClick={reload}>
            {l('refreshOrigin')}
          </Button>
        </div>
        {state && <p role={state === 'busy' ? 'status' : 'alert'}>{l(state)}</p>}
        {state !== 'busy' && (
          <SubmitContext.Provider value={submit}>
            {data === undefined ? <p role="status">{l('loading')}</p> :
              !data || !validOrigin(data) ? <p role="alert">{l('environmentCheckFailed')}</p> : (
                <>
                  <p role="status">{l('origin_' + data.status)}</p>
                  {data.revision !== null && (
                    <p><span>{l('originRevision')}</span> <span className={mono}>{data.revision}</span></p>
                  )}
                  {data.deploymentId && (
                    <p className="break-all">{l('originDeployment')} <span className={mono}>{data.deploymentId}</span></p>
                  )}
                  {data.checkedAt && <p>{l('checkedAt')} <time className={mono}>{new Date(data.checkedAt).toLocaleString()}</time></p>}
                  {data.failure && <p>{l('origin_' + data.failure)}</p>}
                  {(data.status === 'failed' || data.status === 'unknown') && <p role="alert">{l('originRisk')}</p>}
                  {data.revision !== null && (
                    <>
                      <p className="text-muted-foreground">{l('originImpact')}</p>
                      <div className={row}>
                        {data.deploymentId && (
                          <Action name="recheckOrigin" run={async () => receive(await api().recheckOrigin(target))} />
                        )}
                        <Action name="resetOrigin" confirm run={() => api().resetOrigin(target, data.revision!)} />
                      </div>
                    </>
                  )}
                </>
              )}
          </SubmitContext.Provider>
        )}
      </section>
      <fieldset disabled={state === 'busy'} className="min-w-0">
        <Documents app={target.targetAppId} environment={target.targetAppEnvironmentId} registered={reload}
          passed={!!data && validOrigin(data) && data.status === 'passed'} />
      </fieldset>
    </div>
  )
}

function Documents({ app, environment, registered, passed }: {
  app: string
  environment?: string
  registered?: () => void
  passed?: boolean
}) {
  const l = useLabel()
  const [content, set] = React.useState('')
  const [policy, setPolicy] = React.useState('')
  const [notes, setNotes] = React.useState('')
  const [visible, consent] = React.useState(false)
  const [diff, show] = React.useState<DocumentDiff>()
  const [busy, working] = React.useState(false)
  const [failed, fail] = React.useState(false)
  const active = React.useRef(false)
  React.useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  async function draft() {
    working(true)
    fail(false)
    consent(false)
    show(undefined)
    try {
      const validation = await api().validate(app, content, environment)
      if (!active.current) return
      const doc = await api().draft(app, content, validation.version, environment)
      if (!active.current) return
      registered?.()
      show(await api().diff(app, doc.documentId, environment))
    } catch {
      fail(true)
    } finally {
      working(false)
    }
  }
  // The version is app-wide. The environment diff marks even a sibling's existing operations as added.
  const blocked = !!environment && !passed && !!diff &&
    (!diff.baseVersion || diff.changes.some(c => c.change === 'added'))
  const removed = diff?.changes.filter((c) => c.change === 'removed' && c.retirementPreview) ?? []
  return (
    <div className={card}>
      {environment && <p>{l('originNotice')}</p>}
      <textarea
        className="h-32 w-full rounded-lg border p-2 font-mono text-[11.5px]"
        aria-label={l('content')}
        placeholder={l('content')}
        value={content}
        disabled={busy}
        onChange={(e) => {
          set(e.target.value)
          show(undefined)
        }}
      />
      <Button size="sm" variant="outline" disabled={!content.trim() || busy} onClick={draft}>
        {l('draft')}
      </Button>
      {failed && <p role="alert">{l('writeError')}</p>}
      {diff && (
        <>
          <p className={mono}>
            v{diff.baseVersion} → v{diff.version} · {diff.digest}
          </p>
          <Changes changes={diff.changes} />
          <Input
            value={policy}
            placeholder={l('policy')}
            aria-label={l('policy')}
            maxLength={2000}
            onChange={(e) => setPolicy(e.target.value)}
          />
          <Input
            value={notes}
            placeholder={l('notes')}
            aria-label={l('notes')}
            maxLength={2000}
            onChange={(e) => setNotes(e.target.value)}
          />
          {blocked && <p>{l('originRequired')}</p>}
          {!environment && <p>{l('namespaceNotice')}</p>}
          <Check checked={visible} change={consent}>
            {l('visibility')}
          </Check>
          <Action
            name="publish"
            disabled={blocked || !visible || !policy.trim() || !notes.trim()}
            run={() =>
              api().publish(app, diff.documentId, {
                ...(environment && { appEnvironmentId: environment }),
                expectedVersion: diff.version,
                digest: diff.digest,
                compatibilityPolicy: policy.trim(),
                migrationNotes: notes.trim(),
                confirmTeamVisibility: true,
                ...(removed.length
                  ? {
                      retirementPreviews: Object.fromEntries(
                        removed.map((c) => [c.id, c.retirementPreview!]),
                      ),
                    }
                  : {}),
              })
            }
          />
        </>
      )}
    </div>
  )
}
function Requests({ app, kind }: { app: string; kind: 'requests' | 'inbox' }) {
  const [cursor, page] = React.useState('')
  const l = useLabel()
  return (
    <Read key={cursor} load={() => api().requests(app, kind, cursor)}>
      {(data) => (
        <div className="space-y-2">
          {!data.items.length && <p>{l('empty')}</p>}
          {data.items.map((req) => (
            <RequestCard key={req.id} app={app} req={req} inbox={kind === 'inbox'} />
          ))}
          <Next cursor={data.nextCursor} next={page} />
        </div>
      )}
    </Read>
  )
}
function RequestCard({ app, req, inbox }: { app: string; req: AccessRequest; inbox: boolean }) {
  const l = useLabel()
  const [ids, set] = React.useState<string[]>([])
  const pending = req.status === 'pending'
  const canDecide = pending && inbox && !!req.previewToken
  return (
    <section className={card}>
      <p>
        {l('caller')} {req.callerAppId} → {l('target')} {req.targetAppId}
      </p>
      <p>
        {l('purpose')} · {req.purpose}
      </p>
      <p>
        {l(req.status === 'partial' ? 'partialApproval' : req.status)} ·{' '}
        <time className={mono}>{new Date(req.createdAt).toLocaleString()}</time>
      </p>
      {req.items.map((op) => {
        const id = op.operationId
        const label = (
          <span className={mono}>
            {op.method} {op.path} · v{op.documentVersion} · {l(op.unavailable ? 'unavailable' : op.status)}
          </span>
        )
        return canDecide ? (
          <Check
            key={id}
            disabled={op.unavailable}
            checked={ids.includes(id)}
            change={(checked) => set(checked ? [...ids, id] : ids.filter((x) => x !== id))}
          >
            {label}
          </Check>
        ) : (
          <div key={id}>
            {label}
            {!inbox && op.status === 'approved' && <RequestDiagnosis app={app} operation={id} />}
          </div>
        )
      })}
      {canDecide && (
        <>
          <p>{l('selection')}</p>
          <Guard />
          <p>{l('deploy')}</p>
          <div className={row}>
            <Action
              key={ids.join()}
              name="decision"
              confirm
              disabled={!ids.length}
              run={() => api().decision(app, req, ids)}
            />
            <Action name="reject" confirm run={() => api().decision(app, req, [])} />
          </div>
        </>
      )}
      {pending && !inbox && <Action name="cancel" confirm run={() => api().cancel(app, req)} />}
    </section>
  )
}
function RequestDiagnosis({ app, operation }: { app: string; operation: string }) {
  const l = useLabel()
  const [open, toggle] = React.useState(false)
  return (
    <details onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>{l('gateway')}</summary>
      {open && <Read load={() => api().diagnose(app, operation)}>{(d) => <Status data={d} />}</Read>}
    </details>
  )
}
function Confirmations({ team, user }: { team: string; user: string }) {
  const l = useLabel()
  const [id, inspect] = React.useState('')
  if (id)
    return (
      <div className="space-y-2">
        <Button size="sm" variant="ghost" onClick={() => inspect('')}>
          {l('back')}
        </Button>
        <Read key={id} load={() => api().confirmation(team, id)}>
          {(c) =>
            c.id === id && c.teamId === team && c.reviewerUserId === user && c.agentUserId !== user ? (
              <Review c={c} />
            ) : (
              <p>{l('ineligible')}</p>
            )
          }
        </Read>
      </div>
    )
  return (
    <Read load={() => api().confirmations(team)}>
      {(data) => (
        <div className="space-y-2">
          {!data.items.length && <p>{l('empty')}</p>}
          {data.items
            .filter((c) => c.teamId === team)
            .map((c) => (
              <div className={card} key={c.id}>
                <strong>{l(c.action)}</strong> · {c.appId} · {l(c.status)}
                <p className={mono}>
                  {l('expires')} {new Date(c.expiresAt).toLocaleString()}
                </p>
                <Button size="sm" variant="outline" onClick={() => inspect(c.id)}>
                  {l('inspect')}
                </Button>
              </div>
            ))}
        </div>
      )}
    </Read>
  )
}
function Review({ c }: { c: Confirmation }) {
  const l = useLabel()
  const [visible, consent] = React.useState(false)
  const [expired, expire] = React.useState(false)
  const end = Date.parse(c.expiresAt)
  React.useEffect(() => {
    if (!(end > Date.now())) return
    const interval = setInterval(() => {
      if (Date.now() >= end) expire(true)
    }, 1000)
    return () => clearInterval(interval)
  }, [end])
  if (expired || !(end > Date.now()) || c.status !== 'pending' || !c.digest || !c.agentUserId)
    return <p>{l('ineligible')}</p>
  const { preview: p, input, action } = c
  const publication = p.documentOperations
  const hasPublication =
    Array.isArray(publication) &&
    publication.length > 0 &&
    publication.every(
      (op) =>
        op?.appId === p.targetAppId &&
        typeof op.method === 'string' &&
        op.method.length > 0 &&
        typeof op.path === 'string' &&
        op.path.length <= 512 &&
        /^\/internal\/api\/[A-Za-z0-9_~.-]+(?:\/[A-Za-z0-9_~.-]+)*$/.test(op.path) &&
        !op.path.split('/').some(segment => segment === '.' || segment === '..') &&
        op.path !== '/internal/api/health' && op.path !== '/internal/api/v1/teamclu-readiness',
    )
  const purpose = input.purpose ?? p.request?.purpose
  const review = (choice: 'approve' | 'reject') => {
    if (choice === 'approve' && action === 'publish' && (!visible || !hasPublication)) return Promise.reject()
    if (Date.now() >= end) {
      expire(true)
      return Promise.reject()
    }
    return api().review(c.teamId, c.id, choice, c.digest)
  }
  return (
    <div className={card}>
      <h3 className="text-[13px] font-semibold">
        {l(action)} · {l('single')}
      </h3>
      <p>
        {l('agent')} {c.agentUserId} · {l('expires')} {new Date(end).toLocaleString()}
      </p>
      <p>
        {l('target')} {p.targetAppId} · v{p.publishedVersion}
      </p>
      {p.callerAppId && (
        <p>
          {l('caller')} {p.callerAppId}
        </p>
      )}
      {p.deployment?.appId === c.appId && (
        <p>
          {l(p.deployment.role === 'caller' ? 'caller' : 'target')} {p.deployment.appId} ·{' '}
          {l(p.deployment.state)} ·{' '}
          {l(
            p.deployment.requiresDeployment == null
              ? 'deploymentUnknown'
              : p.deployment.requiresDeployment
                ? 'deploymentRequired'
                : 'deploymentCurrent',
          )}
        </p>
      )}
      {purpose && (
        <p>
          {l('purpose')} · {purpose}
        </p>
      )}
      {p.operations.map((op) => (
        <div key={op.operationId} className="border-t py-2">
          <span className={mono}>
            {op.method} {op.path}
          </span>
          <p>
            {l('existing')} ·{' '}
            {(op.enabled && op.callerAppIds?.join(', ')) || l(op.granted ? 'granted' : 'notGranted')}
          </p>
          <p>
            {l('proposed')} ·{' '}
            {l(
              action === 'decision'
                ? input.approvedOperationIds?.includes(op.operationId)
                  ? 'grant'
                  : 'reject'
                : action,
            )}
          </p>
        </div>
      ))}
      {p.changes && <Changes changes={p.changes} />}
      {input.documentId && (
        <p className={mono}>
          {l('document')} · {input.documentId} · v{input.expectedVersion} · {input.digest}
        </p>
      )}
      {action === 'publish' && (
        <>
          <p>
            {l('policy')} · {input.compatibilityPolicy}
          </p>
          <p>
            {l('notes')} · {input.migrationNotes}
          </p>
          {hasPublication ? (
            <section>
              <h4 className="font-semibold">{l('publicPreview')}</h4>
              <pre
                dir="ltr"
                className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-panel p-2 font-mono text-[11px]"
              >
                {JSON.stringify(publication, null, 2)}
              </pre>
            </section>
          ) : (
            <p role="alert">{l('publicationMissing')}</p>
          )}
          <p>{l('namespaceNotice')}</p>
          <Check checked={visible} change={consent}>
            {l('visibility')}
          </Check>
        </>
      )}
      <p>{l('deploy')}</p>
      <p>{l('revoking')}</p>
      <Guard />
      <p className={mono}>
        {l('digest')} · {c.digest}
      </p>
      <div className={row}>
        <Action
          name="approve"
          disabled={action === 'publish' && (!visible || !hasPublication)}
          run={() => review('approve')}
        />
        <Action name="reject" run={() => review('reject')} />
      </div>
    </div>
  )
}
