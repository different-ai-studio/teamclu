import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Loader2, Package, Search } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { NATIVE_SCROLLBAR_CLASS } from '@/lib/ui/native-scrollbar'
import { capabilityPackMatchesQuery } from '@/lib/capability-packs/list-filter'
import {
  isPendingBuiltinPack,
  officialCapabilityPackCatalog,
  resolveBuiltinCapabilityPack,
} from '@/lib/capability-packs/builtins'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useTeamShareBrowserStore } from '@/stores/team-share-browser'
import { CapabilityPackEmptyState } from './CapabilityPackEmptyState'

/**
 * Browse view for capability packs, the packs counterpart of Skills 市场.
 * Owners and admins see official packs they can add. Members only see packs
 * already in the team; an empty team catalog uses the same empty hero as Skills.
 */
export function CapabilityPackCatalog() {
  const { t } = useTranslation()
  const { canManageTeam } = useTeamPermissions()
  const packs = useTeamShareBrowserStore((s) => s.packs)
  const skillRegistry = useTeamShareBrowserStore((s) => s.skillRegistry)
  const loadSection = useTeamShareBrowserStore((s) => s.loadSection)
  const openDetail = useTeamShareBrowserStore((s) => s.openDetail)
  const create = useTeamShareBrowserStore((s) => s.createCapabilityPack)
  const [q, setQ] = React.useState('')
  const [adding, setAdding] = React.useState<string | null>(null)

  React.useEffect(() => {
    void loadSection('packs', { force: false })
    void loadSection('skills', { force: false })
  }, [loadSection])

  const rows = React.useMemo(() => {
    if (!packs.loaded && packs.loading) return []
    const source = canManageTeam ? officialCapabilityPackCatalog(packs.items) : packs.items
    return source.filter((pack) => capabilityPackMatchesQuery(pack, q))
  }, [canManageTeam, packs.items, packs.loaded, packs.loading, q])

  const catalogEmpty = packs.loaded && !packs.loading && packs.items.length === 0 && !canManageTeam

  async function addPack(slug: string) {
    const resolved = resolveBuiltinCapabilityPack(slug, skillRegistry)
    if (!resolved) return
    setAdding(slug)
    try {
      await create(resolved.pack)
      toast.success(t('teamShare.packsAdded', 'Added to the team catalog. Each member installs it for themselves.'))
      if (resolved.missingSkillSlugs.length) {
        toast.message(
          t('teamShare.packsMissingSkills', '{{count}} skills are not in the team registry yet: {{slugs}}', {
            count: resolved.missingSkillSlugs.length,
            slugs: resolved.missingSkillSlugs.join(', '),
          }),
        )
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setAdding(null)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-3 border-b border-border px-5 py-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-panel text-muted-foreground">
          <Package className="h-[17px] w-[17px]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-bold text-foreground">
            {canManageTeam
              ? t('teamShare.packsCatalogTitle', '能力包目录')
              : t('teamShare.packs', 'Capability packs')}
          </div>
        </div>
        <div className="relative w-40">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-8 pl-7 text-[12.5px]"
            placeholder={t('common.search', '搜索')}
          />
        </div>
      </div>

      <div className={cn('min-h-0 flex-1 overflow-y-auto px-3 py-2', NATIVE_SCROLLBAR_CLASS)}>
        {(!packs.loaded || packs.loading) && packs.items.length === 0 ? (
          <div className="flex justify-center py-10 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        ) : catalogEmpty ? (
          <CapabilityPackEmptyState canManageTeam={canManageTeam} />
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-3 py-10 text-[13px] text-muted-foreground">
            {t('teamShare.packsNoMatch', 'No matching capability packs')}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-[12px]"
              onClick={() => setQ('')}
            >
              {t('teamShare.marketplaceClearFilter', '清除筛选')}
            </Button>
          </div>
        ) : (
          <ul className="space-y-1">
            {rows.map((pack) => {
              const pending = isPendingBuiltinPack(pack)
              return (
                <li key={pack.slug}>
                  <div
                    role="button"
                    tabIndex={0}
                    className={cn(
                      'flex w-full cursor-pointer items-start gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-selected',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    )}
                    onClick={() => openDetail({ kind: 'pack', slug: pack.slug })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        openDetail({ kind: 'pack', slug: pack.slug })
                      }
                    }}
                  >
                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                      <Package className="h-[15px] w-[15px]" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold text-foreground">
                        {pack.displayName}{' '}
                        <span className="font-mono text-[11px] font-normal text-faint">{pack.slug}</span>
                      </div>
                      <div className="line-clamp-1 text-[12px] text-muted-foreground">
                        {pack.summary || (pending ? t('teamShare.packsNotInCatalog', 'Not in the team yet') : pack.slug)}
                      </div>
                    </div>
                    <div className="shrink-0 pt-0.5" onClick={(e) => e.stopPropagation()}>
                      {pending && canManageTeam ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 text-[12px]"
                          disabled={adding === pack.slug}
                          onClick={() => void addPack(pack.slug)}
                        >
                          {adding === pack.slug ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                          {t('teamShare.packsSave', 'Add to team')}
                        </Button>
                      ) : pending ? null : (
                        <span className="inline-flex items-center gap-1 text-[11.5px] text-muted-foreground">
                          <Check className="h-3.5 w-3.5" />
                          {t('teamShare.packsInTeam', '已在团队里')}
                        </span>
                      )}
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
