import { useTranslation } from 'react-i18next'
import {
  teamGatewayTierLabel,
  type TeamGatewayTier,
} from '@/lib/agent/team-model-label'
import {
  teamModelTierDetail,
  teamModelTierDetailLabels,
} from '@/lib/agent/team-model-tier-detail'
import { cn } from '@/lib/utils'

export function TeamModelTierDetail({
  tier,
  side,
  maxHeight,
}: {
  tier: TeamGatewayTier
  side: 'left' | 'right'
  maxHeight?: number
}) {
  useTranslation()
  const copy = teamModelTierDetail(tier)
  const labels = teamModelTierDetailLabels()

  return (
    <aside
      data-team-tier-detail={tier}
      className={cn(
        'absolute -bottom-px z-10 w-[16.25rem] overflow-y-auto border bg-popover p-3.5 text-popover-foreground shadow-md',
        side === 'right'
          ? 'left-full rounded-r-md rounded-l-none border-l-0'
          : 'right-full rounded-l-md rounded-r-none border-r-0',
      )}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <div className="text-[15px] font-semibold">{teamGatewayTierLabel(tier)}</div>
      <p className="mt-1.5 text-[12.5px] leading-[1.55] text-muted-foreground">{copy.lead}</p>
      <div className="mt-3">
        <div className="text-[12px] font-semibold">{labels.suitable}</div>
        <ul className="mt-1 list-disc pl-4 text-[12.5px] leading-[1.55] text-muted-foreground">
          {copy.uses.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
      <div className="mt-3">
        <div className="text-[12px] font-semibold">{labels.unsuitable}</div>
        <p className="mt-1 text-[12.5px] leading-[1.55] text-muted-foreground">{copy.avoid}</p>
      </div>
      <div className="mt-3">
        <div className="text-[15px] font-semibold">{labels.cost}</div>
        <div className="mt-1 text-[12px] font-semibold">{copy.costLevel}</div>
        <div className="mt-1.5 grid grid-cols-3 gap-1" aria-hidden="true">
          {[1, 2, 3].map((step) => (
            <span
              key={step}
              className={cn(
                'h-1.5 rounded-full',
                step <= copy.meter ? 'bg-foreground/70' : 'bg-border',
              )}
            />
          ))}
        </div>
      </div>
    </aside>
  )
}
