import { useTranslation } from 'react-i18next'
import { useActorDisplayName } from '@/hooks/use-actor-display-name'

/** The shared hook answers an unresolved name with a slice of the id; nobody can act on that. */
export function ActorName({ id }: { id: string }) {
  const { t } = useTranslation()
  const name = useActorDisplayName(id)
  if (name && name !== id.slice(0, 8)) return <>{name}</>
  return <span title={id}>{t('approvals.nameUnavailable', '名称不可见')}</span>
}
