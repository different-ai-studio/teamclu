import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardCheck, KeyRound, Loader2, Pencil, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import type { ApprovalConnection, ApprovalIdentityMode } from '@/lib/backend/cloud-api/approvals'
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

function RolePicker({
  legend,
  roles,
  value,
  onChange,
}: {
  legend: string
  roles: OrgRole[]
  value: string[]
  onChange: (next: string[]) => void
}) {
  return (
    <fieldset className="mt-4">
      <legend className="text-[13px] font-semibold">{legend}</legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {roles.map((r) => (
          <label
            key={r.id}
            className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-[12.5px] has-[:checked]:border-foreground has-[:checked]:bg-selected"
          >
            <input
              type="checkbox"
              className="accent-foreground"
              checked={value.includes(r.id)}
              onChange={(e) => onChange(e.target.checked ? [...value, r.id] : value.filter((id) => id !== r.id))}
            />
            {r.name}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

const IDENTITY_MODES: ApprovalIdentityMode[] = ['email', 'user_id']
const identityOf = (conn: ApprovalConnection | null): ApprovalIdentityMode => conn?.identityMode ?? 'email'

const sameRoles = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id))

export function ApprovalActionsSection() {
  const { t } = useTranslation()
  const { canManageTeam } = useTeamPermissions()
  const teamId = useCurrentTeamStore((s) => s.team?.id) ?? null

  const [connections, setConnections] = React.useState<ApprovalConnection[] | null>(null)
  const [roles, setRoles] = React.useState<OrgRole[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  const [connDialogOpen, setConnDialogOpen] = React.useState(false)
  const [editingConnId, setEditingConnId] = React.useState<string | null>(null)
  const [connName, setConnName] = React.useState('')
  const [connUrl, setConnUrl] = React.useState('https://')
  const [connIdentity, setConnIdentity] = React.useState<ApprovalIdentityMode>('email')
  // What the server holds, as far as this dialog knows.
  const [storedIdentity, setStoredIdentity] = React.useState<ApprovalIdentityMode>('email')
  const [connApprovers, setConnApprovers] = React.useState<string[]>([])
  const [connStatus, setConnStatus] = React.useState<string | null>(null)

  // Like `disabling`: the connection outlives the open flag while the dialog closes.
  const [keyOf, setKeyOf] = React.useState<ApprovalConnection | null>(null)
  const [keyOpen, setKeyOpen] = React.useState(false)
  // A connection made in the open dialog, even if a later step needed a second try.
  const connMadeHere = React.useRef(false)

  // The connection outlives the open flag so the text stays put while the dialog closes.
  const [disabling, setDisabling] = React.useState<ApprovalConnection | null>(null)
  const [disableOpen, setDisableOpen] = React.useState(false)

  const load = React.useCallback(async () => {
    if (!teamId || !canManageTeam) return
    setError(null)
    try {
      const backend = getBackend()
      const [conns, orgRoles] = await Promise.all([
        backend.approvals.listConnections(teamId),
        backend.orgRoles.list(teamId),
      ])
      setConnections(conns)
      setRoles(orgRoles.filter((r) => r.status !== 'inactive'))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setConnections([])
    }
  }, [teamId, canManageTeam])

  React.useEffect(() => {
    void load()
  }, [load])

  const openConnection = (conn: ApprovalConnection | null) => {
    setEditingConnId(conn?.id ?? null)
    setConnName(conn?.name ?? '')
    setConnUrl(conn?.baseUrl ?? 'https://')
    setConnIdentity(identityOf(conn))
    setStoredIdentity(identityOf(conn))
    setConnApprovers(conn?.approverRoleIds ?? [])
    connMadeHere.current = false
    setConnStatus(null)
    setConnDialogOpen(true)
  }

  const showKey = (conn: ApprovalConnection) => {
    setKeyOf(conn)
    setKeyOpen(true)
  }

  // The cloud makes the key pair with the connection, and the approvers are saved after it.
  const saveConnection = async () => {
    if (!teamId) return
    const name = connName.trim()
    const baseUrl = connUrl.trim()
    if (!name || !baseUrl) {
      setConnStatus(t('settings.approvalActions.connRequired', '请填写连接名称和 HTTPS 地址'))
      return
    }
    setBusy(true)
    setConnStatus(t('settings.approvalActions.saving', '正在保存…'))
    try {
      const api = getBackend().approvals
      let saved: ApprovalConnection
      // Left out when untouched, so an edit here cannot undo a change made elsewhere.
      const identity = connIdentity === storedIdentity ? {} : { identityMode: connIdentity }
      if (editingConnId) {
        // The Cloud API reads a missing status as active, which would turn a
        // disabled connection back on.
        const status = connections?.find((c) => c.id === editingConnId)?.status === 'inactive' ? 'inactive' : 'active'
        saved = await api.updateConnection(teamId, editingConnId, { name, baseUrl, status, ...identity })
      } else {
        saved = await api.createConnection(teamId, { name, baseUrl, ...identity })
        // If the next step fails, saving again continues this connection instead of making a second.
        setEditingConnId(saved.id)
        connMadeHere.current = true
      }
      setStoredIdentity(identityOf(saved))
      if (!sameRoles(saved.approverRoleIds, connApprovers)) {
        saved = await api.putConnectionApprovers(teamId, saved.id, connApprovers)
      }
      if (identity.identityMode && identityOf(saved) !== identity.identityMode) {
        throw new Error(t('settings.approvalActions.identityUnsupported', '当前服务器还不支持这种认人方式，连接仍按邮箱认人。'))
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

  const setStatus = async (target: ApprovalConnection, status: 'active' | 'inactive') => {
    if (!teamId) return
    setBusy(true)
    try {
      const api = getBackend().approvals
      // A write replaces the whole record: start from the stored one, not from
      // what this page read earlier.
      const c = (await api.listConnections(teamId)).find((x) => x.id === target.id)
      if (!c) throw new Error(t('settings.approvalActions.gone', '这一项已不存在，请刷新后再试'))
      await api.updateConnection(teamId, c.id, { name: c.name, baseUrl: c.baseUrl, status })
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
          title={t('settings.approvalActions.title', '审批')}
          description={t('settings.approvalActions.noTeam', '加入或创建团队后才能配置审批。')}
        />
      </div>
    )
  }

  const header = (
    <SectionHeader
      icon={ClipboardCheck}
      title={t('settings.approvalActions.title', '审批')}
      description={t(
        'settings.approvalActions.description',
        'agent 代表发起人向业务系统写入数据。是否需要审批由业务系统决定，需要时由所选角色批准。',
      )}
    />
  )

  if (!canManageTeam) {
    return (
      <div className="space-y-6">
        {header}
        <p className="text-[12.5px] text-muted-foreground">
          {t('settings.approvalActions.adminOnly', '只有团队拥有者或管理员可以改配置。')}
        </p>
      </div>
    )
  }

  const roleNames = (ids: string[]) => roles.filter((r) => ids.includes(r.id)).map((r) => r.name).join(', ') || '—'
  const identityLabel = (mode: ApprovalIdentityMode) =>
    mode === 'user_id'
      ? t('settings.approvalActions.identityUserId', '平台用户 ID')
      : t('settings.approvalActions.identityEmail', '邮箱')

  return (
    <div className="space-y-6">
      {header}
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}

      <SettingCard>
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold">{t('settings.approvalActions.connections', '业务连接')}</p>
          <Button type="button" size="sm" disabled={busy || !connections} onClick={() => openConnection(null)}>
            <Plus className="mr-1 h-3.5 w-3.5" />
            {t('settings.approvalActions.newConnection', '新建业务连接')}
          </Button>
        </div>
        {connections === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : connections.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">
            {t('settings.approvalActions.noConnections', '还没有业务连接。新建一个，填写业务系统的地址并选择审批角色。')}
          </p>
        ) : (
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
                  <p className="text-[12px] text-muted-foreground">
                    {[
                      c.status === 'active' ? null : t('settings.approvalActions.inactive', '未启用'),
                      `${t('settings.approvalActions.identityMode', '认人方式')}: ${identityLabel(identityOf(c))}`,
                      `${t('settings.approvalActions.approveRoles', '谁能审批')}: ${roleNames(c.approverRoleIds)}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      if (c.status !== 'active') return void setStatus(c, 'active')
                      setDisabling(c)
                      setDisableOpen(true)
                    }}
                  >
                    {c.status === 'active'
                      ? t('settings.approvalActions.disable', '停用')
                      : t('settings.approvalActions.enable', '启用')}
                  </Button>
                  <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => showKey(c)}>
                    <KeyRound className="h-3.5 w-3.5" />
                    {t('settings.approvalActions.showKey', '公钥')}
                  </Button>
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
              {t(
                'settings.approvalActions.connDialogHint',
                '云端不保存业务系统的凭据。每个请求带上发起人的身份，由 agent 所在的机器发出，业务系统自己判断这个人能不能改。',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Field label={t('settings.approvalActions.connName', '连接名称')}>
              <Input aria-label={t('settings.approvalActions.connName', '连接名称')} value={connName} onChange={(e) => setConnName(e.target.value)} />
            </Field>
            <Field label={t('settings.approvalActions.connUrl', 'HTTPS 地址')}>
              <Input aria-label={t('settings.approvalActions.connUrl', 'HTTPS 地址')} value={connUrl} onChange={(e) => setConnUrl(e.target.value)} />
            </Field>
            <fieldset className="mt-2">
              <legend className="text-[13px] font-semibold">{t('settings.approvalActions.identityMode', '认人方式')}</legend>
              <div className="mt-2 flex flex-wrap gap-2">
                {IDENTITY_MODES.map((mode) => (
                  <label
                    key={mode}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-[12.5px] has-[:checked]:border-foreground has-[:checked]:bg-selected"
                  >
                    <input
                      type="radio"
                      name="approval-identity-mode"
                      className="accent-foreground"
                      checked={connIdentity === mode}
                      onChange={() => setConnIdentity(mode)}
                    />
                    {identityLabel(mode)}
                  </label>
                ))}
              </div>
              <p className="mt-1.5 text-[12px] text-muted-foreground">
                {connIdentity === 'user_id'
                  ? t(
                      'settings.approvalActions.identityUserIdHint',
                      '适用于认识平台用户 ID 的系统，例如同一组织的平台应用。用企业微信或手机号登录、没有邮箱的成员也能使用。',
                    )
                  : t('settings.approvalActions.identityEmailHint', '业务系统按邮箱找到对应的账号。发起人和审批人都要有已验证的邮箱。')}
              </p>
              {editingConnId && !connMadeHere.current && connIdentity !== storedIdentity ? (
                <p className="mt-1.5 text-[12px] text-foreground">
                  {t(
                    'settings.approvalActions.identityChangeWarning',
                    '保存后，这个连接上还没执行的审批申请会作废。业务系统也要改用同样的认人方式。',
                  )}
                </p>
              ) : null}
            </fieldset>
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
              {t('settings.approvalActions.disableTitle', '停用“{{name}}”？', { name: disabling?.name ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                'settings.approvalActions.disableConnHint',
                '停用后，agent 不能再通过这个连接向业务系统发请求，还没执行的审批申请即使批准也不会执行。公钥和审批人保持不变，可以随时重新启用。',
              )}
            </AlertDialogDescription>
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
