import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardCheck, Loader2, Pencil, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import type {
  ApprovalAction,
  ApprovalConnection,
  ApprovalParamField,
  ApprovalRequestTemplate,
} from '@/lib/backend/cloud-api/approvals'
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
import { SectionHeader, SettingCard } from './shared'

const CODE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

const DEFAULT_PARAMS: ApprovalParamField[] = [
  { name: 'customerId', label: '客户编号', type: 'string', required: true },
  { name: 'phone', label: '新手机号', type: 'string', required: true },
]

const DEFAULT_READ: ApprovalRequestTemplate = {
  method: 'GET',
  path: '/api/customers/{customerId}',
  fields: { phone: 'phone' },
}

const DEFAULT_WRITE: ApprovalRequestTemplate = {
  method: 'PATCH',
  path: '/api/customers/{customerId}',
  body: { phone: '{phone}' },
}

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
  const [connName, setConnName] = React.useState('客户系统')
  const [connUrl, setConnUrl] = React.useState('https://')
  const [connHeader, setConnHeader] = React.useState('Authorization')
  const [connSecret, setConnSecret] = React.useState('')
  const [connOrigUrl, setConnOrigUrl] = React.useState('')
  const [connOrigHeader, setConnOrigHeader] = React.useState('Authorization')
  const [connStatus, setConnStatus] = React.useState<string | null>(null)

  const [actionDialogOpen, setActionDialogOpen] = React.useState(false)
  const [editingActionCode, setEditingActionCode] = React.useState<string | null>(null)
  const [actionCode, setActionCode] = React.useState('customer.update_phone')
  const [actionName, setActionName] = React.useState('修改客户手机号')
  const [actionConn, setActionConn] = React.useState('')
  const [actionParams, setActionParams] = React.useState<ApprovalParamField[]>(DEFAULT_PARAMS)
  const [readPath, setReadPath] = React.useState(DEFAULT_READ.path)
  const [writePath, setWritePath] = React.useState(DEFAULT_WRITE.path)
  const [writeMethod, setWriteMethod] = React.useState<'POST' | 'PUT' | 'PATCH'>('PATCH')
  const [readFields, setReadFields] = React.useState<Record<string, string>>(DEFAULT_READ.fields ?? { phone: 'phone' })
  const [writeBody, setWriteBody] = React.useState<Record<string, string>>(DEFAULT_WRITE.body ?? { phone: '{phone}' })
  const [submitRoles, setSubmitRoles] = React.useState<string[]>([])
  const [approveRoles, setApproveRoles] = React.useState<string[]>([])
  const [actionStatus, setActionStatus] = React.useState<string | null>(null)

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

  const openAddConnection = () => {
    setEditingConnId(null)
    setConnName('客户系统')
    setConnUrl('https://')
    setConnHeader('Authorization')
    setConnSecret('')
    setConnOrigUrl('')
    setConnOrigHeader('Authorization')
    setConnStatus(null)
    setConnDialogOpen(true)
  }

  const startEditConnection = (conn: ApprovalConnection) => {
    setEditingConnId(conn.id)
    setConnName(conn.name)
    setConnUrl(conn.baseUrl)
    setConnHeader(conn.authHeader || 'Authorization')
    setConnSecret('')
    setConnOrigUrl(conn.baseUrl)
    setConnOrigHeader(conn.authHeader || 'Authorization')
    setConnStatus(null)
    setConnDialogOpen(true)
  }

  const openAddAction = () => {
    setEditingActionCode(null)
    setActionCode('customer.update_phone')
    setActionName('修改客户手机号')
    setActionConn(connections?.[0]?.id || '')
    setActionParams(DEFAULT_PARAMS)
    setReadPath(DEFAULT_READ.path)
    setWritePath(DEFAULT_WRITE.path)
    setWriteMethod('PATCH')
    setReadFields(DEFAULT_READ.fields ?? { phone: 'phone' })
    setWriteBody(DEFAULT_WRITE.body ?? { phone: '{phone}' })
    setSubmitRoles([])
    setApproveRoles([])
    setActionStatus(null)
    setActionDialogOpen(true)
  }

  const startEditAction = (action: ApprovalAction) => {
    setEditingActionCode(action.code)
    setActionCode(action.code)
    setActionName(action.name)
    setActionConn(action.connectionId)
    setActionParams(action.params?.length ? action.params : DEFAULT_PARAMS)
    setReadPath(action.readRequest?.path || DEFAULT_READ.path)
    setWritePath(action.writeRequest?.path || DEFAULT_WRITE.path)
    setWriteMethod(
      action.writeRequest?.method === 'POST' || action.writeRequest?.method === 'PUT'
        ? action.writeRequest.method
        : 'PATCH',
    )
    setReadFields(action.readRequest?.fields ?? DEFAULT_READ.fields ?? { phone: 'phone' })
    setWriteBody(action.writeRequest?.body ?? DEFAULT_WRITE.body ?? { phone: '{phone}' })
    setSubmitRoles(action.roles?.submit ?? [])
    setApproveRoles(action.roles?.approve ?? [])
    setActionStatus(null)
    setActionDialogOpen(true)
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
    if (!editingConnId && !secret) {
      setConnStatus(t('settings.approvalActions.secretRequired', '新建连接必须填写写凭据'))
      return
    }
    const targetChanged = Boolean(
      editingConnId && (baseUrl !== connOrigUrl || authHeader !== connOrigHeader),
    )
    if (targetChanged && !secret) {
      setConnStatus(t('settings.approvalActions.secretRetarget', '更改地址或请求头时必须重新填写写凭据'))
      return
    }
    setBusy(true)
    setConnStatus(t('settings.approvalActions.saving', '正在保存…'))
    try {
      if (editingConnId) {
        await getBackend().approvals.updateConnection(teamId, editingConnId, {
          name,
          baseUrl,
          authHeader,
          ...(secret ? { secret } : {}),
        })
        const message = t('settings.approvalActions.connUpdated', '业务连接已保存')
        setConnStatus(message)
        toast.success(message)
      } else {
        await getBackend().approvals.createConnection(teamId, {
          name,
          baseUrl,
          authHeader,
          secret,
        })
        const message = t('settings.approvalActions.connCreated', '业务连接已添加')
        setConnStatus(message)
        toast.success(message)
      }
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

  const saveAction = async () => {
    if (!teamId || !canManageTeam) {
      setActionStatus(t('settings.approvalActions.adminOnly', '只有团队拥有者或管理员可以改配置。'))
      return
    }
    const code = actionCode.trim()
    if (!CODE_RE.test(code)) {
      setActionStatus(t('settings.approvalActions.invalidCode', '动作代码须为 domain.action，例如 customer.update_phone'))
      return
    }
    if (!actionConn) {
      setActionStatus(t('settings.approvalActions.pickConn', '选择连接'))
      return
    }
    const nextReadPath = readPath.trim()
    const nextWritePath = writePath.trim()
    if (!nextReadPath.startsWith('/') || !nextWritePath.startsWith('/')) {
      setActionStatus(t('settings.approvalActions.pathRequired', '查询路径和修改路径都要以 / 开头'))
      return
    }
    setBusy(true)
    setActionStatus(t('settings.approvalActions.saving', '正在保存…'))
    try {
      await getBackend().approvals.putAction(teamId, code, {
        name: actionName.trim(),
        connectionId: actionConn,
        params: actionParams,
        readRequest: {
          method: 'GET',
          path: nextReadPath,
          fields: readFields,
        },
        writeRequest: {
          method: writeMethod,
          path: nextWritePath,
          body: writeBody,
        },
      })
      await getBackend().approvals.putActionRoles(teamId, code, {
        submit: submitRoles,
        approve: approveRoles,
      })
      const message = `${t('settings.approvalActions.actionUpdated', '审批动作已保存')} · ${nextReadPath} · ${nextWritePath}`
      setActionStatus(message)
      toast.success(message)
      setActionDialogOpen(false)
      await load()
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setActionStatus(message)
      toast.error(message)
    } finally {
      setBusy(false)
    }
  }

  const toggle = (list: string[], id: string, set: (next: string[]) => void) => {
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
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

  return (
    <div className="space-y-6">
      <SectionHeader
        icon={ClipboardCheck}
        title={t('settings.approvalActions.title', '审批动作')}
        description={t(
          'settings.approvalActions.description',
          '配置业务连接、动作和两组角色。写凭据只保存在云端。',
        )}
      />
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
      {!canManageTeam ? (
        <p className="text-[12.5px] text-muted-foreground">
          {t('settings.approvalActions.adminOnly', '只有团队拥有者或管理员可以改配置。')}
        </p>
      ) : null}

      <SettingCard>
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold">{t('settings.approvalActions.connections', '业务连接')}</p>
          {canManageTeam ? (
            <Button type="button" size="sm" disabled={busy} onClick={openAddConnection}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              {t('settings.approvalActions.addConnection', '添加连接')}
            </Button>
          ) : null}
        </div>
        {connections === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : connections.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">{t('settings.approvalActions.noConnections', '还没有业务连接。')}</p>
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
                  <p className="font-mono text-[11px] text-muted-foreground">{c.authHeader || 'Authorization'}</p>
                </div>
                {canManageTeam ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => startEditConnection(c)}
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

      <SettingCard>
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-[13px] font-semibold">{t('settings.approvalActions.actions', '动作')}</p>
          {canManageTeam ? (
            <Button type="button" size="sm" disabled={busy || !connections?.length} onClick={openAddAction}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              {t('settings.approvalActions.addAction', '添加动作')}
            </Button>
          ) : null}
        </div>
        {actions === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : actions.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">{t('settings.approvalActions.noActions', '还没有审批动作。')}</p>
        ) : (
          <ul className="space-y-2">
            {actions.map((a) => (
              <li
                key={a.id}
                className="flex items-start justify-between gap-3 rounded-md border border-border-soft px-3 py-2"
                data-testid={`approval-action-${a.code}`}
              >
                <div className="min-w-0">
                  <p className="text-[13px] font-medium">{a.name}</p>
                  <p className="font-mono text-[11px] text-faint">{a.code}</p>
                  <p className="font-mono text-[11px] text-muted-foreground">
                    {a.readRequest?.path} → {a.writeRequest?.path}
                  </p>
                </div>
                {canManageTeam ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => startEditAction(a)}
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
                : t('settings.approvalActions.addConnection', '添加连接')}
            </DialogTitle>
            <DialogDescription>
              {t('settings.approvalActions.connDialogHint', '填写业务系统地址和写凭据。保存后凭据只留在云端。')}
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
              label={
                editingConnId
                  ? t('settings.approvalActions.connSecretOptional', '写凭据（不改可留空）')
                  : t('settings.approvalActions.connSecret', '写凭据')
              }
            >
              <Input
                aria-label={t('settings.approvalActions.connSecret', '写凭据')}
                type="password"
                value={connSecret}
                onChange={(e) => setConnSecret(e.target.value)}
              />
            </Field>
            {connStatus ? <p className="text-[12.5px] text-foreground">{connStatus}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setConnDialogOpen(false)}>
              {t('common.cancel', '取消')}
            </Button>
            <Button
              type="button"
              disabled={busy || (!editingConnId && !connSecret)}
              onClick={() => void saveConnection()}
            >
              {editingConnId
                ? t('settings.approvalActions.saveConnection', '保存连接')
                : t('settings.approvalActions.addConnection', '添加连接')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={actionDialogOpen} onOpenChange={setActionDialogOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {editingActionCode
                ? t('settings.approvalActions.editAction', '修改审批动作')
                : t('settings.approvalActions.newAction', '新建审批动作')}
            </DialogTitle>
            <DialogDescription>
              {t('settings.approvalActions.actionDialogHint', '填写动作信息和业务系统路径。保存后立即生效。')}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Field label={t('settings.approvalActions.actionCode', '动作代码')}>
              <Input
                aria-label={t('settings.approvalActions.actionCode', '动作代码')}
                value={actionCode}
                disabled={Boolean(editingActionCode)}
                onChange={(e) => setActionCode(e.target.value)}
              />
            </Field>
            <Field label={t('settings.approvalActions.actionName', '动作名称')}>
              <Input aria-label={t('settings.approvalActions.actionName', '动作名称')} value={actionName} onChange={(e) => setActionName(e.target.value)} />
            </Field>
            <Field label={t('settings.approvalActions.actionConn', '业务连接')}>
              <select
                aria-label={t('settings.approvalActions.actionConn', '业务连接')}
                className="h-9 w-full rounded-md border border-border bg-paper px-2 text-[13px]"
                value={actionConn}
                onChange={(e) => setActionConn(e.target.value)}
              >
                <option value="">{t('settings.approvalActions.pickConn', '选择连接')}</option>
                {(connections ?? []).map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </Field>
            <Field label={t('settings.approvalActions.readPath', '查询路径')}>
              <Input
                aria-label={t('settings.approvalActions.readPath', '查询路径')}
                className="font-mono text-[12px]"
                value={readPath}
                onChange={(e) => setReadPath(e.target.value)}
              />
            </Field>
            <Field label={t('settings.approvalActions.writePath', '修改路径')}>
              <Input
                aria-label={t('settings.approvalActions.writePath', '修改路径')}
                className="font-mono text-[12px]"
                value={writePath}
                onChange={(e) => setWritePath(e.target.value)}
              />
            </Field>
            <Field label={t('settings.approvalActions.writeMethod', '修改方法')}>
              <select
                aria-label={t('settings.approvalActions.writeMethod', '修改方法')}
                className="h-9 w-full rounded-md border border-border bg-paper px-2 font-mono text-[12px]"
                value={writeMethod}
                onChange={(e) => setWriteMethod(e.target.value as 'POST' | 'PUT' | 'PATCH')}
              >
                <option value="PATCH">PATCH</option>
                <option value="PUT">PUT</option>
                <option value="POST">POST</option>
              </select>
            </Field>
            <div>
              <p className="mb-1 text-[11.5px] text-muted-foreground">{t('settings.approvalActions.submitRoles', '谁能发起')}</p>
              <div className="flex flex-wrap gap-2">
                {roles.map((r) => (
                  <label key={`s-${r.id}`} className="flex items-center gap-1 text-[12px]">
                    <input type="checkbox" checked={submitRoles.includes(r.id)} onChange={() => toggle(submitRoles, r.id, setSubmitRoles)} />
                    {r.name}
                  </label>
                ))}
              </div>
            </div>
            <div>
              <p className="mb-1 text-[11.5px] text-muted-foreground">{t('settings.approvalActions.approveRoles', '谁能审批')}</p>
              <div className="flex flex-wrap gap-2">
                {roles.map((r) => (
                  <label key={`a-${r.id}`} className="flex items-center gap-1 text-[12px]">
                    <input type="checkbox" checked={approveRoles.includes(r.id)} onChange={() => toggle(approveRoles, r.id, setApproveRoles)} />
                    {r.name}
                  </label>
                ))}
              </div>
            </div>
            {actionStatus ? <p className="text-[12.5px] text-foreground">{actionStatus}</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setActionDialogOpen(false)}>
              {t('common.cancel', '取消')}
            </Button>
            <Button type="button" disabled={busy || !actionConn} onClick={() => void saveAction()}>
              {t('settings.approvalActions.saveAction', '保存动作')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
