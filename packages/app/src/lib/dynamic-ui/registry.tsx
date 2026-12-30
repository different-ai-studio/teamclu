import * as React from "react"
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  Info,
  PanelRightOpen,
  Search,
  TrendingDown,
  TrendingUp,
} from "lucide-react"
import type { ComponentRegistry, ComponentRenderProps } from "@json-render/react"
import { useActions, useBoundProp, useStateBinding } from "@json-render/react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from "@/components/ui/card"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { cn } from "@/lib/utils"

function formatNumericValue(
  val: string | number | unknown,
  format?: "text" | "number" | "currency" | "percent" | "badge",
): string {
  if (val === null || val === undefined || val === "") return "-"
  if (format === "text" || format === "badge") return String(val)
  const num = typeof val === "number" ? val : Number(val)
  if (!Number.isFinite(num)) return String(val)
  switch (format) {
    case "currency":
      return new Intl.NumberFormat("zh-CN", {
        style: "currency",
        currency: "CNY",
        maximumFractionDigits: 2,
      }).format(num)
    case "percent":
      return new Intl.NumberFormat("zh-CN", {
        style: "percent",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(num / 100)
    case "number":
    default:
      return new Intl.NumberFormat("zh-CN").format(num)
  }
}

// ── Layout & Containers ────────────────────────────────────────────────────

function CardRenderer({
  element,
  children,
  slots,
}: ComponentRenderProps<{
  title?: string
  description?: string
}>) {
  const { props } = element
  const headerSlot = slots?.header
  const footerSlot = slots?.footer

  return (
    <Card className="w-full rounded-[14px] border-border bg-paper shadow-none">
      {(props.title || props.description || headerSlot) && (
        <CardHeader className="pb-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              {props.title && (
                <CardTitle className="text-[14px] font-semibold text-foreground">
                  {props.title}
                </CardTitle>
              )}
              {props.description && (
                <CardDescription className="mt-0.5 text-[12px] text-muted-foreground">
                  {props.description}
                </CardDescription>
              )}
            </div>
            {headerSlot ? <div className="shrink-0">{headerSlot}</div> : null}
          </div>
        </CardHeader>
      )}
      <CardContent className="space-y-3 text-[13px]">{children}</CardContent>
      {footerSlot ? (
        <div className="flex items-center border-t border-border-soft px-6 py-3">{footerSlot}</div>
      ) : null}
    </Card>
  )
}

function StackRenderer({
  element,
  children,
}: ComponentRenderProps<{
  direction?: "row" | "column"
  gap?: "sm" | "md" | "lg"
  align?: "start" | "center" | "end" | "stretch"
  justify?: "start" | "center" | "end" | "between" | "around"
  wrap?: boolean
}>) {
  const { props } = element
  const gapClass = { sm: "gap-2", md: "gap-3.5", lg: "gap-5" }[props.gap || "md"]
  const alignClass = {
    start: "items-start",
    center: "items-center",
    end: "items-end",
    stretch: "items-stretch",
  }[props.align || "stretch"]
  const justifyClass = {
    start: "justify-start",
    center: "justify-center",
    end: "justify-end",
    between: "justify-between",
    around: "justify-around",
  }[props.justify || "start"]

  return (
    <div
      className={cn(
        "flex",
        props.direction === "row" ? "flex-row" : "flex-col",
        props.wrap && "flex-wrap",
        gapClass,
        alignClass,
        justifyClass,
      )}
    >
      {children}
    </div>
  )
}

function KpiGridRenderer({
  element,
  children,
}: ComponentRenderProps<{ columns?: 2 | 3 | 4 }>) {
  const cols = element.props.columns ?? 3
  const colsClass =
    cols === 2
      ? "grid-cols-1 sm:grid-cols-2"
      : cols === 4
        ? "grid-cols-2 lg:grid-cols-4"
        : "grid-cols-1 sm:grid-cols-3"
  return <div className={cn("grid gap-2.5", colsClass)}>{children}</div>
}

const TabsContext = React.createContext<{ activeTab: string }>({ activeTab: "" })

