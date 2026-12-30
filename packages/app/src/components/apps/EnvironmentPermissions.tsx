import { useTranslation } from 'react-i18next'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { EnvironmentChoice } from '@/lib/apps/environment-target'
import type { AppEnvironmentPermission, EnvironmentPermissionLevel, EnvironmentPolicy, EnvironmentPolicyEdit } from '@/lib/backend/types'

const levels = ['inherit', 'none', 'read', 'write', 'admin'] as const

interface Props extends Omit<AppEnvironmentPermission, 'bindingRevision'> {
  appId: string
  memberName: string
  expectedRevision: string
  onSave: (appId: string, appEnvironmentId: string, memberId: string,
    level: EnvironmentPermissionLevel, expectedRevision: string) => Promise<void>
}

export function EnvironmentPermissions({
  appId, appEnvironmentId, memberId, memberName, name, effectiveRole, level, expectedRevision, editable, onSave,
}: Props) {
  const { t } = useTranslation()
  const canEdit = editable && typeof expectedRevision === 'string' &&
    /^(0|[1-9][0-9]{0,18})$/.test(expectedRevision) && BigInt(expectedRevision) <= 9223372036854775807n
  const label = (value: EnvironmentPermissionLevel) => {
    if (value === 'inherit') return t('apps.access.inherit', '继承应用权限')
    if (value === 'none') return t('apps.access.none', '无权限')
    return t(`apps.controlPanel.permission.${value}`, value)
  }

  return (
    <label className="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">
      <span className="min-w-0 flex-1 truncate text-ink-2" title={name}>{name}</span>
      <span>{t('apps.access.effective', '有效权限')} · {label(effectiveRole)}</span>
      <select
        aria-label={`${memberName} · ${name}`}
        className="h-8 rounded-[7px] border border-border bg-paper px-2 text-foreground disabled:opacity-50"
        disabled={!canEdit}
        value={level}
        onChange={(event) => {
          const value = levels.find(option => option === event.target.value)
          if (canEdit && value && value !== level) {
            void onSave(appId, appEnvironmentId, memberId, value, expectedRevision)
          }
        }}
      >
        {levels.map(value => <option key={value} value={value}>{label(value)}</option>)}
      </select>
    </label>
  )
}

export const policyModeLabel = {
  direct: 'apps.requests.direct',
  approval_required: 'apps.requests.approval_required',
  promotion_only: 'apps.requests.promotion_only',
}
const modes = ['direct', 'promotion_only', 'approval_required'] as const
const toggle = (ids: string[], id: string) => ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id]

export function EnvironmentPolicyEditor({ policy, sources, onSave }: {
  policy: EnvironmentPolicy
  sources: EnvironmentChoice[]
  onSave: (input: EnvironmentPolicyEdit) => void
}) {
  const { t } = useTranslation()
  const [mode, setMode] = useState(policy.mode)
  const [confirmed, setConfirmed] = useState(false)
  const removingProtection = policy.protected && mode === 'direct'
  const [paths, setPaths] = useState(policy.sourceEnvironmentIds)
  const choices = new Map(sources.map(e => [e.appEnvironmentId, e.name]))
  const invalid = (policy.protected && policy.revision === 0) || (removingProtection && !confirmed) ||
    (mode !== 'direct' && !paths.length) || paths.some(id => !choices.has(id))
  const changed = mode !== policy.mode || paths !== policy.sourceEnvironmentIds

  function options(values: Map<string, string>, selected: string[], change: (ids: string[]) => void) {
    return [...new Set([...values.keys(), ...selected])].map(id =>
      <label key={id} className="flex items-center gap-2 break-all">
        <input type="checkbox" checked={selected.includes(id)} onChange={() => change(toggle(selected, id))} />
        {values.get(id) ?? t('apps.requests.unavailable') + ' · ' + id.slice(0, 8)}
      </label>)
  }

  return <>
    <label className="flex items-center gap-2">{t('apps.requests.mode')}
      <select className="rounded-[7px] border border-border bg-paper px-2 py-1.5" value={mode}
        onChange={event => {
          setConfirmed(false)
          setMode(modes.find(value => value === event.target.value) ?? mode)
        }}>
        {modes.map(value => <option key={value} value={value}
          disabled={value === 'direct' ? policy.protected && policy.revision === 0 : !sources.length}>{t(policyModeLabel[value])}</option>)}
      </select>
    </label>
    <fieldset className="flex flex-wrap gap-3">
      <legend className="mb-1 font-semibold">{t('apps.requests.paths')}</legend>
      {options(choices, paths, setPaths)}
    </fieldset>
    {mode === 'approval_required' && <p>{t('apps.requests.approvers')}</p>}
    <p className="text-muted-foreground">{t('apps.requests.warning')}</p>
    {removingProtection && <label className="flex items-start gap-2">
      <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
      {t('apps.requests.confirmDirect')}
    </label>}
    <Button size="sm" disabled={invalid || !changed}
      onClick={() => onSave({ expectedRevision: policy.revision, mode, sourceEnvironmentIds: paths })}>
      {t('apps.requests.save')}
    </Button>
  </>
}
