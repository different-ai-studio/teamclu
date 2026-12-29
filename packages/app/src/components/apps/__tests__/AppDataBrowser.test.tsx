import { beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { AppDataBrowser } from '../AppDataBrowser'
import { AppDataTabContent } from '../AppDataTabContent'
import { CloudApiError } from '@/lib/backend/cloud-api/http'
import type { AppDataRowsPage, AppDataTable, AppRow } from '@/lib/backend/types'

const backend = vi.hoisted(() => ({
  readAppDataRows: vi.fn(),
  updateAppDataRow: vi.fn(),
  insertAppDataRow: vi.fn(),
  deleteAppDataRow: vi.fn(),
  getAppDataTableDetails: vi.fn(),
  runAppDataSql: vi.fn(),
  cancelAppDataSql: vi.fn(),
  listAppAccess: vi.fn(),
  listAppDataTables: vi.fn(),
}))

vi.mock('@/lib/backend', () => ({
  getBackend: () => ({ apps: backend }),
}))

vi.mock('@/stores/apps-store', () => ({
  useAppsStore: (select: (store: { items: AppRow[] }) => unknown) =>
    select({ items: [APP, { ...APP, id: 'app-2', name: 'Other app' }] }),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, opts?: Record<string, unknown>) => {
      let text = fallback ?? key
      if (opts) {
        for (const [k, v] of Object.entries(opts)) text = text.replace(`{{${k}}}`, String(v))
      }
      return text
    },
  }),
}))

const APP = {
  environmentMode: 'legacy',
  id: 'app-1',
  teamId: 'team-1',
  name: 'Demo',
  slug: 'demo',
  type: 'fullstack_tanstack_postgres',
  visibility: 'team',
  workspaceId: null,
  gitRemoteUrl: null,
  gitAuthKind: null,
  gitCommitSha: null,
  runtime: 'node',
  authMode: 'none',
  authModePendingRedeploy: false,
  oauthClientId: null,
  provisionStatus: 'ready',
  fcStatus: 'live',
  fcEndpoint: 'https://x.fcapp.run',
  fcFunctionName: 'tc-app-1',
  fcRegion: 'cn-hangzhou',
  publicUrl: null,
  createdAt: '2026-08-27T00:00:00Z',
  updatedAt: '2026-08-27T00:00:00Z',
} as AppRow

const ITEMS: AppDataTable = {
  name: 'items',
  columns: [
    { name: 'id', dataType: 'integer', nullable: false },
    { name: 'title', dataType: 'text', nullable: false },
    { name: 'updated_at', dataType: 'timestamp with time zone', nullable: false },
  ],
  primaryKey: ['id'],
  editable: true,
}

const AUDIT: AppDataTable = {
  name: 'audit_log',
  columns: [{ name: 'what', dataType: 'text', nullable: true }],
  primaryKey: [],
  editable: false,
}

function page(over: Partial<AppDataRowsPage> = {}): AppDataRowsPage {
  return {
    table: 'items',
    columns: ITEMS.columns,
    primaryKey: ['id'],
    editable: true,
    rows: [
      { id: 1, title: 'first', updated_at: '2026-08-27T01:00:00.000Z' },
      { id: 2, title: 'second', updated_at: '2026-08-27T02:00:00.000Z' },
    ],
    nextCursor: null,
    ...over,
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  backend.readAppDataRows.mockResolvedValue(page())
})