function TabsRenderer({
  element,
  children,
}: ComponentRenderProps<{
  tabs: Array<{ id: string; label: string; badge?: string }>
  defaultTab?: string
}>) {
  const tabs = React.useMemo(
    () => (Array.isArray(element.props.tabs) ? element.props.tabs : []),
    [element.props.tabs],
  )
  const firstId = element.props.defaultTab || tabs[0]?.id || ""
  const [activeTab, setActiveTab] = React.useState(firstId)

  React.useEffect(() => {
    if (!tabs.some((t) => t.id === activeTab) && firstId) {
      setActiveTab(firstId)
    }
  }, [tabs, activeTab, firstId])

  if (tabs.length === 0) return <>{children}</>

  return (
    <TabsContext.Provider value={{ activeTab }}>
      <div className="space-y-2.5" data-testid="dynamic-ui-tabs">
        <div
          role="tablist"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-panel p-1"
        >
          {tabs.map((tab) => {
            const active = tab.id === activeTab
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-[7px] px-2.5 py-1 text-[12px] transition-colors",
                  active
                    ? "bg-paper font-semibold text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {tab.badge ? (
                  <span className="font-mono text-[10.5px] text-faint">{tab.badge}</span>
                ) : null}
              </button>
            )
          })}
        </div>
        <div>{children}</div>
      </div>
    </TabsContext.Provider>
  )
}

function TabPanelRenderer({
  element,
  children,
}: ComponentRenderProps<{ tabId: string }>) {
  const { activeTab } = React.useContext(TabsContext)
  if (activeTab && element.props.tabId !== activeTab) return null
  return <div role="tabpanel">{children}</div>
}

function DividerRenderer({
  element,
}: ComponentRenderProps<{ orientation?: "horizontal" | "vertical" }>) {
  return <Separator orientation={element.props.orientation} />
}

// ── Enterprise Data Display ────────────────────────────────────────────────

function MetricRenderer({
  element,
}: ComponentRenderProps<{
  label: string
  valuePath?: string
  value?: string | number
  format?: "number" | "currency" | "percent"
}>) {
  const { props } = element
  const [boundValue] = useStateBinding<string | number>(props.valuePath || "")
  const displayValue = props.value ?? boundValue ?? "-"

  return (
    <div className="flex flex-col">
      {props.label && <span className="text-[12px] text-muted-foreground">{props.label}</span>}
      <span className="font-mono text-xl font-semibold text-foreground">
        {formatNumericValue(displayValue, props.format)}
      </span>
    </div>
  )
}

function MetricCardRenderer({
  element,
}: ComponentRenderProps<{
  label: string
  value?: string | number
  valuePath?: string
  format?: "number" | "currency" | "percent"
  delta?: string
  trend?: "up" | "down" | "flat"
  hint?: string
}>) {
  const { props } = element
  const [boundValue] = useStateBinding<string | number>(props.valuePath || "")
  const displayValue = props.value ?? boundValue ?? "-"

  const trendClass =
    props.trend === "up"
      ? "text-emerald-600 dark:text-emerald-400"
      : props.trend === "down"
        ? "text-destructive"
        : "text-muted-foreground"

  return (
    <div
      className="rounded-[10px] border border-border bg-background/60 px-3 py-2.5"
      data-testid="dynamic-ui-metric-card"
    >
      <div className="text-[11.5px] text-muted-foreground">{props.label}</div>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <span className="font-mono text-[18px] font-semibold tracking-tight text-foreground">
          {formatNumericValue(displayValue, props.format)}
        </span>
        {props.delta ? (
          <span className={cn("inline-flex items-center gap-0.5 font-mono text-[11px]", trendClass)}>
            {props.trend === "up" ? <TrendingUp className="h-3 w-3" /> : null}
            {props.trend === "down" ? <TrendingDown className="h-3 w-3" /> : null}
            {props.delta}
          </span>
        ) : null}
      </div>
      {props.hint ? <div className="mt-1 text-[11px] text-faint">{props.hint}</div> : null}
    </div>
  )
}

