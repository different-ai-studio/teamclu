import { useTranslation } from 'react-i18next'
import type { AppEnvironmentPermission, EnvironmentPermissionLevel } from '@/lib/backend/types'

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
