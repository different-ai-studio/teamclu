import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import { ModelPickerCommand } from '@/components/model/ModelPickerCommand'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { loadDeviceModelOptions, type DeviceModelOption } from '@/lib/agent/device-default-models'
import { Button } from '@/components/ui/button'
import { isInSupportSession } from '@/lib/admin/support-session'
import { getSession } from '@/lib/auth/session-store'
import { getBackend } from '@/lib/backend'
import type { EnvironmentRequest, EnvironmentRequestPage } from '@/lib/backend/types'
import type { AppTarget } from '@/lib/apps/environment-target'
import { bindPromotionSession, revokePromotionSession } from '@/lib/apps/promotion-session'
import { getLocalDaemonActorId } from '@/lib/daemon/daemon-agent-admin'
import { AgentType } from '@/lib/proto/amux_pb'
import { RUNTIME_START_RPC_TIMEOUT_MS } from '@/lib/teamclu/runtime-rpc-timeouts'
import { isTauri } from '@/lib/utils'
import { useCurrentTeamStore } from '@/stores/current-team'
import { usePanelActive } from './use-panel-target'

type Props = {
  target: AppTarget
  item: EnvironmentRequest
  page: EnvironmentRequestPage
  isCurrent?: () => boolean
  refresh?: () => void
}

function eligible({ target, item, page }: Props) {
  const { viewerActorId, policy } = page
  if (item.appId !== target.appId || item.appEnvironmentId !== target.appEnvironmentId ||
      item.kind !== 'promotion' || item.state !== 'ready' || !item.releaseId ||
      item.snapshot.policyRevision !== policy.revision) return false
  if (policy.mode === 'approval_required') {
    return item.decision === 'approve' && viewerActorId === item.decidedBy && item.actorId !== viewerActorId &&
      page.canApprove === true && !!item.expiresAt && Date.parse(item.expiresAt) > Date.now()
  }
  return (policy.mode === 'direct' || policy.mode === 'promotion_only') && item.decision === null && page.canExecute === true
}

async function localPi(teamId: string) {
  if (await invoke('get_daemon_team_id') !== teamId) return
  const agentId = await getLocalDaemonActorId()
  if (!agentId) return
  const agents = await getBackend().actors.listConnectedAgents(teamId)
  return agents.find(row => row.id === agentId && (row.agent_id ?? row.id) === agentId &&
    row.team_id === teamId && row.agent_types?.includes('pi') &&
    (row.is_owner || row.permission_level === 'prompt' || row.permission_level === 'admin'))
}

export function RequestExecution(props: Props) {
  if (!eligible(props) || !isTauri()) return null
  const teamId = useCurrentTeamStore.getState().team?.id
  const userId = getSession()?.user.id
  if (!teamId || !userId || isInSupportSession(userId)) return null
  return <Dispatch key={teamId + userId + props.item.id} {...props} teamId={teamId} userId={userId} />
}