function KeyValueGridRenderer({
  element,
}: ComponentRenderProps<{
  title?: string
  items: Array<{ label: string; value: string | number; mono?: boolean; badge?: string }>
}>) {
  const items = Array.isArray(element.props.items) ? element.props.items : []
  if (items.length === 0) return null
  return (
    <div
      className="border-t border-dashed border-border-soft pt-2.5"
      data-testid="dynamic-ui-kv-grid"
    >
      {element.props.title ? (
        <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-faint">
          {element.props.title}
        </div>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[12.5px]">
        {items.map((item, idx) => (
          <React.Fragment key={`${item.label}-${idx}`}>
            <dt className="text-muted-foreground whitespace-nowrap">{item.label}</dt>
            <dd className="flex flex-wrap items-center gap-1.5 text-foreground min-w-0">
              <span className={cn(item.mono && "font-mono text-[12px]")}>{String(item.value)}</span>
              {item.badge ? (
                <Badge variant="outline" className="px-1.5 py-0 text-[10.5px] font-normal">
                  {item.badge}
                </Badge>
              ) : null}
            </dd>
          </React.Fragment>
        ))}
      </dl>
    </div>
  )
}

function escapeCsvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value)
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

function DataTableRenderer({
  element,
}: ComponentRenderProps<{
  title?: string
  columns: Array<{
    key: string
    label: string
    align?: "left" | "right" | "center"
    format?: "text" | "number" | "currency" | "percent" | "badge"
  }>
  rows: Array<Record<string, unknown>>
  searchable?: boolean
  sortable?: boolean
  exportable?: boolean
  pageSize?: number
}>) {
  const columns = React.useMemo(
    () => (Array.isArray(element.props.columns) ? element.props.columns : []),
    [element.props.columns],
  )
  const rows = React.useMemo(
    () => (Array.isArray(element.props.rows) ? element.props.rows : []),
    [element.props.rows],
  )
  const pageSize = element.props.pageSize && element.props.pageSize > 0 ? element.props.pageSize : 8
  const [query, setQuery] = React.useState("")
  const [sortKey, setSortKey] = React.useState<string | null>(null)
  const [sortDir, setSortDir] = React.useState<"asc" | "desc">("asc")
  const [page, setPage] = React.useState(0)

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((row) =>
      columns.some((col) => String(row?.[col.key] ?? "").toLowerCase().includes(q)),
    )
  }, [rows, columns, query])

  const sorted = React.useMemo(() => {
    if (!sortKey) return filtered
    return [...filtered].sort((a, b) => {
      const av = a?.[sortKey]
      const bv = b?.[sortKey]
      const an = Number(av)
      const bn = Number(bv)
      const cmp =
        Number.isFinite(an) && Number.isFinite(bn) && av !== "" && bv !== ""
          ? an - bn
          : String(av ?? "").localeCompare(String(bv ?? ""), "zh-CN")
      return sortDir === "asc" ? cmp : -cmp
    })
  }, [filtered, sortKey, sortDir])

  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const pageRows = sorted.slice(safePage * pageSize, (safePage + 1) * pageSize)

  const toggleSort = (key: string) => {
    if (element.props.sortable === false) return
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"))
    } else {
      setSortKey(key)
      setSortDir("asc")
    }
  }

  const handleExportCsv = () => {
    const header = columns.map((c) => escapeCsvCell(c.label)).join(",")
    const body = sorted
      .map((row) => columns.map((c) => escapeCsvCell(row?.[c.key])).join(","))
      .join("\n")
    const blob = new Blob(["\uFEFF" + header + "\n" + body], {
      type: "text/csv;charset=utf-8;",
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `${element.props.title || "table"}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (columns.length === 0) return null

  return (
    <div className="space-y-2" data-testid="dynamic-ui-data-table">
      {(element.props.title || element.props.searchable || element.props.exportable) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[12.5px] font-semibold text-foreground">
            {element.props.title || ""}
            <span className="ml-1.5 font-mono text-[11px] font-normal text-faint">
              {sorted.length} 条
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            {element.props.searchable ? (
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                <Input
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setPage(0)
                  }}
                  placeholder="筛选..."
                  className="h-7 w-40 pl-7 text-[12px]"
                />
              </div>
            ) : null}
            {element.props.exportable ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-[11.5px]"
                onClick={handleExportCsv}
              >
                <Download className="h-3 w-3" />
                CSV
              </Button>
            ) : null}
          </div>
        </div>
      )}

      <div className="overflow-x-auto rounded-[8px] border border-border">
        <table className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="border-b border-border bg-panel/50 text-muted-foreground">
              {columns.map((col) => {
                const isSorted = sortKey === col.key
                return (
                  <th
                    key={col.key}
                    className={cn(
                      "px-2.5 py-1.5 font-medium whitespace-nowrap",
                      col.align === "right"
                        ? "text-right"
                        : col.align === "center"
                          ? "text-center"
                          : "text-left",
                    )}
                  >
                    {element.props.sortable !== false ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(col.key)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        <span>{col.label}</span>
                        {isSorted ? (
                          sortDir === "asc" ? (
                            <ArrowUp className="h-3 w-3" />
                          ) : (
                            <ArrowDown className="h-3 w-3" />
                          )
                        ) : (
                          <ArrowUpDown className="h-3 w-3 opacity-40" />
                        )}
                      </button>
                    ) : (
                      col.label
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {pageRows.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="px-3 py-4 text-center text-[12px] text-faint"
                >
                  暂无匹配数据
                </td>
              </tr>
            ) : (
              pageRows.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  className="border-b border-border-soft last:border-b-0 hover:bg-panel/30"
                >
                  {columns.map((col) => {
                    const raw = row?.[col.key]
                    const isNum = col.format === "number" || col.format === "currency" || col.format === "percent"
                    return (
                      <td
                        key={col.key}
                        className={cn(
                          "px-2.5 py-1.5 text-foreground",
                          col.align === "right"
                            ? "text-right"
                            : col.align === "center"
                              ? "text-center"
                              : "text-left",
                          isNum && "font-mono text-[11.5px]",
                        )}
                      >
                        {col.format === "badge" ? (
                          <Badge variant="outline" className="px-1.5 py-0 text-[10.5px] font-normal">
                            {String(raw ?? "-")}
                          </Badge>
                        ) : (
                          formatNumericValue(raw, col.format ?? "text")
                        )}
                      </td>
                    )
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {pageCount > 1 ? (
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span className="font-mono">
            {safePage + 1} / {pageCount}
          </span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={safePage === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              上一页
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              disabled={safePage >= pageCount - 1}
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
            >
              下一页
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

const CHART_PALETTE = [
  "#3d6b8e",
  "#4c8b6f",
  "#d28c3e",
  "#7b68a6",
  "#e85a4a",
  "#5a8c8a",
  "#8c7b53",
]

function ChartRenderer({
  element,
}: ComponentRenderProps<{
  type: "bar" | "line" | "pie" | "area"
  title?: string
  data: Array<{ label: string; value: number; color?: string }>
  valueFormat?: "number" | "currency" | "percent"
  height?: number
}>) {
  const data = Array.isArray(element.props.data)
    ? element.props.data.filter((d) => d && typeof d.label === "string" && Number.isFinite(Number(d.value)))
    : []
  const [hoveredIdx, setHoveredIdx] = React.useState<number | null>(null)
  const height = Math.max(140, Math.min(360, element.props.height ?? 190))

  if (data.length === 0) return null

  const maxVal = Math.max(...data.map((d) => Math.abs(Number(d.value))), 1)
  const totalVal = data.reduce((sum, d) => sum + Math.max(0, Number(d.value)), 0) || 1
  const hovered = hoveredIdx !== null ? data[hoveredIdx] : null

  return (
    <div
      className="rounded-[10px] border border-border bg-background/50 p-3"
      data-testid="dynamic-ui-chart"
      data-chart-type={element.props.type}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-semibold text-foreground">
          {element.props.title || "趋势图表"}
        </span>
        <span className="font-mono text-[11px] text-muted-foreground">
          {hovered
            ? `${hovered.label}: ${formatNumericValue(hovered.value, element.props.valueFormat)}`
            : `${data.length} 项`}
        </span>
      </div>

      {element.props.type === "pie" ? (
        <div className="flex flex-wrap items-center gap-4">
          <svg
            viewBox="0 0 120 120"
            className="h-32 w-32 shrink-0"
            role="img"
            aria-label={element.props.title || "Pie chart"}
          >
            {(() => {
              let acc = 0
              return data.map((d, i) => {
                const v = Math.max(0, Number(d.value))
                const frac = v / totalVal
                const startAngle = acc * 2 * Math.PI - Math.PI / 2
                acc += frac
                const endAngle = acc * 2 * Math.PI - Math.PI / 2
                const largeArc = frac > 0.5 ? 1 : 0
                const x1 = 60 + 50 * Math.cos(startAngle)
                const y1 = 60 + 50 * Math.sin(startAngle)
                const x2 = 60 + 50 * Math.cos(endAngle)
                const y2 = 60 + 50 * Math.sin(endAngle)
                const fill = d.color || CHART_PALETTE[i % CHART_PALETTE.length]
                return (
                  <path
                    key={`${d.label}-${i}`}
                    d={`M 60 60 L ${x1} ${y1} A 50 50 0 ${largeArc} 1 ${x2} ${y2} Z`}
                    fill={fill}
                    opacity={hoveredIdx === null || hoveredIdx === i ? 0.92 : 0.45}
                    onMouseEnter={() => setHoveredIdx(i)}
                    onMouseLeave={() => setHoveredIdx(null)}
                  />
                )
              })
            })()}
            <circle cx="60" cy="60" r="24" className="fill-paper" />
          </svg>
          <div className="flex flex-1 flex-col gap-1 text-[11.5px]">
            {data.map((d, i) => {
              const fill = d.color || CHART_PALETTE[i % CHART_PALETTE.length]
              const pct = ((Math.max(0, Number(d.value)) / totalVal) * 100).toFixed(1)
              return (
                <div
                  key={`${d.label}-${i}`}
                  className="flex items-center justify-between gap-2"
                  onMouseEnter={() => setHoveredIdx(i)}
                  onMouseLeave={() => setHoveredIdx(null)}
                >
                  <span className="inline-flex items-center gap-1.5 text-ink-2">
                    <span className="h-2.5 w-2.5 rounded-xs" style={{ backgroundColor: fill }} />
                    {d.label}
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {formatNumericValue(d.value, element.props.valueFormat)} ({pct}%)
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <svg
          viewBox={`0 0 420 ${height}`}
          className="w-full overflow-visible"
          style={{ height }}
          role="img"
          aria-label={element.props.title || `${element.props.type} chart`}
        >
          {/* Baseline */}
          <line
            x1="12"
            y1={height - 26}
            x2="408"
            y2={height - 26}
            className="stroke-border"
            strokeWidth="1"
          />
          {element.props.type === "bar" ? (
            data.map((d, i) => {
              const slotW = 396 / data.length
              const barW = Math.max(12, Math.min(44, slotW * 0.58))
              const barH = Math.max(2, (Math.max(0, Number(d.value)) / maxVal) * (height - 46))
              const x = 12 + i * slotW + (slotW - barW) / 2
              const y = height - 26 - barH
              const fill = d.color || CHART_PALETTE[i % CHART_PALETTE.length]
              return (
                <g
                  key={`${d.label}-${i}`}
                  onMouseEnter={() => setHoveredIdx(i)}
                  onMouseLeave={() => setHoveredIdx(null)}
                >
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={barH}
                    rx="4"
                    fill={fill}
                    opacity={hoveredIdx === null || hoveredIdx === i ? 0.9 : 0.45}
                  />
                  <text
                    x={x + barW / 2}
                    y={height - 10}
                    textAnchor="middle"
                    className="fill-muted-foreground text-[10px]"
                  >
                    {d.label.slice(0, 8)}
                  </text>
                </g>
              )
            })
          ) : (
            (() => {
              const step = data.length > 1 ? 380 / (data.length - 1) : 0
              const pts = data.map((d, i) => {
                const x = data.length > 1 ? 20 + i * step : 210
                const y = height - 26 - (Math.max(0, Number(d.value)) / maxVal) * (height - 46)
                return { x, y, d, i }
              })
              const linePath = pts.map((p, idx) => `${idx === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ")
              const areaPath =
                pts.length > 0
                  ? `${linePath} L ${pts[pts.length - 1].x} ${height - 26} L ${pts[0].x} ${height - 26} Z`
                  : ""
              return (
                <g>
                  {element.props.type === "area" && areaPath ? (
                    <path d={areaPath} fill={CHART_PALETTE[0]} opacity="0.16" />
                  ) : null}
                  <path
                    d={linePath}
                    fill="none"
                    stroke={CHART_PALETTE[0]}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  {pts.map((p) => (
                    <g
                      key={`${p.d.label}-${p.i}`}
                      onMouseEnter={() => setHoveredIdx(p.i)}
                      onMouseLeave={() => setHoveredIdx(null)}
                    >
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={hoveredIdx === p.i ? 4.5 : 3}
                        fill={CHART_PALETTE[0]}
                      />
                      <text
                        x={p.x}
                        y={height - 10}
                        textAnchor="middle"
                        className="fill-muted-foreground text-[10px]"
                      >
                        {p.d.label.slice(0, 8)}
                      </text>
                    </g>
                  ))}
                </g>
              )
            })()
          )}
        </svg>
      )}
    </div>
  )
}

