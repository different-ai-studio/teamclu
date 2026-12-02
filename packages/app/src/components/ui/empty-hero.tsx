import * as React from 'react'
import { ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils'

/*
 * The parts of a section's first-run page — what 所有应用 and Skills 市场 show
 * when there is nothing in them yet: an illustration, a pitch, then rows of
 * ways to start. One file so the two pages stay one design.
 *
 * Nothing here is coral: the section header's own primary button (if it has
 * one) already is, and these pages invite people towards it.
 */

/** A paper card for the fanned illustration; position it with `className`. */
export function EmptyHeroCard({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        'absolute h-[104px] w-[150px] overflow-hidden rounded-[10px] border border-border bg-paper shadow-[0_1px_2px_rgba(26,26,20,0.04),0_8px_24px_rgba(26,26,20,0.06)]',
        className,
      )}
    >
      {children}
    </div>
  )
}

/** A window title bar: three quiet dots. */
export function EmptyHeroCardBar({ children }: { children?: React.ReactNode }) {
  return (
    <div className="flex h-4 items-center gap-[3px] border-b border-border-soft pl-[7px]">
      {[0, 1, 2].map((i) => (
        <i key={i} className="h-1 w-1 rounded-full bg-selected" />
      ))}
      {children}
    </div>
  )
}

/** A line of placeholder text. */
export function EmptyHeroLine({ width, className }: { width: string; className?: string }) {
  return <div className={cn('mb-1.5 h-[5px] rounded-full bg-panel', className)} style={{ width }} />
}

/** The three-card stage: left tilted, right tilted, middle on top. */
export function EmptyHeroArt({ left, middle, right }: { left: React.ReactNode; middle: React.ReactNode; right: React.ReactNode }) {
  return (
    <div aria-hidden className="relative mx-auto mb-7 h-[132px] w-[300px]">
      <EmptyHeroCard className="left-1.5 top-[22px] -rotate-6">{left}</EmptyHeroCard>
      <EmptyHeroCard className="right-1.5 top-[22px] rotate-6">{right}</EmptyHeroCard>
      <EmptyHeroCard className="left-[75px] top-1 z-[1]">{middle}</EmptyHeroCard>
    </div>
  )
}

export function EmptyHeroPage({ children, testId }: { children: React.ReactNode; testId?: string }) {
  return (
    <div className="mx-auto w-full max-w-[600px] px-2 pb-10 pt-14" data-testid={testId}>
      {children}
    </div>
  )
}

/** Title, one paragraph, and a row of what you get for free. */
export function EmptyHeroPitch({ title, subtitle, capabilities }: { title: string; subtitle: string; capabilities: string[] }) {
  return (
    <>
      <h2 className="text-center text-[20px] font-bold tracking-[0.2px] text-foreground">{title}</h2>
      <p className="mx-auto mt-2.5 max-w-[440px] text-center text-[13.5px] leading-[1.75] text-ink-2">{subtitle}</p>
      <div className="mt-4 flex flex-wrap justify-center gap-1.5">
        {capabilities.map((cap) => (
          <span
            key={cap}
            className="rounded-full border border-border bg-paper px-2.5 py-0.5 text-[11.5px] text-muted-foreground"
          >
            {cap}
          </span>
        ))}
      </div>
    </>
  )
}

/** A quiet label with a dashed rule running out to the right. */
export function EmptyHeroSection({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-2.5 mt-9 flex items-center gap-2.5 text-[11.5px] text-faint after:flex-1 after:border-t after:border-dashed after:border-border">
      {children}
    </div>
  )
}

export interface EmptyHeroIdea {
  key: string
  text: string
  tag?: string
}

/** Sentences to start from, one row each, in a single paper card. */
export function EmptyHeroIdeaList({
  ideas,
  disabled,
  onPick,
}: {
  ideas: EmptyHeroIdea[]
  disabled?: boolean
  onPick: (idea: EmptyHeroIdea) => void
}) {
  return (
    <ul className="overflow-hidden rounded-[10px] border border-border bg-paper">
      {ideas.map((idea) => (
        <li key={idea.key} className="border-t border-border-soft first:border-t-0">
          <button
            type="button"
            disabled={disabled}
            data-testid="empty-hero-idea"
            onClick={() => onPick(idea)}
            className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-[13px] text-ink-2 hover:bg-selected/40 disabled:opacity-60"
          >
            <span className="min-w-0 flex-1 truncate">{idea.text}</span>
            {idea.tag && (
              <span className="shrink-0 rounded border border-border px-1.5 py-px text-[10.5px] text-muted-foreground">
                {idea.tag}
              </span>
            )}
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-faint" />
          </button>
        </li>
      ))}
    </ul>
  )
}
