import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardCheck, KeyRound, Loader2, Pencil, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import type { ApprovalAction, ApprovalConnection } from '@/lib/backend/cloud-api/approvals'
import type { OrgRole } from '@/lib/backend/cloud-api/org-roles'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useCurrentTeamStore } from '@/stores/current-team'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { ApprovalActionWizard, RolePicker } from './ApprovalActionWizard'
import { ApprovalRulesCard } from './ApprovalRulesCard'
import { ApprovalTokenKeyDialog } from './ApprovalTokenKeyDialog'
import { SectionHeader, SettingCard } from './shared'

function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <label className="block space-y-1">
      <span className="text-[11.5px] text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

type Target = { kind: 'action'; item: ApprovalAction } | { kind: 'connection'; item: ApprovalConnection }
type ConnectionMode = 'forward' | 'token'

const isToken = (c: ApprovalConnection | null | undefined) => c?.mode === 'token'
const sameRoles = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))

export function ApprovalActionsSection() {
  const { t } = useTranslation()
  const { canManageTeam } = useTeamPermissions()
  const teamId = useCurrentTeamStore((s) => s.team?.id) ?? null

  const [connections, setConnections] = React.useState<ApprovalConnection[] | null>(null)
  const [actions, setActions] = React.useState<ApprovalAction[] | null>(null)
  const [roles, setRoles] = React.useState<OrgRole[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  const [connDialogOpen, setConnDialogOpen] = React.useState(false)
  const [editingConnId, setEditingConnId] = React.useState<string | null>(null)
  const [connName, setConnName] = React.useState('')
  const [connUrl, setConnUrl] = React.useState('https://')
  const [connHeader, setConnHeader] = React.useState('Authorization')
  const [connSecret, setConnSecret] = React.useState('')
  const [connOrigUrl, setConnOrigUrl] = React.useState('')
  const [connOrigHeader, setConnOrigHeader] = React.useState('Authorization')
  const [connDirect, setConnDirect] = React.useState(true)
  const [connMode, setConnMode] = React.useState<ConnectionMode>('forward')
  const [connApprovers, setConnApprovers] = React.useState<string[]>([])
  const [connStatus, setConnStatus] = React.useState<string | null>(null)

  // Like `disabling`: the connection outlives the open flag while the dialog closes.
  const [keyOf, setKeyOf] = React.useState<ApprovalConnection | null>(null)
  const [keyOpen, setKeyOpen] = React.useState(false)
  // A token connection made in the open dialog, even if a later step needed a second try.
  const connMadeHere = React.useRef(false)

  // The target outlives the open flag so the text stays put while the dialog closes.
  const [disabling, setDisabling] = React.useState<Target | null>(null)
  const [disableOpen, setDisableOpen] = React.useState(false)
  const [wizard, setWizard] = React.useState<{ action: ApprovalAction | null } | null>(null)

  const load = React.useCallback(async () => {
    if (!teamId) return
    setError(null)
    try {
      const backend = getBackend()
      const [conns, acts, orgRoles] = await Promise.all([
        canManageTeam ? backend.approvals.listConnections(teamId) : Promise.resolve([]),
        backend.approvals.listActions(teamId),
        backend.orgRoles.list(teamId),
      ])
      setConnections(conns)
      setActions(acts)
      setRoles(orgRoles.filter((r) => r.status !== 'inactive'))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setConnections([])
      setActions([])
    }
  }, [teamId, canManageTeam])

  React.useEffect(() => {
    void load()
  }, [load])

  const openConnection = (conn: ApprovalConnection | null) => {
    setEditingConnId(conn?.id ?? null)
    setConnName(conn?.name ?? '')
    setConnUrl(conn?.baseUrl ?? 'https://')
    setConnHeader(conn?.authHeader || 'Authorization')
    setConnSecret('')
    setConnOrigUrl(conn?.baseUrl ?? '')
    setConnOrigHeader(conn?.authHeader || 'Authorization')
    setConnDirect(conn ? conn.directCalls === true : true)
    setConnMode(isToken(conn) ? 'token' : 'forward')
    setConnApprovers(conn?.approverRoleIds ?? [])
    connMadeHere.current = false
    setConnStatus(null)
    setConnDialogOpen(true)
  }

  const showKey = (conn: ApprovalConnection) => {
    setKeyOf(conn)
    setKeyOpen(true)
  }

  // No credential to keep: the cloud makes the key pair, and the approvers are saved after it.
  const saveTokenConnection = async (name: string, baseUrl: string) => {
    if (!teamId) return
    setBusy(true)
    setConnStatus(t('settings.approvalActions.saving', '正在保存…'))
    try {
      const api = getBackend().approvals
      let saved: ApprovalConnection
      if (editingConnId) {
        const status = connections?.find((c) => c.id === editingConnId)?.status === 'inactive' ? 'inactive' : 'active'
        saved = await api.updateConnection(teamId, editingConnId, { name, baseUrl, status })
      } else {
        saved = await api.createConnection(teamId, { mode: 'token', name, baseUrl })
        // If the next step fails, saving again continues this connection instead of making a second.
        setEditingConnId(saved.id)
        connMadeHere.current = true
      }
      if (!sameRoles(saved.approverRoleIds ?? [], connApprovers)) {
        saved = await api.putConnectionApprovers(teamId, saved.id, connApprovers)
      }
      toast.success(t('settings.approvalActions.connUpdated', '业务连接已保存'))
      setConnDialogOpen(false)
      await load()
      // The admin's next step with a new connection is handing its public key over.
      if (connMadeHere.current) showKey(saved)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setConnStatus(message)
      toast.error(message)
      await load()
    } finally {
      setBusy(false)
    }
  }

  const saveConnection = async () => {
    if (!teamId || !canManageTeam) {
      setConnStatus(t('settings.approvalActions.adminOnly', '只有团队拥有者或管理员可以改配置。'))
      return
    }
    const name = connName.trim()
    const baseUrl = connUrl.trim()
    const authHeader = connHeader.trim() || 'Authorization'
    const secret = connSecret
    if (!name || !baseUrl) {
      setConnStatus(t('settings.approvalActions.connRequired', '请填写连接名称和 HTTPS 地址'))
      return
    }
    if (connMode === 'token') return saveTokenConnection(name, baseUrl)
    const targetChanged = baseUrl !== connOrigUrl || authHeader !== connOrigHeader
    if (!editingConnId && !secret) {
      setConnStatus(t('settings.approvalActions.secretRequired', '请填写写凭据'))
      return
    }
    if (targetChanged && !secret) {
      setConnStatus(t('settings.approvalActions.secretRetarget', '更改地址或请求头时必须重新填写写凭据'))
      return
    }
    setBusy(true)
    setConnStatus(t('settings.approvalActions.saving', '正在保存…'))
    try {
      const input = { name, baseUrl, authHeader, directCalls: connDirect, ...(secret ? { secret } : {}) }
      if (editingConnId) {
        // The Cloud API reads a missing status as active, which would turn a
        // disabled connection back on.
        const status = connections?.find((c) => c.id === editingConnId)?.status === 'inactive' ? 'inactive' : 'active'
        await getBackend().approvals.updateConnection(teamId, editingConnId, { ...input, status })
      }
      else await getBackend().approvals.createConnection(teamId, input)
      toast.success(t('settings.approvalActions.connUpdated', '业务连接已保存'))
      setConnDialogOpen(false)
      await load()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setConnStatus(message)
      toast.error(message)
    } finally {
      setBusy(false)
    }
  }

  const setStatus = async (target: Target, status: 'active' | 'inactive') => {
    if (!teamId) return
    setBusy(true)
    try {
      const api = getBackend().approvals
      // A write replaces the whole record: start from the stored one, not from
      // what this page read earlier.
      if (target.kind === 'action') {
        const a = (await api.listActions(teamId)).find((x) => x.id === target.item.id)
        if (!a) throw new Error(t('settings.approvalActions.gone', '这一项已不存在，请刷新后再试'))
        await api.putAction(teamId, a.code, {
          name: a.name, connectionId: a.connectionId, params: a.params,
          readRequest: a.readRequest, writeRequest: a.writeRequest, status,
        })
      } else {
        const c = (await api.listConnections(teamId)).find((x) => x.id === target.item.id)
        if (!c) throw new Error(t('settings.approvalActions.gone', '这一项已不存在，请刷新后再试'))
        await api.updateConnection(
          teamId,
          c.id,
          isToken(c) ? { name: c.name, baseUrl: c.baseUrl, status } : { name: c.name, baseUrl: c.baseUrl, authHeader: c.authHeader, status },
        )
      }
      toast.success(
        status === 'active'
          ? t('settings.approvalActions.turnedOn', '已启用')
          : t('settings.approvalActions.turnedOff', '已停用'),
      )
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      await load()
      setBusy(false)
    }
  }

  if (!teamId) {
    return (
      <div className="space-y-6">
        <SectionHeader
          icon={ClipboardCheck}
          title={t('settings.approvalActions.title', '审批动作')}
          description={t('settings.approvalActions.noTeam', '加入或创建团队后才能配置审批动作。')}
        />
      </div>
    )
  }

  // Rules and field-level actions describe requests the cloud sends itself; a token connection has none.
  const forwarding = connections?.filter((c) => !isToken(c)) ?? []

  if (wizard && canManageTeam && connections && actions) {
    return (
      <ApprovalActionWizard
        teamId={teamId}
        editing={wizard.action}
        actions={actions}
        connections={forwarding}
        roles={roles}
        onClose={() => {
          setWizard(null)
          void load()
        }}
        onSaved={() => {
          setWizard(null)
          void load()
        }}
      />
    )
  }

  const rules = actions?.filter((a) => a.kind === 'api') ?? []
  const changes = actions?.filter((a) => a.kind !== 'api') ?? []
  const connectionName = (id: string) => connections?.find((c) => c.id === id)?.name
  // With direct calls on, a disabled action no longer holds back the write it covered.
  const opensDirectCalls =
    disabling?.kind === 'action' &&
    connections?.find((c) => c.id === disabling.item.connectionId)?.directCalls === true
  const statusButton = (target: Target) => {
    const active = target.item.status === 'active'
    // An action saved halfway has no roles yet; 修改 finishes it.
    if (!active && target.kind === 'action' && !(target.item.roles.submit.length && target.item.roles.approve.length)) return null
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={() => {
          if (!active) return void setStatus(target, 'active')
          setDisabling(target)
          setDisableOpen(true)
        }}
      >
        {active ? t('settings.approvalActions.disable', '停用') : t('settings.approvalActions.enable', '启用')}
      </Button>
    )
  }
  const roleNames = (ids: string[]) => roles.filter((r) => ids.includes(r.id)).map((r) => r.name).join(', ') || '—'

  return (
    <div className="space-y-6">
      <SectionHeader
        icon={ClipboardCheck}
        title={t('settings.approvalActions.title', '审批动作')}
        description={t(
          'settings.approvalActions.description',
          '技能提出修改，由指定角色批准后，云端自动执行。写凭据只保存在云端。',
        )}
      />
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
      {!canManageTeam ? (
        <p className="text-[12.5px] text-muted-foreground">
          {t('settings.approvalActions.adminOnly', '只有团队拥有者或管理员可以改配置。')}
        </p>
      ) : null}

      {canManageTeam && connections ? (
        <SettingCard>
          <div className="mb-3 flex items-center justify-between gap-3">
            <p className="text-[13px] font-semibold">{t('settings.approvalActions.connections', '业务连接')}</p>
            <Button type="button" size="sm" disabled={busy} onClick={() => openConnection(null)}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              {t('settings.approvalActions.newConnection', '新建业务连接')}
            </Button>
          </div>
          {connections.length === 0 ? (
            <p className="text-[12.5px] text-muted-foreground">
              {t('settings.approvalActions.noConnections', '还没有业务连接。先填写业务系统的地址和凭据。')}
            </p>
          ) : null}
          <ul className="space-y-2">
            {connections.map((c) => (
              <li
                key={c.id}
                className="flex items-start justify-between gap-3 rounded-md border border-border-soft px-3 py-2"
                data-testid={`approval-conn-${c.id}`}
              >
                <div className="min-w-0">
                  <p className="text-[13px] font-medium">{c.name}</p>
                  <p className="truncate font-mono text-[11px] text-faint">{c.baseUrl}</p>
                  {isToken(c) ? null : (
                    <p className="font-mono text-[11px] text-muted-foreground">{c.authHeader || 'Authorization'}</p>
                  )}
                  <p className="text-[12px] text-muted-foreground">
                    {(isToken(c)
                      ? [
                          c.status === 'active' ? null : t('settings.approvalActions.inactive', '未启用'),
                          t('settings.approvalActions.modeToken', '签发身份凭证'),
                          `${t('settings.approvalActions.approveRoles', '谁能审批')}: ${roleNames(c.approverRoleIds ?? [])}`,
                        ]
                      : [
                          c.status === 'active' ? null : t('settings.approvalActions.inactive', '未启用'),
                          c.directCalls
                            ? t('settings.approvalActions.directOn', '允许直接调用')
                            : t('settings.approvalActions.directOff', '仅限已配置的动作'),
                        ]
                    )
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                {canManageTeam ? (
                  <div className="flex shrink-0 items-center gap-1">
                    {statusButton({ kind: 'connection', item: c })}
                    {isToken(c) ? (
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => showKey(c)}>
                        <KeyRound className="h-3.5 w-3.5" />
                        {t('settings.approvalActions.showKey', '公钥')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => openConnection(c)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      {t('settings.approvalActions.edit', '修改')}
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </SettingCard>
      ) : null}

      {actions && connections ? (
        <ApprovalRulesCard
          teamId={teamId}
          rules={rules}
          connections={forwarding}
          roles={roles}
          canManage={canManageTeam}
          onChanged={load}
        />
      ) : null}

      <SettingCard>
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold">{t('settings.approvalActions.actions', '动作')}</p>
          {canManageTeam ? (
            <Button type="button" size="sm" disabled={busy || !connections || !actions} onClick={() => setWizard({ action: null })}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              {t('settings.approvalActions.newAction', '新建审批动作')}
            </Button>
          ) : null}
        </div>
        {actions === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : changes.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">{t('settings.approvalActions.noActions', '还没有审批动作。')}</p>
        ) : (
          <ul className="space-y-2">
            {changes.map((a) => (
              <li
                key={a.id}
                className="flex items-start justify-between gap-3 rounded-md border border-border-soft px-3 py-2"
                data-testid={`approval-action-${a.code}`}
              >
                <div className="min-w-0">
                  <p className="text-[13px] font-medium">{a.name}</p>
                  <p className="text-[12px] text-muted-foreground">
                    {[
                      a.status === 'active' ? null : t('settings.approvalActions.inactive', '未启用'),
                      connectionName(a.connectionId),
                      `${t('settings.approvalActions.submitRoles', '谁能发起')}: ${roleNames(a.roles.submit)}`,
                      `${t('settings.approvalActions.approveRoles', '谁能审批')}: ${roleNames(a.roles.approve)}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  <p className="font-mono text-[11px] text-faint">{a.code}</p>
                </div>
                {canManageTeam ? (
                  <div className="flex shrink-0 items-center gap-1">
                    {statusButton({ kind: 'action', item: a })}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setWizard({ action: a })}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      {t('settings.approvalActions.edit', '修改')}
                    </Button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </SettingCard>

      <Dialog open={connDialogOpen} onOpenChange={setConnDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingConnId
                ? t('settings.approvalActions.editConnection', '修改业务连接')
                : t('settings.approvalActions.newConnection', '新建业务连接')}
            </DialogTitle>
            <DialogDescription>
              {!editingConnId
                ? t('settings.approvalActions.connNewHint', '填写业务系统的地址，并选择写请求由谁发出。')
                : connMode === 'token'
                ? t(
                    'settings.approvalActions.connTokenHint',
                    '云端不保存业务系统的凭据。每个请求带上发起人的身份，由 agent 所在的机器发出，业务系统自己判断这个人能不能改。',
                  )
                : t('settings.approvalActions.connDialogHint', '修改地址或请求头时，需要重新填写写凭据。凭据只保存在云端。')}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {editingConnId ? null : (
              <fieldset>
                <legend className="text-[11.5px] text-muted-foreground">{t('settings.approvalActions.connMode', '连接方式')}</legend>
                <div className="mt-1 grid gap-1.5">
                  {(
                    [
                      ['forward', t('settings.approvalActions.modeForward', '云端代发'), t('settings.approvalActions.modeForwardHint', '云端保存业务系统的写凭据，请求由云端发出。')],
                      ['token', t('settings.approvalActions.modeToken', '签发身份凭证'), t('settings.approvalActions.modeTokenHint', '云端不保存凭据。业务系统按发起人的权限决定执行、拒绝还是要求审批。')],
                    ] as const
                  ).map(([value, label, hint]) => (
                    <label
                      key={value}
                      className="flex cursor-pointer items-start gap-2 rounded-lg border border-border px-2.5 py-1.5 text-[12.5px] has-[:checked]:border-foreground has-[:checked]:bg-selected"
                    >
                      <input
                        type="radio"
                        name="approval-connection-mode"
                        className="mt-0.5 accent-foreground"
                        checked={connMode === value}
                        onChange={() => setConnMode(value)}
                      />
                      <span>
                        {label}
                        <span className="block text-muted-foreground">{hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            <Field label={t('settings.approvalActions.connName', '连接名称')}>
              <Input aria-label={t('settings.approvalActions.connName', '连接名称')} value={connName} onChange={(e) => setConnName(e.target.value)} />
            </Field>
            <Field label={t('settings.approvalActions.connUrl', 'HTTPS 地址')}>
              <Input aria-label={t('settings.approvalActions.connUrl', 'HTTPS 地址')} value={connUrl} onChange={(e) => setConnUrl(e.target.value)} />
            </Field>
            {connMode === 'token' ? (
              <div>
                <RolePicker
                  legend={t('settings.approvalActions.approveRoles', '谁能审批')}
                  roles={roles}
                  value={connApprovers}
                  onChange={setConnApprovers}
                />
                <p className="mt-1.5 text-[12px] text-muted-foreground">
                  {t(
                    'settings.approvalActions.connApproversHint',
                    '业务系统要求审批的请求，由这些角色批准。不选的话，这类请求没有人能批准，不会执行。',
                  )}
                </p>
              </div>
            ) : (
              <>
                <Field label={t('settings.approvalActions.connHeader', '凭据请求头')}>
                  <Input
                    aria-label={t('settings.approvalActions.connHeader', '凭据请求头')}
                    className="font-mono text-[12px]"
                    value={connHeader}
                    onChange={(e) => setConnHeader(e.target.value)}
                  />
                </Field>
                <Field
                  label={editingConnId
                    ? t('settings.approvalActions.connSecretOptional', '写凭据（不改可留空）')
                    : t('settings.approvalActions.connSecret', '写凭据')}
                >
                  <Input
                    aria-label={t('settings.approvalActions.connSecret', '写凭据')}
                    type="password"
                    value={connSecret}
                    onChange={(e) => setConnSecret(e.target.value)}
                  />
                </Field>
                <label className="flex items-start gap-2 text-[12.5px]">
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-foreground"
                    checked={connDirect}
                    onChange={(e) => setConnDirect(e.target.checked)}
                  />
                  <span>
                    {t('settings.approvalActions.directCalls', '允许直接调用')}
                    <span className="block text-muted-foreground">
                      {t('settings.approvalActions.directCallsHint', '团队成员可以通过 agent 使用这个凭据发送写请求；只有匹配接口规则的请求需要审批，其余直接执行。')}
                    </span>
                  </span>
                </label>
              </>
            )}
            {connStatus ? <p className="text-[12.5px] text-foreground">{connStatus}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setConnDialogOpen(false)}>
              {t('common.cancel', '取消')}
            </Button>
            <Button
              type="button"
              disabled={busy}
              onClick={() => void saveConnection()}
            >
              {t('settings.approvalActions.saveConnection', '保存连接')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={disableOpen} onOpenChange={setDisableOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('settings.approvalActions.disableTitle', '停用“{{name}}”？', { name: disabling?.item.name ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {disabling?.kind === 'connection' && isToken(disabling.item)
                ? t('settings.approvalActions.disableTokenConnHint', '停用后，agent 不能再通过这个连接向业务系统发请求。公钥和审批人保持不变，可以随时重新启用。')
                : disabling?.kind === 'connection'
                ? t('settings.approvalActions.disableConnHint', '使用这个连接的动作和直接调用都会停止。等待审批的申请即使批准也不会执行，会作废。可以随时重新启用。')
                : t('settings.approvalActions.disableActionHint', '停用后不能再发起，等待审批的申请也不能批准，到期后自动过期。可以随时重新启用。')}
            </AlertDialogDescription>
            {opensDirectCalls ? (
              <p role="alert" className="text-[12.5px] font-medium text-foreground">
                {t('settings.approvalActions.disableActionDirect', '注意：这个动作的连接允许直接调用。停用后，除非有接口规则匹配，同样的修改会不经审批直接执行。')}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel', '取消')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => disabling && void setStatus(disabling, 'inactive')}>
              {t('settings.approvalActions.disable', '停用')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ApprovalTokenKeyDialog
        teamId={teamId}
        connection={keyOf}
        open={keyOpen}
        onOpenChange={setKeyOpen}
        onRotated={(next) => {
          setKeyOf(next)
          void load()
        }}
      />
    </div>
  )
}
