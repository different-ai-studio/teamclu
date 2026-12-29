import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import type { ApprovalAction, ApprovalConnection, ApprovalMatch } from '@/lib/backend/cloud-api/approvals'
import type { OrgRole } from '@/lib/backend/cloud-api/org-roles'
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
import { RolePicker } from './ApprovalActionWizard'
import { SettingCard } from './shared'

const METHODS: ApprovalMatch['method'][] = ['*', 'POST', 'PUT', 'PATCH', 'DELETE']
const PATH_RE = /^(?:\/(?:\*|[A-Za-z0-9\-._~!$&'()+,=:@]+))+\/?$/

type Draft = {
  code: string
  /** The rule is already in the Cloud API, so a retry updates it. */
  stored: boolean
  name: string
  connectionId: string
  method: ApprovalMatch['method']
  path: string
  approve: string[]
  active: boolean
}

export function ApprovalRulesCard({
  teamId,
  rules,
  connections,
  roles,
  canManage,
  onChanged,
}: {
  teamId: string
  rules: ApprovalAction[]
  connections: ApprovalConnection[]
  roles: OrgRole[]
  canManage: boolean
  onChanged: () => Promise<void>
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = React.useState<Draft | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const edit = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d))

  const open = (rule: ApprovalAction | null) => {
    setError(null)
    setDraft({
      code: rule?.code ?? `api.rule_${crypto.randomUUID().replace(/-/g, '')}`,
      stored: Boolean(rule),
      name: rule?.name ?? '',
      connectionId: rule?.connectionId ?? (connections.find((c) => c.directCalls) ?? connections[0])?.id ?? '',
      method: rule?.match?.method ?? '*',
      path: rule?.match?.path ?? '',
      approve: rule?.roles.approve ?? [],
      active: rule ? rule.status === 'active' : true,
    })
  }

  const save = async () => {
    if (!draft) return
    const path = draft.path.trim()
    if (!PATH_RE.test(path)) {
      setError(t('settings.approvalActions.rulePathInvalid', '路径需以 / 开头，例如 /customers/*'))
      return
    }
    if (!roles.some((r) => draft.approve.includes(r.id))) {
      setError(t('settings.approvalActions.needApproveRole', '请选择谁能审批'))
      return
    }
    const rule = {
      kind: 'api' as const,
      name: (draft.name.trim() || `${draft.method} ${path}`).slice(0, 80),
      connectionId: draft.connectionId,
      match: { method: draft.method, path },
    }
    setSaving(true)
    setError(null)
    try {
      const api = getBackend().approvals
      if (!draft.stored) {
        // Off until its approvers are stored.
        await api.putAction(teamId, draft.code, { ...rule, status: 'inactive' })
        edit({ stored: true })
      }
      await api.putActionRoles(teamId, draft.code, { submit: [], approve: draft.approve })
      await api.putAction(teamId, draft.code, { ...rule, status: draft.active ? 'active' : 'inactive' })
      toast.success(t('settings.approvalActions.ruleSaved', '接口规则已保存'))
      setDraft(null)
      await onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const methodLabel = (m: string) => (m === '*' ? t('settings.approvalActions.anyMethod', '所有写请求') : m)
  const fieldClass = 'h-9 w-full rounded-md border border-border bg-paper px-2 text-[12.5px]'

  return (
    <SettingCard>
      <div className="mb-1 flex items-center justify-between gap-3">
        <p className="text-[13px] font-semibold">{t('settings.approvalActions.rules', '接口规则')}</p>
        {canManage ? (
          <Button type="button" size="sm" disabled={!connections.length} onClick={() => open(null)}>
            <Plus className="mr-1 h-3.5 w-3.5" />
            {t('settings.approvalActions.newRule', '新建接口规则')}
          </Button>
        ) : null}
      </div>
      <p className="mb-3 text-[12.5px] text-muted-foreground">
        {t('settings.approvalActions.rulesHintApi', '匹配规则的写请求需要审批，没有匹配到的直接执行。')}
      </p>
      {rules.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">
          {connections.length || !canManage
            ? t('settings.approvalActions.noRules', '还没有接口规则。')
            : t('settings.approvalActions.needConnection', '请先新建业务连接。')}
        </p>
      ) : (
        <ul className="space-y-2">
          {rules.map((r) => {
            const connection = connections.find((c) => c.id === r.connectionId)
            const approvers = roles.filter((role) => r.roles.approve.includes(role.id)).map((role) => role.name)
            return (
              <li
                key={r.id}
                className="flex items-start justify-between gap-3 rounded-md border border-border-soft px-3 py-2"
                data-testid={`approval-rule-${r.id}`}
              >
                <div className="min-w-0">
                  <p className="text-[13px] font-medium">{r.name}</p>
                  <p className="break-all font-mono text-[11px] text-ink-2">
                    {methodLabel(r.match?.method ?? '')} {r.match?.path}
                  </p>
                  <p className="text-[12px] text-muted-foreground">
                    {[
                      r.status === 'active' ? null : t('settings.approvalActions.inactive', '未启用'),
                      connection?.name,
                      `${t('settings.approvalActions.approveRoles', '谁能审批')}: ${approvers.join(', ') || '—'}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
                {canManage ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => open(r)}>
                    <Pencil className="h-3.5 w-3.5" />
                    {t('settings.approvalActions.edit', '修改')}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      <Dialog open={draft !== null} onOpenChange={(next) => !next && !saving && setDraft(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {draft?.stored
                ? t('settings.approvalActions.editRule', '修改接口规则')
                : t('settings.approvalActions.newRule', '新建接口规则')}
            </DialogTitle>
            <DialogDescription>
              {t('settings.approvalActions.rulePathHint', '* 代表一段路径；放在最后时，包含下面的所有路径。')}
            </DialogDescription>
          </DialogHeader>
          {draft ? (
            <div className="grid gap-3">
              <label className="block space-y-1">
                <span className="text-[11.5px] text-muted-foreground">{t('settings.approvalActions.actionConn', '业务连接')}</span>
                <select className={fieldClass} value={draft.connectionId} onChange={(e) => edit({ connectionId: e.target.value })}>
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </label>
              {connections.find((c) => c.id === draft.connectionId)?.directCalls ? null : (
                <p className="text-[12.5px] text-foreground">
                  {t('settings.approvalActions.ruleConnOff', '这个连接还没有开启“允许直接调用”，开启后规则才会生效。')}
                </p>
              )}
              <div className="grid grid-cols-[140px_minmax(0,1fr)] gap-2">
                <label className="block space-y-1">
                  <span className="text-[11.5px] text-muted-foreground">{t('settings.approvalActions.ruleMethod', '请求方法')}</span>
                  <select
                    className={fieldClass}
                    value={draft.method}
                    onChange={(e) => edit({ method: e.target.value as ApprovalMatch['method'] })}
                  >
                    {METHODS.map((m) => (
                      <option key={m} value={m}>{methodLabel(m)}</option>
                    ))}
                  </select>
                </label>
                <label className="block space-y-1">
                  <span className="text-[11.5px] text-muted-foreground">{t('settings.approvalActions.rulePath', '路径')}</span>
                  <Input
                    className="font-mono text-[12px]"
                    placeholder="/customers/*"
                    value={draft.path}
                    maxLength={300}
                    onChange={(e) => edit({ path: e.target.value })}
                  />
                </label>
              </div>
              <label className="block space-y-1">
                <span className="text-[11.5px] text-muted-foreground">
                  {t('settings.approvalActions.ruleName', '名称（选填，审批人会看到）')}
                </span>
                <Input value={draft.name} maxLength={80} onChange={(e) => edit({ name: e.target.value })} />
              </label>
              <RolePicker
                legend={t('settings.approvalActions.approveRoles', '谁能审批')}
                roles={roles}
                value={draft.approve}
                onChange={(approve) => edit({ approve })}
              />
              <label className="flex items-center gap-2 text-[12.5px]">
                <input
                  type="checkbox"
                  className="accent-foreground"
                  checked={draft.active}
                  onChange={(e) => edit({ active: e.target.checked })}
                />
                {t('settings.approvalActions.ruleActive', '启用（停用后，匹配的请求会直接执行）')}
              </label>
              {error ? <p role="alert" className="text-[12.5px] text-destructive">{error}</p> : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
              {t('common.cancel', '取消')}
            </Button>
            <Button type="button" disabled={saving} onClick={() => void save()}>
              {t('settings.approvalActions.saveRule', '保存规则')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingCard>
  )
}
