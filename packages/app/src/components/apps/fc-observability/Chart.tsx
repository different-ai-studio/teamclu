import { useId } from 'react'
import { windowClock } from './data'
import type { FcWindow } from './data'

export interface ChartSeries {
  label: string
  points: { ts: number; value: number | undefined }[]
  tone?: 'secondary' | 'error'
}

const WIDTH = 420, HEIGHT = 136, LEFT = 54, RIGHT = 406, TOP = 12, BOTTOM = 111
const STROKE = { primary: 'var(--chart-2)', secondary: 'var(--chart-4)', error: 'var(--destructive)' }

export function FcChart({ label, window, series, marker, format = String, showPointMarkers = true }: {
  label: string
  window: FcWindow
  series: ChartSeries[]
  marker?: { ts: string; label: string }
  format?: (value: number) => string
  showPointMarkers?: boolean
}) {
  const title = useId()
  const clock = windowClock(window)
  const start = Date.parse(window.from), end = Date.parse(window.to)
  const max = series.reduce(
    (top, line) => line.points.reduce((peak, point) => Math.max(peak, point.value ?? 0), top), 0,
  )
  const ceiling = max > 0 ? max * 1.12 : 1
  const x = (ts: number) => LEFT + (RIGHT - LEFT) * Math.max(0, Math.min(1, (ts - start) / (end - start)))
  const y = (value: number) => BOTTOM - (BOTTOM - TOP) * value / ceiling

  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="block h-auto w-full" role="img" aria-labelledby={title}>
      <title id={title}>{label}</title>
      {[0, 0.5, 1].map((step) => (
        <g key={step}>
          <line x1={LEFT} x2={RIGHT} y1={y(ceiling * step)} y2={y(ceiling * step)} className="stroke-border" />
          <text x={LEFT - 5} y={y(ceiling * step) + 3} textAnchor="end" className="fill-muted-foreground font-mono text-[9px]">
            {format(ceiling * step)}
          </text>
        </g>
      ))}
      {[start, start + (end - start) / 2, end].map((ts) => (
        <text key={ts} x={x(ts)} y={HEIGHT - 8} textAnchor={ts === start ? 'start' : ts === end ? 'end' : 'middle'} className="fill-muted-foreground font-mono text-[9px]">
          {clock(ts)}
        </text>
      ))}
      {series.map((line) => {
        const stroke = STROKE[line.tone ?? 'primary']
        let contiguous = false
        const path = line.points.map(({ ts, value }) => {
          if (value === undefined) { contiguous = false; return '' }
          const command = contiguous ? 'L' : 'M'
          contiguous = true
          return `${command}${x(ts)},${y(value)}`
        }).join(' ')
        return (
          <g key={line.label}>
            <path d={path} fill="none" stroke={stroke} strokeWidth={1.5} />
            {showPointMarkers && line.points.map(({ ts, value }, i) => value === undefined ? null : (
              <circle key={i} cx={x(ts)} cy={y(value)} r={line.points.length > 100 ? 0.9 : 1.8} fill={stroke}>
                <title>{clock(ts)} · {line.label} · {format(value)}</title>
              </circle>
            ))}
          </g>
        )
      })}
      {marker && (
        <line x1={x(Date.parse(marker.ts))} x2={x(Date.parse(marker.ts))} y1={TOP} y2={BOTTOM} className="stroke-foreground" strokeDasharray="3 4">
          <title>{marker.label} · {clock(marker.ts)}</title>
        </line>
      )}
    </svg>
  )
}
