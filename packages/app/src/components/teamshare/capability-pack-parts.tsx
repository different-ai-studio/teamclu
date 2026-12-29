import * as React from 'react'
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { capabilityPackCategory, type CapabilityPackCategory } from '@/lib/capability-packs/categories'
import { cn } from '@/lib/utils'

/*
 * Pieces the pack list, catalog, empty state and detail page share, so a pack
 * looks like the same thing in all four.
 */

// Low-chroma washes: the tile tells packs apart, it is not an accent.
const GLYPH_TINT: Record<CapabilityPackCategory, string> = {
  work: 'bg-sky-600/10 text-sky-800 dark:bg-sky-400/15 dark:text-sky-200',
  create: 'bg-violet-600/10 text-violet-800 dark:bg-violet-400/15 dark:text-violet-200',
  content: 'bg-amber-600/10 text-amber-800 dark:bg-amber-400/15 dark:text-amber-200',
  storage: 'bg-emerald-600/10 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-200',
  ops: 'bg-slate-600/10 text-slate-700 dark:bg-slate-400/15 dark:text-slate-200',
  other: 'bg-muted text-muted-foreground',
}

/** The pack's initial on a tile colored by what the pack is for. */
export function PackGlyph({ slug, name, className }: { slug: string; name: string; className?: string }) {
  const initial = Array.from(name.trim() || slug)[0]?.toUpperCase() ?? ''
  return (
    <span
      aria-hidden
      // Generated content, so the name is not read or matched twice.
      data-initial={initial}
      className={cn(
        'flex h-9 w-9 shrink-0 select-none items-center justify-center rounded-[10px] text-[15px] font-semibold',
        'before:content-[attr(data-initial)]',
        GLYPH_TINT[capabilityPackCategory(slug)],
        className,
      )}
    />
  )
}

/** Team, machine, account: the three things that happen before a pack works. */
export function PackSteps({ canManageTeam, addedToTeam }: { canManageTeam: boolean; addedToTeam: boolean }) {
  const { t } = useTranslation()
  const steps = [
    {
      title: canManageTeam
        ? t('teamShare.packsSteps.add', 'Add to the team')
        : t('teamShare.packsSteps.addMember', 'An admin adds it'),
      body: canManageTeam
        ? t('teamShare.packsSteps.addBody', 'Pick the packs your team needs from the catalog.')
        : t('teamShare.packsSteps.addMemberBody', 'Ask a team owner or admin for the pack you need.'),
      done: addedToTeam,
    },
    {
      title: t('teamShare.packsSteps.install', 'Install on this machine'),
      body: t('teamShare.packsSteps.installBody', 'Skills and tools are set up for this machine’s agent in one go.'),
      done: false,
    },
    {
      title: t('teamShare.packsSteps.signIn', 'Sign in and use it'),
      body: t('teamShare.packsSteps.signInBody', 'Sign in with your own account, then ask the agent in chat.'),
      done: false,
    },
  ]
  return (
    <div className="@container overflow-hidden rounded-[14px] border border-border bg-paper" data-testid="packs-steps">
      <ol className="grid @lg:grid-cols-3">
        {steps.map((step, index) => (
          <li
            key={index}
            className="flex gap-3 border-t border-border-soft p-4 first:border-t-0 @lg:border-l @lg:border-t-0 @lg:first:border-l-0"
          >
            <span
              className={cn(
                'flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold',
                step.done ? 'bg-foreground text-background' : 'bg-panel text-ink-2',
              )}
            >
              {step.done ? <Check className="h-3 w-3" aria-label={t('teamShare.packsSteps.done', 'Done')} /> : index + 1}
            </span>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold leading-6 text-foreground">{step.title}</div>
              <p className="mt-0.5 text-pretty text-[12px] leading-relaxed text-muted-foreground">{step.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}

/** A quiet section label with its count. */
export function PackGroupLabel({ children, count }: { children: React.ReactNode; count?: number }) {
  return (
    <h2 className="mb-2.5 flex items-baseline gap-1.5 text-[12.5px] font-semibold text-ink-2">
      {children}
      {count === undefined ? null : <span className="font-mono text-[11px] font-normal text-faint">{count}</span>}
    </h2>
  )
}
