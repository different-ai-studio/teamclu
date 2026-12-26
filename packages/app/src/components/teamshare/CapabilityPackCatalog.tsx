import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRight, Loader2, Package, Search } from 'lucide-react'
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
import { CAPABILITY_PACK_CATEGORIES, capabilityPackCategory, type CapabilityPackCategory } from '@/lib/capability-packs/categories'
import { remoteMcpPackServers } from '@/lib/capability-packs/remote-mcp-packs'
import { JIANYING_PACK_SLUG } from '@/lib/capability-packs/jianying'
import { OPS_MCP_PACK_SLUG } from '@/lib/capability-packs/ops-mcp'
import type { CapabilityPack } from '@/lib/backend/cloud-api/capability-packs'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useTeamShareBrowserStore } from '@/stores/team-share-browser'
import { CapabilityPackEmptyState } from './CapabilityPackEmptyState'
import { PackGlyph, PackGroupLabel, PackSteps } from './capability-pack-parts'

const CATEGORY_LABEL: Record<CapabilityPackCategory, { key: string; fallback: string }> = {
  work: { key: 'teamShare.packsCategory.work', fallback: 'Work and collaboration' },
  create: { key: 'teamShare.packsCategory.create', fallback: 'Image, video and audio' },
  content: { key: 'teamShare.packsCategory.content', fallback: 'Content platforms' },
  storage: { key: 'teamShare.packsCategory.storage', fallback: 'Cloud drives' },
  ops: { key: 'teamShare.packsCategory.ops', fallback: 'Operations' },
  other: { key: 'teamShare.packsCategory.other', fallback: 'Other' },
}

/** What installing the pack puts on the machine. */
function packKind(pack: CapabilityPack): string {
  if (pack.slug === OPS_MCP_PACK_SLUG || pack.slug === JIANYING_PACK_SLUG || remoteMcpPackServers(pack.slug)) {
    return 'MCP'
  }
  return pack.connectors.length > 0 ? 'CLI' : 'Skills'
}

function PackCard({ pack, onOpen, action }: { pack: CapabilityPack; onOpen: () => void; action: React.ReactNode }) {
  return (
    <li className="relative rounded-[14px] border border-border bg-paper p-3.5 transition-colors hover:border-foreground/20">
      <div className="flex items-center gap-2.5">
        <PackGlyph slug={pack.slug} name={pack.displayName} />
        <div className="min-w-0 flex-1">
          {/* The button's overlay makes the whole card clickable without
              nesting the action button inside another control. */}
          <button
            type="button"
            onClick={onOpen}
            className="block max-w-full truncate text-left text-[13.5px] font-semibold text-foreground outline-none after:absolute after:inset-0 after:rounded-[14px] focus-visible:after:ring-2 focus-visible:after:ring-ring"
          >
            {pack.displayName}
          </button>
          <div className="truncate font-mono text-[11px] text-faint">
            {packKind(pack)} · {pack.slug}
          </div>
        </div>
        <div className="relative z-[1] shrink-0 self-start">{action}</div>
      </div>
      <p className="mt-2.5 line-clamp-2 text-[12px] leading-relaxed text-muted-foreground">
        {pack.summary || pack.slug}
      </p>
    </li>
  )
}

const GRID_CLASS = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,268px),1fr))] gap-2.5'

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

  const teamRows = rows.filter((pack) => !isPendingBuiltinPack(pack))
  const pendingRows = rows.filter((pack) => isPendingBuiltinPack(pack))
  const showSteps = !q.trim() && packs.loaded && !packs.items.some((pack) => pack.installed)

  const card = (pack: CapabilityPack) => {
    const open = () => openDetail({ kind: 'pack', slug: pack.slug })
    return (
      <PackCard
        key={pack.slug}
        pack={pack}
        onOpen={open}
        action={
          isPendingBuiltinPack(pack) ? (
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
          ) : pack.installed ? (
            <span className="pointer-events-none inline-flex h-7 items-center gap-1.5 text-[12px] text-muted-foreground">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              {t('teamShare.packsInstalledShort', 'Installed')}
            </span>
          ) : (
            <Button type="button" size="sm" className="h-7 text-[12px]" onClick={open}>
              {t('teamShare.packsGoInstall', 'Install')}
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          )
        }
      />
    )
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
          <div className="truncate text-[12px] text-muted-foreground">
            {t('teamShare.packsCatalogSubtitle', 'Skills and tools in one pack. Each member installs and signs in for themselves.')}
          </div>
        </div>
        <div className="relative w-40 shrink-0">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="h-8 pl-7 text-[12.5px]"
            placeholder={t('common.search', '搜索')}
          />
        </div>
      </div>

      <div className={cn('min-h-0 flex-1 overflow-y-auto px-5 py-5', NATIVE_SCROLLBAR_CLASS)}>
        {(!packs.loaded || packs.loading) && packs.items.length === 0 ? (
          <div className="flex justify-center py-10 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
        ) : catalogEmpty ? (
          <CapabilityPackEmptyState canManageTeam={canManageTeam} />
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-3 py-16 text-[13px] text-muted-foreground">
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
          <div className="mx-auto w-full max-w-[1080px] space-y-7 pb-6">
            {showSteps ? <PackSteps canManageTeam={canManageTeam} addedToTeam={packs.items.length > 0} /> : null}
            {teamRows.length > 0 ? (
              <section>
                <PackGroupLabel count={teamRows.length}>{t('teamShare.packsInTeam', '已在团队里')}</PackGroupLabel>
                <ul className={GRID_CLASS}>{teamRows.map(card)}</ul>
              </section>
            ) : null}
            {CAPABILITY_PACK_CATEGORIES.map((category) => {
              const group = pendingRows.filter((pack) => capabilityPackCategory(pack.slug) === category)
              if (group.length === 0) return null
              const label = CATEGORY_LABEL[category]
              return (
                <section key={category}>
                  <PackGroupLabel count={group.length}>{t(label.key, label.fallback)}</PackGroupLabel>
                  <ul className={GRID_CLASS}>{group.map(card)}</ul>
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
