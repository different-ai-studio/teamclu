import { usePanelTarget } from './use-panel-target'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Play, Square, Workflow } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { getBackend } from '@/lib/backend'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import type { AppDataSqlInput, AppDataSqlResult } from '@/lib/backend/types'
import { formatShortcut } from '@/lib/platform-shortcuts'
import { cn } from '@/lib/utils'

const MAX_SQL_BYTES = 16 * 1024

type QueryState =
  | { status: 'idle' | 'cancelled' }
  | { status: 'running' | 'cancelling'; mode: AppDataSqlInput['mode']; cancelError?: string }
  | { status: 'failed'; error: string }
  | { status: 'complete'; result: AppDataSqlResult }

const buttonClass = 'h-7 gap-1.5 rounded-[7px] text-[12px]'

export function AppDataSqlWorkbench({ appId, visible }: { appId: string; visible: boolean }) {
  const target = usePanelTarget(appId)
  const { t } = useTranslation()
  const editorId = useId()
  const sizeErrorId = useId()
  const [sql, setSql] = useState('')
  const [state, setState] = useState<QueryState>({ status: 'idle' })
  const activeOperation = useRef<{ id: string; mode: AppDataSqlInput['mode']; cancelling: boolean } | null>(null)
  const tooLarge = new TextEncoder().encode(sql).byteLength > MAX_SQL_BYTES
  const pending = state.status === 'running' || state.status === 'cancelling'
  const canRun = !pending && !tooLarge && sql.trim().length > 0

  const sqlError = (error: unknown) => {
    const code = error instanceof CloudApiError ? error.code : null
    switch (code) {
      case 'query_timeout':
        return t('apps.data.sql.timeout', '查询超时。试着缩小查询范围。')
      case 'app_sql_busy':
        return t('apps.data.sql.busy', 'SQL 工作台正忙。请稍后再试。')
      case 'app_sql_unavailable':
      case 'app_data_unavailable':
        return t('apps.data.sql.unavailable', '此应用暂时无法使用 SQL 工作台。')
      case 'sql_rejected':
        return t('apps.data.sql.unsupported', '请检查 SQL。工作台只支持当前应用的单条只读 SELECT。')
      case 'query_result_too_large':
        return t('apps.data.sql.outputTooLarge', '结果超过大小上限。请缩小查询范围。')
      default:
        return t('apps.data.sql.failed', '查询失败。请检查表名、列名和 SQL 后重试。')
    }
  }

  const run = async (mode: AppDataSqlInput['mode']) => {
    if (!canRun || activeOperation.current) return
    const operation = { id: crypto.randomUUID(), mode, cancelling: false }
    activeOperation.current = operation
    setState({ status: 'running', mode })
    try {
      const result = await getBackend().apps.runAppDataSql(target, {
        operationId: operation.id,
        mode,
        sql,
      })
      setState({ status: 'complete', result })
    } catch (error) {
      setState(error instanceof CloudApiError && error.code === 'query_cancelled'
        ? { status: 'cancelled' }
        : { status: 'failed', error: sqlError(error) })
    } finally {
      activeOperation.current = null
    }
  }

  const cancel = async () => {
    const operation = activeOperation.current
    if (!operation || operation.cancelling) return
    operation.cancelling = true
    setState({ status: 'cancelling', mode: operation.mode })
    try {
      await getBackend().apps.cancelAppDataSql(target, operation.id)
    } catch {
      if (activeOperation.current !== operation) return
      operation.cancelling = false
      setState({
        status: 'running',
        mode: operation.mode,
        cancelError: t('apps.data.sql.cancelFailed', '暂时无法取消。请重试。'),
      })
    }
  }

  return (
    <section
      hidden={!visible}
      aria-label={t('apps.data.sql.workbench', 'SQL 工作台')}
      className={cn('min-h-0 flex-1 flex-col', visible ? 'flex' : 'hidden')}
    >
      <div className="h-[32%] min-h-24 shrink-0 border-b border-border-soft bg-paper">
        <label htmlFor={editorId} className="sr-only">{t('apps.data.sql.editor', 'SQL 查询')}</label>
        <textarea
          id={editorId}
          aria-describedby={tooLarge ? sizeErrorId : undefined}
          aria-invalid={tooLarge || undefined}
          value={sql}
          onChange={(event) => setSql(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault()
              if (!event.repeat) void run('query')
            }
          }}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          wrap="off"
          placeholder={t('apps.data.sql.placeholder', '输入一条 SELECT 语句')}
          className="size-full resize-none bg-transparent px-4 py-3 font-mono text-[13px] leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-foreground"
        />
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-soft px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="sm" variant="secondary" className={buttonClass} disabled={!canRun} onClick={() => void run('query')} aria-keyshortcuts="Control+Enter Meta+Enter">
            <Play className="size-3" aria-hidden="true" />
            {t('apps.data.sql.run', '运行')}
            <kbd aria-hidden="true" className="font-mono text-[10px] text-muted-foreground">
              {formatShortcut('mod+enter')}
            </kbd>
          </Button>
          <Button type="button" size="sm" variant="outline" className={buttonClass} disabled={!canRun} onClick={() => void run('estimate')}>
            <Workflow className="size-3" aria-hidden="true" />
            {t('apps.data.sql.estimate', '估算计划')}
          </Button>
          {pending && (
            <Button type="button" size="sm" variant="outline" className={buttonClass} disabled={state.status === 'cancelling'} onClick={() => void cancel()}>
              <Square className="size-3" aria-hidden="true" />
              {t('apps.data.sql.cancel', '取消查询')}
            </Button>
          )}
        </div>
        <span className="text-[11.5px] text-muted-foreground">{t('apps.data.readOnlyBadge', '只读')}</span>
      </div>
      {tooLarge && (
        <p id={sizeErrorId} className="px-3 py-2 text-[12px] text-destructive">
          {t('apps.data.sql.tooLarge', 'SQL 超过 16 KiB 上限。')}
        </p>
      )}
      <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-[11.5px] text-muted-foreground">
        {pending && (
          <>
            <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            <span>{state.status === 'cancelling'
              ? t('apps.data.sql.cancelling', '正在取消…')
              : state.mode === 'estimate'
                ? t('apps.data.sql.planning', '正在生成估算计划…')
                : t('apps.data.sql.running', '正在查询…')}</span>
            {state.cancelError && <span className="text-destructive">{state.cancelError}</span>}
          </>
        )}
        {state.status === 'cancelled' && <span>{t('apps.data.sql.cancelled', '查询已取消')}</span>}
        {state.status === 'failed' && <span className="text-destructive">{state.error}</span>}
        {state.status === 'complete' && (
          <>
            <span>{state.result.mode === 'query'
              ? t('apps.data.sql.rowCount', '返回 {{count}} 行', { count: state.result.rows.length })
              : t('apps.data.sql.estimateOnly', '估算计划，查询未执行')}</span>
            <span className="font-mono tabular-nums">{t('apps.data.sql.elapsedMs', '{{ms}} ms', { ms: state.result.elapsedMs })}</span>
            {state.result.mode === 'query' && state.result.truncated && (
              <span className="font-medium text-foreground">{t('apps.data.sql.truncated', '结果已截断')}</span>
            )}
          </>
        )}
      </div>
      {state.status === 'complete' && (
        <div
          role="region"
          tabIndex={0}
          aria-label={state.result.mode === 'query' ? t('apps.data.sql.results', '查询结果') : t('apps.data.sql.estimate', '估算计划')}
          className="min-h-0 flex-1 overflow-auto focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-foreground"
        >
          {state.result.mode === 'query'
            ? <AppSqlResults result={state.result} />
            : <AppSqlPlan plan={state.result.plan} />}
        </div>
      )}
    </section>
  )
}

