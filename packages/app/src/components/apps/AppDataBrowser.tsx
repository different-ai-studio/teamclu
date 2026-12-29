import { usePanelActive } from './use-panel-target'
import { panelTarget } from '@/lib/apps/environment-request'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Database, Loader2, Pencil, Plus, RotateCcw, Terminal, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { getBackend } from '@/lib/backend'
import { formatAppDataCell, cellEditValue, parseCellInput } from '@/lib/apps/app-data-cell'
import { appDataRowKey } from '@/lib/apps/app-data-row-key'
import type { AppDataRowsPage, AppDataTable, AppRow } from '@/lib/backend/types'
import { AppDataSqlWorkbench } from './AppDataSqlWorkbench'
import { AppDataTableMetadata } from './AppDataTableMetadata'

interface AppDataBrowserProps {
  app: AppRow
  tables: AppDataTable[]
  /** From the control panel: `admin` may add, edit and delete, `prompt` may not. */
  canEdit: boolean
  initialTable?: string | null
}

type RowEdit = { rowKey: string; draft: Record<string, string> }
type DataView = 'data' | 'structure' | 'indexes' | 'sql'

/**
 * Full-width browser for one app's live Postgres tables.
 *
 * Rendered in a main-column native tab, not in a modal — the control panel is
 * too narrow for a row of database columns.
 */