it('opens an empty app schema and runs one draft from the editor keyboard shortcut', async () => {
  backend.runAppDataSql.mockResolvedValue({
    mode: 'query',
    columns: ['value', 'value'],
    rows: [['one', 'two']],
    elapsedMs: 42,
    truncated: true,
  })
  render(<AppDataBrowser app={APP} tables={[]} canEdit={false} />)

  const editor = screen.getByRole('textbox', { name: 'SQL 查询' })
  fireEvent.change(editor, { target: { value: 'select 1 as value, 2 as value' } })
  fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })

  expect(backend.runAppDataSql).toHaveBeenCalledWith(APP.id, {
    operationId: expect.stringMatching(/^[\da-f-]{36}$/),
    sql: 'select 1 as value, 2 as value',
    mode: 'query',
  })
  const grid = await screen.findByRole('table', { name: '查询结果' })
  expect(within(grid).getAllByRole('columnheader', { name: 'value' })).toHaveLength(2)
  expect(within(grid).getByRole('cell', { name: 'one' })).toBeTruthy()
  expect(within(grid).getByRole('cell', { name: 'two' })).toBeTruthy()
  expect(screen.getByText('结果已截断')).toBeTruthy()
  expect(backend.readAppDataRows).not.toHaveBeenCalled()
})

it('loads structure and indexes for the selected table without executing SQL', async () => {
  backend.getAppDataTableDetails.mockResolvedValue({
    table: ITEMS,
    indexes: [{ name: 'items_pkey', definition: 'CREATE UNIQUE INDEX items_pkey' }],
  })
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit={false} />)
  await userEvent.click(screen.getByRole('button', { name: '结构' }))
  const structure = await screen.findByRole('table', { name: '表结构' })
  expect(within(structure).getByRole('cell', { name: 'integer' })).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: '索引' }))
  expect(await screen.findByText('CREATE UNIQUE INDEX items_pkey')).toBeTruthy()
  expect(backend.getAppDataTableDetails).toHaveBeenCalledExactlyOnceWith(APP.id, ITEMS.name)
  expect(backend.runAppDataSql).not.toHaveBeenCalled()
})

it('keeps the app SQL draft when selecting a different table, and shows the estimated plan', async () => {
  backend.runAppDataSql.mockResolvedValue({
    mode: 'estimate',
    plan: [{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'items', 'Plan Rows': 2 } }],
    elapsedMs: 13,
  })
  render(<AppDataBrowser app={APP} tables={[ITEMS, AUDIT]} canEdit={false} />)
  await userEvent.click(screen.getByRole('button', { name: 'SQL', exact: true }))
  fireEvent.change(screen.getByRole('textbox', { name: 'SQL 查询' }), {
    target: { value: 'select * from items' },
  })
  await userEvent.click(screen.getByTestId('app-data-table-audit_log'))
  await userEvent.click(screen.getByRole('button', { name: 'SQL', exact: true }))
  expect((screen.getByRole('textbox', { name: 'SQL 查询' }) as HTMLTextAreaElement).value)
    .toBe('select * from items')

  await userEvent.click(screen.getByRole('button', { name: '估算计划' }))
  expect(backend.runAppDataSql).toHaveBeenCalledWith(APP.id, expect.objectContaining({
    sql: 'select * from items',
    mode: 'estimate',
  }))
  expect(await screen.findByText('Seq Scan')).toBeTruthy()
})

it('waits for the running request to confirm cancellation', async () => {
  let terminateRequest!: (error: Error) => void
  backend.runAppDataSql.mockReturnValue(new Promise((_, reject) => { terminateRequest = reject }))
  backend.cancelAppDataSql.mockResolvedValue({ accepted: true })
  render(<AppDataBrowser app={APP} tables={[]} canEdit={false} />)
  fireEvent.change(screen.getByRole('textbox', { name: 'SQL 查询' }), {
    target: { value: 'select 1' },
  })
  await userEvent.click(screen.getByRole('button', { name: '运行' }))
  await userEvent.click(screen.getByRole('button', { name: '取消查询' }))

  const operationId = backend.runAppDataSql.mock.calls[0][1].operationId
  expect(backend.cancelAppDataSql).toHaveBeenCalledExactlyOnceWith(APP.id, operationId)
  expect(await screen.findByText('正在取消…')).toBeTruthy()
  expect(screen.queryByText('查询已取消')).toBeNull()
  terminateRequest(new CloudApiError(409, 'query_cancelled', 'Cancelled', null))
  expect(await screen.findByText('查询已取消')).toBeTruthy()
})

