import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardCheck, Loader2, Pencil, Plus } from 'lucide-react'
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
import { ApprovalActionWizard } from './ApprovalActionWizard'
import { ApprovalRulesCard } from './ApprovalRulesCard'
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
  const [connStatus, setConnStatus] = React.useState<string | null>(null)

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
    setConnStatus(null)
    setConnDialogOpen(true)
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
      if (editingConnId) await getBackend().approvals.updateConnection(teamId, editingConnId, input)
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

  if (wizard && canManageTeam && connections && actions) {
    return (
      <ApprovalActionWizard
        teamId={teamId}
        editing={wizard.action}
        actions={actions}
        connections={connections}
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
                  <p className="font-mono text-[11px] text-muted-foreground">{c.authHeader || 'Authorization'}</p>
                  <p className="text-[12px] text-muted-foreground">
                    {c.directCalls
                      ? t('settings.approvalActions.directOn', '允许直接调用')
                      : t('settings.approvalActions.directOff', '仅限已配置的动作')}
                  </p>
                </div>
                {canManageTeam ? (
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
          connections={connections}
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
              {t('settings.approvalActions.connDialogHint', '修改地址或请求头时，需要重新填写写凭据。凭据只保存在云端。')}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Field label={t('settings.approvalActions.connName', '连接名称')}>
              <Input aria-label={t('settings.approvalActions.connName', '连接名称')} value={connName} onChange={(e) => setConnName(e.target.value)} />
            </Field>
            <Field label={t('settings.approvalActions.connUrl', 'HTTPS 地址')}>
              <Input aria-label={t('settings.approvalActions.connUrl', 'HTTPS 地址')} value={connUrl} onChange={(e) => setConnUrl(e.target.value)} />
            </Field>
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
    </div>
  )
}