export function AppDataBrowser({ app, tables, canEdit, initialTable }: AppDataBrowserProps) {
  const { t } = useTranslation()
  const active = usePanelActive()
  const [selected, setSelected] = React.useState<string | null>(
    () => tables.find((table) => table.name === initialTable)?.name ?? tables[0]?.name ?? null,
  )
  const [view, setView] = React.useState<DataView>(tables.length ? 'data' : 'sql')
  const [page, setPage] = React.useState<AppDataRowsPage | null>(null)
  const [rows, setRows] = React.useState<Array<Record<string, unknown>>>([])
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [edit, setEdit] = React.useState<RowEdit | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [pendingDelete, setPendingDelete] = React.useState<string | null>(null)
  const [deleting, setDeleting] = React.useState(false)
  /** The new-row form's text per column; null while the form is closed. */
  const [insertDraft, setInsertDraft] = React.useState<Record<string, string> | null>(null)
  const [inserting, setInserting] = React.useState(false)

  React.useEffect(() => {
    setSelected(tables.find((table) => table.name === initialTable)?.name ?? tables[0]?.name ?? null)
  }, [initialTable, tables])

  const table = React.useMemo(
    () => tables.find((tb) => tb.name === selected) ?? null,
    [tables, selected],
  )

  const loadFirstPage = React.useCallback(async () => {
    if (!selected) return
    setLoading(true)
    setError(null)
    setEdit(null)
    setInsertDraft(null)
    try {
      const first = await getBackend().apps.readAppDataRows(panelTarget(app), selected)
      setPage(first)
      setRows(first.rows)
    } catch (e) {
      setPage(null)
      setRows([])
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [app, selected])

  React.useEffect(() => {
    void loadFirstPage()
  }, [loadFirstPage])

  const handleLoadMore = async () => {
    if (!selected || !page?.nextCursor) return
    setLoadingMore(true)
    try {
      const next = await getBackend().apps.readAppDataRows(panelTarget(app), selected, {
        after: page.nextCursor,
      })
      setPage(next)
      setRows((prev) => [...prev, ...next.rows])
    } catch (e) {
      if (active.current) toast.error(t('apps.data.loadFailed', '读取数据失败'), {
        description: e instanceof Error ? e.message : String(e),
      })
    } finally {
      setLoadingMore(false)
    }
  }

  const startEdit = (rowKey: string, row: Record<string, unknown>) => {
    if (!page) return
    const draft: Record<string, string> = {}
    for (const column of page.columns) {
      if (page.primaryKey.includes(column.name)) continue
      draft[column.name] = cellEditValue(row[column.name])
    }
    setEdit({ rowKey, draft })
  }

  const handleSave = async () => {
    if (!edit || !selected || !page) return
    const original = rows.find((r) => appDataRowKey(page.primaryKey, r) === edit.rowKey)
    if (!original) return
    const patch: Record<string, unknown> = {}
    for (const [column, text] of Object.entries(edit.draft)) {
      if (text === cellEditValue(original[column])) continue
      patch[column] = parseCellInput(text)
    }
    if (Object.keys(patch).length === 0) {
      setEdit(null)
      return
    }
    setSaving(true)
    try {
      const stored = await getBackend().apps.updateAppDataRow(panelTarget(app), selected, edit.rowKey, patch)
      setRows((prev) =>
        prev.map((r) => (appDataRowKey(page.primaryKey, r) === edit.rowKey ? stored : r)),
      )
      setEdit(null)
      if (active.current) toast.success(t('apps.data.rowSaved', '已保存'))
    } catch (e) {
      if (active.current) toast.error(t('apps.data.saveFailed', '保存失败'), {
        description: e instanceof Error ? e.message : String(e),
      })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!pendingDelete || !selected || !page) return
    setDeleting(true)
    try {
      await getBackend().apps.deleteAppDataRow(panelTarget(app), selected, pendingDelete)
      setRows((prev) => prev.filter((r) => appDataRowKey(page.primaryKey, r) !== pendingDelete))
      setPendingDelete(null)
      if (active.current) toast.success(t('apps.data.rowDeleted', '已删除'))
    } catch (e) {
      if (active.current) toast.error(t('apps.data.deleteFailed', '删除失败'), {
        description: e instanceof Error ? e.message : String(e),
      })
    } finally {
      setDeleting(false)
    }
  }

  const openInsert = () => {
    if (!table) return
    const draft: Record<string, string> = {}
    for (const column of table.columns) draft[column.name] = ''
    setEdit(null)
    setInsertDraft(draft)
  }

  /**
   * An empty field is left out, so the column takes its default — a serial key
   * or `now()` fills itself in. That differs from editing, where an empty field
   * means NULL: there the column already has a value and emptying it is a
   * choice, while here nothing has been chosen yet.
   */
  const handleInsert = async () => {
    if (!insertDraft || !selected) return
    const values: Record<string, unknown> = {}
    for (const [column, text] of Object.entries(insertDraft)) {
      if (text === '') continue
      values[column] = parseCellInput(text)
    }
    setInserting(true)
    try {
      const stored = await getBackend().apps.insertAppDataRow(panelTarget(app), selected, values)
      setRows((prev) => [stored, ...prev])
      setInsertDraft(null)
      if (active.current) toast.success(t('apps.data.rowInserted', '已新增'))
    } catch (e) {
      if (active.current) toast.error(t('apps.data.insertFailed', '新增失败'), {
        description: e instanceof Error ? e.message : String(e),
      })
    } finally {
      setInserting(false)
    }
  }

  const rowActionsDisabled = !canEdit || !table?.editable
  const activeView = table ? view : 'sql'
  const tableViews = [
    { value: 'data', label: t('apps.data.rowsView', '数据') },
    { value: 'structure', label: t('apps.data.structureView', '结构') },
    { value: 'indexes', label: t('apps.data.indexesView', '索引') },
  ] as const

  return (
    <>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <header className="shrink-0 border-b border-border-soft px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-[13px] font-semibold text-foreground">
                <Database className="size-4 shrink-0" aria-hidden="true" />
                {t('apps.data.title', '线上数据')}
              </h2>
              <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
                {activeView === 'sql'
                  ? t('apps.data.sql.appTarget', '{{name}} 的线上数据库', { name: app.name })
                  : t('apps.data.subtitle', '{{name}} 的线上数据库。修改会立即生效。', { name: app.name })}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant={activeView === 'sql' ? 'secondary' : 'outline'}
              aria-pressed={activeView === 'sql'}
              className="h-7 shrink-0 gap-1.5 rounded-[7px] text-[12px]"
              onClick={() => setView('sql')}
            >
              <Terminal className="size-3.5" aria-hidden="true" />
              SQL
            </Button>
          </div>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-[clamp(7rem,25%,12rem)_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
          <nav aria-label={t('apps.data.tables', '数据表')} className="col-start-1 row-[1/3] overflow-auto border-r border-border-soft py-2">
            {!tables.length && (
              <p className="px-3 py-1.5 text-[12px] text-muted-foreground">
                {t('apps.data.noTablesShort', '暂无数据表')}
              </p>
            )}
            {tables.map((tb) => (
              <button
                key={tb.name}
                type="button"
                title={tb.name}
                aria-current={tb.name === selected && activeView !== 'sql' ? true : undefined}
                onClick={() => {
                  setSelected(tb.name)
                  if (view === 'sql') setView('data')
                }}
                className={cn(
                  'block w-full truncate px-3 py-1.5 text-left font-mono text-[12px]',
                  tb.name === selected && activeView !== 'sql'
                    ? 'bg-paper font-semibold text-foreground'
                    : 'text-muted-foreground hover:bg-paper/60',
                )}
                data-testid={`app-data-table-${tb.name}`}
              >
                {tb.name}
                {!tb.editable && (
                  <span className="ml-1.5 text-[10px] text-faint">
                    {t('apps.data.readOnlyBadge', '只读')}
                  </span>
                )}
              </button>
            ))}
          </nav>

          {table && activeView !== 'sql' && (
            <div role="group" aria-label={table.name} className="col-start-2 row-start-1 flex flex-wrap items-center gap-1 border-b border-border-soft px-3 py-1.5">
              {tableViews.map(({ value, label }) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={activeView === value ? 'secondary' : 'ghost'}
                  aria-pressed={activeView === value}
                  className="h-7 rounded-[7px] text-[12px]"
                  onClick={() => setView(value)}
                >
                  {label}
                </Button>
              ))}
            </div>
          )}
          <div
            hidden={activeView === 'data'}
            className={cn('col-start-2 row-start-2 min-h-0 min-w-0 flex-col', activeView === 'data' ? 'hidden' : 'flex')}
          >
            <AppDataSqlWorkbench key={app.id} appId={app.id} visible={activeView === 'sql'} />
            {table && (activeView === 'structure' || activeView === 'indexes') && (
              <AppDataTableMetadata key={JSON.stringify([app.id, table.name])} appId={app.id} table={table.name} view={activeView} />
            )}
          </div>

          <div
            hidden={activeView !== 'data'}
            className={cn('col-start-2 row-start-2 min-h-0 min-w-0 flex-col', activeView === 'data' ? 'flex' : 'hidden')}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-soft px-3 py-2">
              <p className="truncate text-[11.5px] text-muted-foreground">
                {table && !table.editable
                  ? t(
                      'apps.data.noPrimaryKey',
                      '这张表没有主键，无法定位单行，因此只能查看。',
                    )
                  : t('apps.data.rowsShown', '已加载 {{count}} 行', { count: rows.length })}
              </p>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 rounded-[7px] text-[12px]"
                  disabled={!canEdit || !table || loading || insertDraft !== null}
                  title={
                    !canEdit
                      ? t('apps.data.editNeedsAdmin', '需要 admin 权限才能修改')
                      : t('apps.data.insertRow', '新增一行')
                  }
                  onClick={openInsert}
                  data-testid="app-data-insert"
                >
                  <Plus className="h-3 w-3" />
                  {t('apps.data.insertRow', '新增一行')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 rounded-[7px] text-[12px]"
                  disabled={loading}
                  onClick={() => void loadFirstPage()}
                >
                  <RotateCcw className="h-3 w-3" />
                  {t('common.refresh', '刷新')}
                </Button>
              </div>
            </div>

            {insertDraft && table && (
              <div
                className="shrink-0 border-b border-border-soft bg-paper/50 px-3 py-2.5"
                data-testid="app-data-insert-form"
              >
                <p className="mb-2 text-[11.5px] text-muted-foreground">
                  {t(
                    'apps.data.insertHint',
                    '留空的列使用默认值（例如自增主键、当前时间）。保存后立即写入线上数据库。',
                  )}
                </p>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
                  {table.columns.map((column) => (
                    <label key={column.name} className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate font-mono text-[11px] text-faint">
                        {column.name}
                        <span className="ml-1 text-[10px]">{column.dataType}</span>
                      </span>
                      <Input
                        value={insertDraft[column.name] ?? ''}
                        placeholder={t('apps.data.insertDefault', '默认值')}
                        onChange={(e) =>
                          setInsertDraft((prev) =>
                            prev ? { ...prev, [column.name]: e.target.value } : prev,
                          )
                        }
                        className="h-7 rounded-[6px] font-mono text-[11.5px]"
                        data-testid={`app-data-insert-${column.name}`}
                      />
                    </label>
                  ))}
                </div>
                <div className="mt-2 flex justify-end gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 rounded-[7px] px-2.5 text-[12px]"
                    disabled={inserting}
                    onClick={() => setInsertDraft(null)}
                  >
                    {t('common.cancel', 'Cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 rounded-[7px] px-2.5 text-[12px]"
                    disabled={inserting}
                    onClick={() => void handleInsert()}
                    data-testid="app-data-insert-save"
                  >
                    {inserting ? <Loader2 className="h-3 w-3 animate-spin" /> : t('common.save', 'Save')}
                  </Button>
                </div>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-auto">
              {loading ? (
                <div className="flex items-center gap-2 p-4 text-[12.5px] text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t('common.loading', 'Loading…')}
                </div>
              ) : error ? (
                <p className="p-4 text-[12.5px] text-destructive" data-testid="app-data-error">
                  {error}
                </p>
              ) : !page || rows.length === 0 ? (
                <p className="p-4 text-[12.5px] text-muted-foreground" data-testid="app-data-empty-rows">
                  {t('apps.data.noRows', '这张表还没有数据。')}
                </p>
              ) : (
                <table className="w-full border-collapse text-[12px]">
                  <thead className="sticky top-0 bg-background">
                    <tr className="border-b border-border-soft">
                      {page.columns.map((column) => (
                        <th
                          key={column.name}
                          className="whitespace-nowrap px-2.5 py-1.5 text-left font-mono text-[11px] font-semibold text-faint"
                        >
                          {column.name}
                        </th>
                      ))}
                      <th className="w-20 px-2.5 py-1.5" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const rowKey = appDataRowKey(page.primaryKey, row)
                      const editing = edit?.rowKey === rowKey
                      return (
                        <tr key={rowKey} className="border-b border-border-soft/60 align-top">
                          {page.columns.map((column) => {
                            const isKey = page.primaryKey.includes(column.name)
                            if (editing && !isKey) {
                              return (
                                <td key={column.name} className="px-2 py-1">
                                  <Input
                                    value={edit.draft[column.name] ?? ''}
                                    onChange={(e) =>
                                      setEdit((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              draft: {
                                                ...prev.draft,
                                                [column.name]: e.target.value,
                                              },
                                            }
                                          : prev,
                                      )
                                    }
                                    className="h-7 rounded-[6px] font-mono text-[11.5px]"
                                  />
                                </td>
                              )
                            }
                            const cell = formatAppDataCell(row[column.name], column.dataType)
                            return (
                              <td
                                key={column.name}
                                title={cell.detail ?? (cell.truncated ? cell.full : undefined)}
                                className={cn(
                                  'max-w-[280px] truncate px-2.5 py-1.5 font-mono text-[11.5px]',
                                  cell.kind === 'null' ? 'text-faint italic' : 'text-ink-2',
                                )}
                              >
                                {cell.display}
                              </td>
                            )
                          })}
                          <td className="px-2 py-1 text-right">
                            {editing ? (
                              <div className="flex justify-end gap-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-6 rounded-[6px] px-2 text-[11px]"
                                  disabled={saving}
                                  onClick={() => void handleSave()}
                                >
                                  {saving ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    t('common.save', 'Save')
                                  )}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-6 rounded-[6px] px-2 text-[11px]"
                                  disabled={saving}
                                  onClick={() => setEdit(null)}
                                >
                                  {t('common.cancel', 'Cancel')}
                                </Button>
                              </div>
                            ) : (
                              <div className="flex justify-end gap-0.5">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-6 w-6 rounded-[6px] p-0"
                                  disabled={rowActionsDisabled}
                                  title={
                                    rowActionsDisabled
                                      ? !canEdit
                                        ? t('apps.data.editNeedsAdmin', '需要 admin 权限才能修改')
                                        : t(
                                            'apps.data.noPrimaryKey',
                                            '这张表没有主键，无法定位单行，因此只能查看。',
                                          )
                                      : t('apps.data.editRow', '编辑这一行')
                                  }
                                  data-testid={`app-data-edit-${rowKey}`}
                                  onClick={() => startEdit(rowKey, row)}
                                >
                                  <Pencil className="h-3 w-3" />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-6 w-6 rounded-[6px] p-0 text-destructive"
                                  disabled={rowActionsDisabled}
                                  data-testid={`app-data-delete-${rowKey}`}
                                  onClick={() => setPendingDelete(rowKey)}
                                >
                                  <Trash2 className="h-3 w-3" />
                                </Button>
                              </div>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {page?.nextCursor && (
              <div className="shrink-0 border-t border-border-soft px-3 py-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 w-full rounded-[7px] text-[12px]"
                  disabled={loadingMore}
                  onClick={() => void handleLoadMore()}
                  data-testid="app-data-load-more"
                >
                  {loadingMore ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    t('apps.data.loadMore', '加载更多')
                  )}
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>

      <AlertDialog open={pendingDelete !== null} onOpenChange={(o) => !o && setPendingDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('apps.data.deleteTitle', '删除这一行？')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                'apps.data.deleteHint',
                '这会直接从线上数据库删除，无法撤销。',
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>{t('common.cancel', 'Cancel')}</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(e) => {
                e.preventDefault()
                void handleDelete()
              }}
            >
              {deleting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('common.delete', 'Delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
