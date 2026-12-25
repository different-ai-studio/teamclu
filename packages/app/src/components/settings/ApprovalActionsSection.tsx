import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardCheck, Loader2, Plus } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import type {
  ApprovalAction,
  ApprovalConnection,
} from '@/lib/backend/cloud-api/approvals'
import type { OrgRole } from '@/lib/backend/cloud-api/org-roles'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useCurrentTeamStore } from '@/stores/current-team'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SectionHeader, SettingCard } from './shared'

const CODE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

const DEFAULT_PARAMS = `[
  { "name": "customerId", "label": "客户编号", "type": "string", "required": true },
  { "name": "phone", "label": "新手机号", "type": "string", "required": true }
]`
const DEFAULT_READ = `{ "method": "GET", "path": "/customers/{customerId}", "fields": { "phone": "phone" } }`
const DEFAULT_WRITE = `{ "method": "PATCH", "path": "/customers/{customerId}", "body": { "phone": "{phone}" } }`

function parseJson<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new Error(`${label} 不是合法 JSON`)
  }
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

  const [connName, setConnName] = React.useState('客户系统')
  const [connUrl, setConnUrl] = React.useState('https://')
  const [connSecret, setConnSecret] = React.useState('')

  const [actionCode, setActionCode] = React.useState('customer.update_phone')
  const [actionName, setActionName] = React.useState('修改客户手机号')
  const [actionConn, setActionConn] = React.useState('')
  const [paramsJson, setParamsJson] = React.useState(DEFAULT_PARAMS)
  const [readJson, setReadJson] = React.useState(DEFAULT_READ)
  const [writeJson, setWriteJson] = React.useState(DEFAULT_WRITE)
  const [submitRoles, setSubmitRoles] = React.useState<string[]>([])
  const [approveRoles, setApproveRoles] = React.useState<string[]>([])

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
      setActionConn((prev) => prev || conns[0]?.id || '')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setConnections([])
      setActions([])
    }
  }, [teamId, canManageTeam])

  React.useEffect(() => {
    void load()
  }, [load])

  const createConnection = async () => {
    if (!teamId || !canManageTeam) return
    setBusy(true)
    setError(null)
    try {
      await getBackend().approvals.createConnection(teamId, {
        name: connName.trim(),
        baseUrl: connUrl.trim(),
        secret: connSecret,
      })
      setConnSecret('')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const saveAction = async () => {
    if (!teamId || !canManageTeam) return
    const code = actionCode.trim()
    if (!CODE_RE.test(code)) {
      setError(t('settings.approvalActions.invalidCode', '动作代码须为 domain.action，例如 customer.update_phone'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await getBackend().approvals.putAction(teamId, code, {
        name: actionName.trim(),
        connectionId: actionConn,
        params: parseJson(paramsJson, '参数'),
        readRequest: parseJson(readJson, '查询接口'),
        writeRequest: parseJson(writeJson, '修改接口'),
      })
      await getBackend().approvals.putActionRoles(teamId, code, {
        submit: submitRoles,
        approve: approveRoles,
      })
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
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
        <p className="mb-3 text-[13px] font-semibold">{t('settings.approvalActions.connections', '业务连接')}</p>
        {connections === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : connections.length === 0 ? (
          <p className="text-[12.5px] text-muted-foreground">{t('settings.approvalActions.noConnections', '还没有业务连接。')}</p>
        ) : (
          <ul className="mb-3 space-y-1 text-[12.5px]">
            {connections.map((c) => (
              <li key={c.id}>
                {c.name} · <span className="font-mono text-[11px] text-faint">{c.baseUrl}</span>
              </li>
            ))}
          </ul>
        )}
        {canManageTeam ? (
          <div className="grid gap-2">
            <Input aria-label={t('settings.approvalActions.connName', '连接名称')} value={connName} onChange={(e) => setConnName(e.target.value)} />
            <Input aria-label={t('settings.approvalActions.connUrl', 'HTTPS 地址')} value={connUrl} onChange={(e) => setConnUrl(e.target.value)} />
            <Input
              aria-label={t('settings.approvalActions.connSecret', '写凭据')}
              type="password"
              value={connSecret}
              onChange={(e) => setConnSecret(e.target.value)}
            />
            <Button size="sm" disabled={busy || !connSecret} onClick={() => void createConnection()}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              {t('settings.approvalActions.addConnection', '添加连接')}
            </Button>
          </div>
        ) : null}
      </SettingCard>

      <SettingCard>
        <p className="mb-3 text-[13px] font-semibold">{t('settings.approvalActions.actions', '动作')}</p>
        {actions === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        ) : actions.length === 0 ? (
          <p className="mb-3 text-[12.5px] text-muted-foreground">{t('settings.approvalActions.noActions', '还没有审批动作。')}</p>
        ) : (
          <ul className="mb-3 space-y-1 text-[12.5px]">
            {actions.map((a) => (
              <li key={a.id}>
                {a.name} · <span className="font-mono text-[11px]">{a.code}</span>
              </li>
            ))}
          </ul>
        )}
        {canManageTeam ? (
          <div className="grid gap-2">
            <Input aria-label={t('settings.approvalActions.actionCode', '动作代码')} value={actionCode} onChange={(e) => setActionCode(e.target.value)} />
            <Input aria-label={t('settings.approvalActions.actionName', '动作名称')} value={actionName} onChange={(e) => setActionName(e.target.value)} />
            <select
              aria-label={t('settings.approvalActions.actionConn', '业务连接')}
              className="h-9 rounded-md border border-border bg-paper px-2 text-[13px]"
              value={actionConn}
              onChange={(e) => setActionConn(e.target.value)}
            >
              <option value="">{t('settings.approvalActions.pickConn', '选择连接')}</option>
              {(connections ?? []).map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            <textarea aria-label={t('settings.approvalActions.params', '参数')} className="min-h-[88px] rounded-md border border-border bg-paper p-2 font-mono text-[11px]" value={paramsJson} onChange={(e) => setParamsJson(e.target.value)} />
            <textarea aria-label={t('settings.approvalActions.read', '查询接口')} className="min-h-[64px] rounded-md border border-border bg-paper p-2 font-mono text-[11px]" value={readJson} onChange={(e) => setReadJson(e.target.value)} />
            <textarea aria-label={t('settings.approvalActions.write', '修改接口')} className="min-h-[64px] rounded-md border border-border bg-paper p-2 font-mono text-[11px]" value={writeJson} onChange={(e) => setWriteJson(e.target.value)} />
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
            <Button size="sm" disabled={busy || !actionConn} onClick={() => void saveAction()}>
              {t('settings.approvalActions.saveAction', '保存动作')}
            </Button>
          </div>
        ) : null}
      </SettingCard>
    </div>
  )
}