function CalloutRenderer({
  element,
}: ComponentRenderProps<{
  title?: string
  content: string
  tone?: "info" | "success" | "warning" | "danger"
}>) {
  const tone = element.props.tone || "info"
  const styles = {
    info: "border-border bg-panel/60 text-foreground",
    success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-950 dark:text-emerald-200",
    warning: "border-amber-500/35 bg-amber-500/10 text-amber-950 dark:text-amber-200",
    danger: "border-destructive/35 bg-destructive/10 text-destructive",
  }[tone]
  const Icon = {
    info: Info,
    success: CheckCircle2,
    warning: AlertTriangle,
    danger: AlertCircle,
  }[tone]

  return (
    <div
      className={cn("flex items-start gap-2 rounded-[8px] border px-3 py-2 text-[12.5px]", styles)}
      data-testid="dynamic-ui-callout"
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0">
        {element.props.title ? (
          <div className="font-semibold leading-snug">{element.props.title}</div>
        ) : null}
        <div className="leading-relaxed opacity-90">{element.props.content}</div>
      </div>
    </div>
  )
}

// ── Text, Badge & Forms ────────────────────────────────────────────────────

function TextRenderer({
  element,
}: ComponentRenderProps<{
  content: string
  variant?: "default" | "muted" | "heading" | "label"
}>) {
  const { props } = element
  if (!props.content) return null
  const className = cn(
    props.variant === "muted" && "text-muted-foreground text-[12.5px]",
    props.variant === "heading" && "text-[14.5px] font-semibold text-foreground",
    props.variant === "label" && "text-[12.5px] font-medium text-foreground",
    !props.variant && "text-[13px] text-ink-2 leading-relaxed",
  )
  if (props.variant === "heading") return <h3 className={className}>{props.content}</h3>
  return <p className={className}>{props.content}</p>
}