function AppSqlResults({ result }: { result: Extract<AppDataSqlResult, { mode: 'query' }> }) {
  const { t } = useTranslation()
  return (
    <table className="w-full text-left font-mono text-[12px]">
      <caption className="sr-only">{t('apps.data.sql.results', '查询结果')}</caption>
      <thead className="sticky top-0 z-10 bg-panel text-foreground">
        <tr>
          {result.columns.map((name, index) => (
            <th key={index} scope="col" className="whitespace-nowrap px-3 py-1.5 font-semibold">{name}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {result.rows.map((row, rowIndex) => (
          <tr key={rowIndex} className="border-b border-border-soft text-ink-2">
            {row.map((value, colIndex) => (
              <td key={colIndex} className="max-w-[48ch] break-words px-3 py-1.5 align-top">
                {value === null ? <span className="text-muted-foreground">NULL</span> : value}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

type PlanNode = Record<string, unknown> & { 'Node Type': string }

function isPlanNode(value: unknown): value is PlanNode {
  return typeof value === 'object' && value !== null && 'Node Type' in value && typeof value['Node Type'] === 'string'
}

function AppSqlPlan({ plan }: { plan: unknown[] }) {
  const { t } = useTranslation()
  const roots = plan.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null || !('Plan' in entry) || !isPlanNode(entry.Plan)) return []
    return [entry.Plan]
  })
  if (roots.length === 0) return <p className="px-3 py-2 text-[12px] text-muted-foreground">{t('apps.data.sql.emptyPlan', '没有估算计划。')}</p>
  return (
    <ul aria-label={t('apps.data.sql.estimate', '估算计划')} className="px-3 pb-3">
      {roots.map((node, index) => <AppSqlPlanNode key={index} node={node} />)}
    </ul>
  )
}

function AppSqlPlanNode({ node }: { node: PlanNode }) {
  const { t } = useTranslation()
  const children = Array.isArray(node.Plans) ? node.Plans.filter(isPlanNode) : []
  const detail = [node['Relation Name'], node['Index Name']].filter((value) => typeof value === 'string')
  const estimatedRows = node['Plan Rows']
  const totalCost = node['Total Cost']
  const label = (
    <>
      <span className="font-medium text-foreground">{node['Node Type']}</span>
      {detail.length > 0 && <span className="ms-2 text-ink-2">{detail.join(' / ')}</span>}
      {typeof estimatedRows === 'number' && <span className="ms-3 text-muted-foreground">{t('apps.data.sql.estimatedRows', '估算 {{count}} 行', { count: estimatedRows })}</span>}
      {typeof totalCost === 'number' && <span className="ms-3 text-muted-foreground">{t('apps.data.sql.totalCost', '成本 {{cost}}', { cost: totalCost })}</span>}
    </>
  )
  return (
    <li className="border-b border-border-soft px-2 py-1.5 font-mono text-[12px] last:border-b-0">
      {children.length > 0 ? (
        <details open>
          <summary className="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-foreground">{label}</summary>
          <ul className="ms-2 mt-1 border-s border-border">
            {children.map((child, index) => <AppSqlPlanNode key={index} node={child} />)}
          </ul>
        </details>
      ) : label}
    </li>
  )
}