it('does not carry SQL, results or table metadata to a different app', async () => {
  let releaseQuery!: (result: unknown) => void
  backend.runAppDataSql.mockReturnValue(new Promise((resolve) => { releaseQuery = resolve }))
  backend.listAppAccess.mockResolvedValue(null)
  backend.listAppDataTables.mockImplementation((appId: string) => Promise.resolve({
    status: 'ok',
    tables: appId === APP.id ? [ITEMS] : [],
  }))
  const { rerender } = render(<AppDataTabContent target="app-data:app-1/items" />)
  await userEvent.click(await screen.findByRole('button', { name: 'SQL', exact: true }))
  fireEvent.change(screen.getByRole('textbox', { name: 'SQL 查询' }), {
    target: { value: 'select title from items' },
  })
  await userEvent.click(screen.getByRole('button', { name: '运行' }))

  rerender(<AppDataTabContent target="app-data:app-2/" />)
  const editor = await screen.findByRole('textbox', { name: 'SQL 查询' }) as HTMLTextAreaElement
  expect(editor.value).toBe('')
  expect(screen.queryByTestId('app-data-table-items')).toBeNull()
  await act(async () => releaseQuery({
    mode: 'query',
    columns: ['title'],
    rows: [['other app’s data']],
    elapsedMs: 42,
    truncated: false,
  }))
  expect(screen.queryByText('other app’s data')).toBeNull()
})

it('loads rows for the initial table', async () => {
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  await waitFor(() => expect(backend.readAppDataRows).toHaveBeenCalledWith('app-1', 'items'))
  expect(await screen.findByText('first')).toBeTruthy()
})

it('renders a timestamp locally and keeps the stored value in the title', async () => {
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  const cell = await screen.findByTitle('2026-08-27T01:00:00.000Z')
  expect(cell.textContent).not.toBe('2026-08-27T01:00:00.000Z')
})

it('sends only the columns that actually changed, and shows what came back', async () => {
  backend.updateAppDataRow.mockResolvedValue({
    id: 1,
    title: 'renamed',
    updated_at: '2030-01-01T00:00:00.000Z',
  })
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  await screen.findByText('first')

  const rowKey = Buffer.from('[1]').toString('base64url')
  await userEvent.click(await screen.findByTestId(`app-data-edit-${rowKey}`))
  const titleInput = screen.getAllByRole('textbox')[0]
  await userEvent.clear(titleInput)
  await userEvent.type(titleInput, 'renamed')
  await userEvent.click(screen.getByText('Save'))

  await waitFor(() =>
    expect(backend.updateAppDataRow).toHaveBeenCalledWith('app-1', 'items', rowKey, {
      title: 'renamed',
    }),
  )
  expect(await screen.findByTitle('2030-01-01T00:00:00.000Z')).toBeTruthy()
})

it('disables row actions on a table with no primary key, and says why', async () => {
  backend.readAppDataRows.mockResolvedValue(
    page({ table: 'audit_log', columns: AUDIT.columns, primaryKey: [], editable: false, rows: [{ what: 'x' }] }),
  )
  render(<AppDataBrowser app={APP} tables={[AUDIT]} canEdit initialTable="audit_log" />)
  const rowKey = Buffer.from('[]').toString('base64url')
  const editButton = await screen.findByTestId(`app-data-edit-${rowKey}`)
  expect((editButton as HTMLButtonElement).disabled).toBe(true)
  expect(editButton.getAttribute('title')).toMatch(/没有主键/)
})

it('disables row actions for a prompt-tier member, with a different reason', async () => {
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit={false} initialTable="items" />)
  await screen.findByText('first')
  const rowKey = Buffer.from('[1]').toString('base64url')
  const editButton = await screen.findByTestId(`app-data-edit-${rowKey}`)
  expect((editButton as HTMLButtonElement).disabled).toBe(true)
  expect(editButton.getAttribute('title')).toMatch(/admin/)
})