function Dispatch(props: Props & { teamId: string; userId: string }) {
  const { item, page, target, teamId, userId, isCurrent, refresh } = props
  const { t } = useTranslation()
  const active = usePanelActive()
  const pending = useRef(false)
  const [agent, setAgent] = useState<Awaited<ReturnType<typeof localPi>> | null>(null)
  const [selected, select] = useState('')
  const [models, setModels] = useState<DeviceModelOption[]>()
  const [modelId, setModelId] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [reload, setReload] = useState(0)
  const host = useRef<HTMLDivElement>(null)
  const model = models?.find(option => option.id === modelId)
  useEffect(() => {
    if (!selected) return
    let stale = false
    void loadDeviceModelOptions(teamId).then(({ options }) => {
      if (!stale) setModels(options.filter(option => option.backend === 'pi'))
    }).catch(() => { if (!stale) setModels([]) })
    return () => { stale = true }
  }, [selected, teamId, reload])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState<{ sessionId: string; expiresAt: number }>()
  useEffect(() => {
    let stale = false
    void localPi(teamId).catch(() => undefined).then(row => { if (!stale) setAgent(row) })
    return () => { stale = true }
  }, [teamId])

  useEffect(() => {
    if (!sent || !refresh) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      if (stopped || isCurrent?.() === false || useCurrentTeamStore.getState().team?.id !== teamId ||
          getSession()?.user.id !== userId) return
      try {
        const updated = await getBackend().apps.listEnvironmentRequests(target)
        if (stopped) return
        if (updated.items.find(row => row.id === item.id)?.state !== 'ready') return refresh?.()
        if (sent && Date.now() >= sent.expiresAt) {
          setError('apps.requests.dispatchExpired')
          return
        }
        timer = setTimeout(check, 5000)
      } catch {
        if (!stopped) setError('apps.requests.progressFailed')
      }
    }
    void check()
    return () => { stopped = true; clearTimeout(timer) }
  }, [sent, refresh, target, item.id, isCurrent, teamId, userId])

  async function dispatch() {
    if (!agent || !model || selected !== agent.id || pending.current || sent) return
    pending.current = true
    setBusy(true)
    setError('')
    const current = () => active.current && isCurrent?.() !== false && eligible(props) === true &&
      useCurrentTeamStore.getState().team?.id === teamId && getSession()?.user.id === userId && !isInSupportSession(userId)
    const request = { ...target, teamId, userId, requestId: item.id }
    const actorId = page.viewerActorId
    let executionId: string | undefined
    try {
      const { createPromotionShell } = await import('@/lib/apps/app-session')
      const { runtimeStart } = await import('@/lib/daemon/teamclu-rpc')
      if (!current() || (await localPi(teamId))?.id !== selected || !current()) throw new Error()
      const { sessionId, workspaceId, path } = await createPromotionShell({
        teamId, appId: target.appId, userId, actorId, agentId: selected, current,
        title: t('apps.requests.sessionTitle') + ' · ' + item.id,
      })
      if (!current()) throw new Error()
      const started = await runtimeStart({
        targetActorId: selected, sessionId, workspaceId, worktree: path, agentType: AgentType.PI,
        initialPrompt: '', modelId: model.id, timeoutMs: RUNTIME_START_RPC_TIMEOUT_MS,
      })
      if (!started.accepted || !current()) throw new Error()
      const receipt = await bindPromotionSession({ ...request, purpose: 'execute', sessionId, agentId: selected })
      executionId = receipt.executionId
      if (!current() || receipt.expiresAt <= Date.now()) throw new Error()
      await getBackend().messages.insertOutgoingMessage({
        id: crypto.randomUUID(), teamId, sessionId, senderActorId: actorId, kind: 'text', model: model.id,
        content: `申请 ${item.id}，目标 ${target.appId}/${target.appEnvironmentId}，Release ${item.releaseId}。仅运行 amuxd app promotion execute 并报告结果。失败时停止。`,
        metadata: { mention_actor_ids: [selected], permission_mode: 'default' },
      })
      setSent({ sessionId, expiresAt: receipt.expiresAt })
    } catch {
      setError('apps.requests.dispatchFailed')
      if (executionId) {
        try { await revokePromotionSession({ ...request, executionId }) }
        catch { setError('apps.requests.revokeFailed') }
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return <div ref={host} className="space-y-2">
    {sent ? <div role="status"><p>{t('apps.requests.dispatched')}</p><span className="font-mono">{sent.sessionId}</span></div>
      : agent === null ? <p>{t('common.loading')}</p>
      : !agent ? <p className="text-muted-foreground">{t('apps.requests.noLocalPi')}</p>
      : <div className="flex flex-wrap items-center gap-2">
        <select className="rounded-[7px] border border-border bg-paper px-2 py-1.5 text-[13px]"
          aria-label={t('apps.requests.selectPi')} disabled={busy} value={selected} onChange={event => {
            select(event.target.value)
            setModels(undefined)
            setModelId('')
            setPickerOpen(false)
          }}>
          <option value="">{t('apps.requests.selectPi')}</option>
          <option value={agent.id}>{agent.display_name || agent.id} · Pi</option>
        </select>
        {selected && (!models ? <span>{t('common.loading')}</span>
          : !models.length ? <Button size="sm" variant="outline" onClick={() => {
            setModels(undefined)
            setReload(value => value + 1)
          }}>{t('apps.requests.retryModels')}</Button>
          : <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="outline" disabled={busy} aria-label={t('apps.requests.selectModel')}>
                {model?.displayName || t('apps.requests.selectModel')}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-72 p-0" align="start"
              container={host.current?.closest<HTMLElement>('[data-slot=dialog-content]') ?? undefined}>
              <ModelPickerCommand models={models} selectedId={modelId} onSelect={id => {
                setModelId(id)
                setPickerOpen(false)
              }} />
            </PopoverContent>
          </Popover>)}
        <Button size="sm" disabled={!selected || !model || busy || error === 'apps.requests.revokeFailed'} onClick={dispatch}>
          {t(busy ? 'apps.requests.preparing' : 'apps.requests.dispatch')}
        </Button>
      </div>}
    {error && <p role="alert" className="text-destructive">{t(error)}</p>}
  </div>
}