function BadgeRenderer({
  element,
}: ComponentRenderProps<{
  label: string
  variant?: "default" | "secondary" | "destructive" | "outline"
}>) {
  if (!element.props.label) return null
  return <Badge variant={element.props.variant}>{element.props.label}</Badge>
}

function FormRenderer({
  element,
  children,
}: ComponentRenderProps<{ id: string }>) {
  const { execute } = useActions()
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    void execute({ action: "submit", params: { formId: element.props.id } })
  }
  return (
    <form id={element.props.id} onSubmit={handleSubmit} className="space-y-3">
      {children}
    </form>
  )
}

function FormFieldRenderer({
  element,
  children,
}: ComponentRenderProps<{
  label: string
  name: string
  required?: boolean
}>) {
  return (
    <div className="space-y-1.5">
      {element.props.label && (
        <label className="text-[12.5px] font-medium leading-none text-foreground">
          {element.props.label}
          {element.props.required && <span className="ml-1 text-destructive">*</span>}
        </label>
      )}
      {children}
    </div>
  )
}

function InputRenderer({
  element,
  bindings,
}: ComponentRenderProps<{
  placeholder?: string
  type?: "text" | "email" | "password" | "number" | "tel" | "url"
  value?: string
  valuePath?: string
  disabled?: boolean
}>) {
  const { props } = element
  const [boundPropVal, setBoundPropVal] = useBoundProp<string>(props.value, bindings?.value)
  const [legacyVal, setLegacyVal] = useStateBinding<string>(props.valuePath || "")
  const usePropBinding = Boolean(bindings?.value)
  const val = usePropBinding ? boundPropVal ?? "" : legacyVal ?? ""

  return (
    <Input
      type={props.type || "text"}
      placeholder={props.placeholder}
      disabled={props.disabled}
      value={val}
      onChange={(e) => {
        if (usePropBinding) setBoundPropVal(e.target.value)
        else setLegacyVal(e.target.value)
      }}
    />
  )
}