it('appends the next page instead of replacing it', async () => {
  backend.readAppDataRows
    .mockResolvedValueOnce(page({ nextCursor: 'CURSOR' }))
    .mockResolvedValueOnce(page({ rows: [{ id: 3, title: 'third', updated_at: '2026-08-27T03:00:00.000Z' }], nextCursor: null }))
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  await userEvent.click(await screen.findByTestId('app-data-load-more'))

  await waitFor(() =>
    expect(backend.readAppDataRows).toHaveBeenLastCalledWith('app-1', 'items', { after: 'CURSOR' }),
  )
  expect(await screen.findByText('third')).toBeTruthy()
  expect(screen.getByText('first')).toBeTruthy()
})

it('confirms before deleting a row', async () => {
  backend.deleteAppDataRow.mockResolvedValue(undefined)
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  await screen.findByText('first')

  const rowKey = Buffer.from('[1]').toString('base64url')
  await userEvent.click(await screen.findByTestId(`app-data-delete-${rowKey}`))
  expect(backend.deleteAppDataRow).not.toHaveBeenCalled()

  const dialog = await screen.findByRole('alertdialog')
  await userEvent.click(within(dialog).getByText('Delete'))
  await waitFor(() => expect(backend.deleteAppDataRow).toHaveBeenCalledWith('app-1', 'items', rowKey))
  await waitFor(() => expect(screen.queryByText('first')).toBeNull())
})

it('adds a row: empty fields are left out so the column takes its default', async () => {
  backend.insertAppDataRow.mockResolvedValue({
    id: 3,
    title: 'fresh',
    updated_at: '2031-01-01T00:00:00.000Z',
  })
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  await screen.findByText('first')

  await userEvent.click(screen.getByTestId('app-data-insert'))
  await userEvent.type(await screen.findByTestId('app-data-insert-title'), 'fresh')
  await userEvent.click(screen.getByTestId('app-data-insert-save'))

  await waitFor(() =>
    expect(backend.insertAppDataRow).toHaveBeenCalledWith('app-1', 'items', { title: 'fresh' }),
  )
  // The stored row (with its generated key) is what appears, not the draft.
  expect(await screen.findByTitle('2031-01-01T00:00:00.000Z')).toBeTruthy()
  expect(screen.queryByTestId('app-data-insert-form')).toBeNull()
})

it('keeps the form open with what was typed when the insert fails', async () => {
  backend.insertAppDataRow.mockRejectedValue(new Error('a row with this unique value already exists'))
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit initialTable="items" />)
  await screen.findByText('first')

  await userEvent.click(screen.getByTestId('app-data-insert'))
  await userEvent.type(await screen.findByTestId('app-data-insert-id'), '1')
  await userEvent.click(screen.getByTestId('app-data-insert-save'))

  await waitFor(() => expect(backend.insertAppDataRow).toHaveBeenCalled())
  expect((screen.getByTestId('app-data-insert-id') as HTMLInputElement).value).toBe('1')
})

it('lets an admin add a row even to a table with no primary key', async () => {
  backend.readAppDataRows.mockResolvedValue(
    page({ table: 'audit_log', columns: AUDIT.columns, primaryKey: [], editable: false, rows: [] }),
  )
  render(<AppDataBrowser app={APP} tables={[AUDIT]} canEdit initialTable="audit_log" />)
  const button = await screen.findByTestId('app-data-insert')
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
})

it('does not offer adding a row to a prompt-tier member', async () => {
  render(<AppDataBrowser app={APP} tables={[ITEMS]} canEdit={false} initialTable="items" />)
  await screen.findByText('first')
  const button = screen.getByTestId('app-data-insert') as HTMLButtonElement
  expect(button.disabled).toBe(true)
  expect(button.getAttribute('title')).toMatch(/admin/)
})