function TextareaRenderer({
  element,
  bindings,
}: ComponentRenderProps<{
  placeholder?: string
  value?: string
  valuePath?: string
  rows?: number
  disabled?: boolean
}>) {
  const { props } = element
  const [boundPropVal, setBoundPropVal] = useBoundProp<string>(props.value, bindings?.value)
  const [legacyVal, setLegacyVal] = useStateBinding<string>(props.valuePath || "")
  const usePropBinding = Boolean(bindings?.value)
  const val = usePropBinding ? boundPropVal ?? "" : legacyVal ?? ""

  return (
    <Textarea
      placeholder={props.placeholder}
      disabled={props.disabled}
      rows={props.rows}
      value={val}
      onChange={(e) => {
        if (usePropBinding) setBoundPropVal(e.target.value)
        else setLegacyVal(e.target.value)
      }}
    />
  )
}

function SelectRenderer({
  element,
  bindings,
}: ComponentRenderProps<{
  placeholder?: string
  value?: string
  valuePath?: string
  options: Array<{ value: string; label: string }>
  disabled?: boolean
}>) {
  const { props } = element
  const [boundPropVal, setBoundPropVal] = useBoundProp<string>(props.value, bindings?.value)
  const [legacyVal, setLegacyVal] = useStateBinding<string>(props.valuePath || "")
  const usePropBinding = Boolean(bindings?.value)
  const val = usePropBinding ? boundPropVal ?? "" : legacyVal ?? ""

  const validOptions = (props.options || []).filter(
    (option) => option && typeof option.value === "string" && option.value !== "" && option.label,
  )

  return (
    <Select
      value={val}
      onValueChange={(next) => {
        if (usePropBinding) setBoundPropVal(next)
        else setLegacyVal(next)
      }}
      disabled={props.disabled}
    >
      <SelectTrigger>
        <SelectValue placeholder={props.placeholder} />
      </SelectTrigger>
      <SelectContent>
        {validOptions.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function ButtonRenderer({
  element,
  emit,
  on,
}: ComponentRenderProps<{
  label: string
  variant?: "default" | "destructive" | "outline" | "secondary" | "ghost" | "link"
  size?: "default" | "sm" | "lg" | "icon"
  disabled?: boolean
  actionName?: string
  payload?: Record<string, unknown>
}>) {
  const { props } = element
  const { execute } = useActions()
  if (!props.label) return null

  const pressHandle = on("press")
  const handleClick = () => {
    if (pressHandle.bound) {
      emit("press")
      return
    }
    if (props.actionName) {
      void execute({
        action: "sendToChat",
        params: { action: props.actionName, payload: props.payload ?? {} },
      })
    }
  }

  return (
    <Button
      type={pressHandle.bound || props.actionName ? "button" : "submit"}
      variant={props.variant}
      size={props.size}
      disabled={props.disabled}
      onClick={handleClick}
    >
      {props.label}
    </Button>
  )
}

function ActionBarRenderer({
  element,
}: ComponentRenderProps<{
  align?: "start" | "end" | "between"
  actions: Array<{
    id: string
    label: string
    variant?: "default" | "destructive" | "outline" | "secondary" | "ghost"
    actionName?: string
    payload?: Record<string, unknown>
    patchState?: Record<string, unknown>
    confirmTitle?: string
    confirmDescription?: string
  }>
}>) {
  const actions = Array.isArray(element.props.actions) ? element.props.actions : []
  const { execute } = useActions()
  const [confirmingId, setConfirmingId] = React.useState<string | null>(null)
  const [busyId, setBusyId] = React.useState<string | null>(null)

  if (actions.length === 0) return null

  const runAction = async (item: (typeof actions)[number]) => {
    setBusyId(item.id)
    setConfirmingId(null)
    try {
      if (item.patchState && Object.keys(item.patchState).length > 0) {
        await execute({ action: "patchState", params: { updates: item.patchState } })
      }
      await execute({
        action: "sendToChat",
        params: {
          action: item.actionName || item.label,
          payload: item.payload ?? {},
        },
      })
    } finally {
      setBusyId(null)
    }
  }

  const confirming = actions.find((a) => a.id === confirmingId)
  const alignClass =
    element.props.align === "end"
      ? "justify-end"
      : element.props.align === "between"
        ? "justify-between"
        : "justify-start"

  return (
    <div className="space-y-2 border-t border-border-soft pt-2.5" data-testid="dynamic-ui-action-bar">
      <div className={cn("flex flex-wrap items-center gap-2", alignClass)}>
        {actions.map((item) => (
          <Button
            key={item.id}
            type="button"
            size="sm"
            variant={item.variant || "outline"}
            disabled={busyId !== null}
            className="h-7 rounded-[7px] px-2.5 text-[12px]"
            onClick={() => {
              if (item.confirmTitle) {
                setConfirmingId(item.id)
              } else {
                void runAction(item)
              }
            }}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {confirming ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-coral/35 bg-coral-soft/40 px-3 py-2 text-[12px]"
          data-testid="dynamic-ui-confirm-banner"
        >
          <div className="min-w-0">
            <div className="font-semibold text-foreground">{confirming.confirmTitle}</div>
            {confirming.confirmDescription ? (
              <div className="text-[11.5px] text-muted-foreground">
                {confirming.confirmDescription}
              </div>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11.5px]"
              onClick={() => setConfirmingId(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-6 bg-coral px-2.5 text-[11.5px] text-white hover:bg-coral/90"
              onClick={() => void runAction(confirming)}
            >
              确认执行
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

// ── Self-built App Zero-Iframe Entry Card (#2816) ──────────────────────────

function AppEntryCardRenderer({
  element,
}: ComponentRenderProps<{
  appSlug: string
  viewId: string
  title: string
  summary: string
  params?: Record<string, string | number | boolean>
  badge?: string
  metrics?: Array<{ label: string; value: string | number }>
  primaryActionLabel?: string
}>) {
  const { props } = element
  const { execute } = useActions()
  const metrics = Array.isArray(props.metrics) ? props.metrics.slice(0, 3) : []

  const handleOpen = () => {
    void execute({
      action: "openAppPanel",
      params: {
        appSlug: props.appSlug,
        viewId: props.viewId,
        title: props.title,
        params: props.params ?? {},
      },
    })
  }

  return (
    <div
      className="rounded-[12px] border border-border bg-paper p-3.5"
      data-testid="dynamic-ui-app-entry-card"
      data-app-slug={props.appSlug}
      data-view-id={props.viewId}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13.5px] font-semibold text-foreground">{props.title}</span>
            {props.badge ? (
              <Badge variant="outline" className="px-1.5 py-0 text-[10.5px] font-normal">
                {props.badge}
              </Badge>
            ) : null}
            <span className="rounded bg-panel px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {props.appSlug}/{props.viewId}
            </span>
          </div>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{props.summary}</p>
        </div>
        <Button
          type="button"
          size="sm"
          className="h-7 shrink-0 gap-1.5 rounded-[7px] bg-coral px-3 text-[12px] font-medium text-white hover:bg-coral/90"
          onClick={handleOpen}
          data-testid="app-entry-card-open-btn"
        >
          <PanelRightOpen className="h-3.5 w-3.5" />
          <span>{props.primaryActionLabel || "在右侧打开"}</span>
          <ExternalLink className="h-3 w-3 opacity-80" />
        </Button>
      </div>

      {metrics.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-4 border-t border-dashed border-border-soft pt-2">
          {metrics.map((m, idx) => (
            <div key={`${m.label}-${idx}`} className="flex items-baseline gap-1.5">
              <span className="text-[11.5px] text-muted-foreground">{m.label}</span>
              <span className="font-mono text-[12.5px] font-semibold text-foreground">
                {String(m.value)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function FallbackRenderer({ element }: ComponentRenderProps) {
  return (
    <div className="rounded-md border border-dashed border-muted-foreground/50 p-3 text-xs text-muted-foreground">
      Unknown component: {element.type}
    </div>
  )
}

/**
 * 组件注册表 - 将目录中的组件映射到实际的 React 组件（零 iframe 聊天流渲染）。
 */
export const componentRegistry: ComponentRegistry = {
  Card: CardRenderer,
  Stack: StackRenderer,
  KpiGrid: KpiGridRenderer,
  Tabs: TabsRenderer,
  TabPanel: TabPanelRenderer,
  Divider: DividerRenderer,
  Metric: MetricRenderer,
  MetricCard: MetricCardRenderer,
  KeyValueGrid: KeyValueGridRenderer,
  DataTable: DataTableRenderer,
  Chart: ChartRenderer,
  Callout: CalloutRenderer,
  Text: TextRenderer,
  Badge: BadgeRenderer,
  Form: FormRenderer,
  FormField: FormFieldRenderer,
  Input: InputRenderer,
  Textarea: TextareaRenderer,
  Select: SelectRenderer,
  Button: ButtonRenderer,
  ActionBar: ActionBarRenderer,
  AppEntryCard: AppEntryCardRenderer,
}

export const fallbackComponent = FallbackRenderer
