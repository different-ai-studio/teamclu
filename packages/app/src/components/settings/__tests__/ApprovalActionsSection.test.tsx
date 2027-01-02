import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ApprovalConnection } from '@/lib/backend/cloud-api/approvals'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string, values?: Record<string, unknown>) =>
      (fallback ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')),
  }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: unknown) => unknown) => sel({ team: { id: 't1' } }),
}))
const permissions = vi.hoisted(() => ({ canManageTeam: true }))
vi.mock('@/lib/team/team-permissions', () => ({ useTeamPermissions: () => permissions }))

const PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'
const CONNECTION: ApprovalConnection = {
  id: 'c9', name: 'crm', baseUrl: 'https://crm.example.com', status: 'active', updatedAt: null,
  signingKeyId: 'k_1', signingPublicKey: PUBLIC_KEY, approverRoleIds: ['r2'],
}
const DISABLED = { ...CONNECTION, status: 'inactive' }
const BY_ID: ApprovalConnection = { ...CONNECTION, identityMode: 'user_id' }
const FRESH = { ...CONNECTION, approverRoleIds: [] }
const call = <T,>(result: T) => vi.fn(async (..._args: unknown[]) => result)
const approvals = {
  listConnections: call([CONNECTION]),
  createConnection: call(FRESH),
  updateConnection: call(CONNECTION),
  rotateConnectionKey: call(CONNECTION),
  putConnectionApprovers: call(CONNECTION),
}
const listRoles = call([
  { id: 'r1', name: '销售', status: 'active' },
  { id: 'r2', name: '销售主管', status: 'active' },
])
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({ approvals, orgRoles: { list: listRoles } }),
}))

const { ApprovalActionsSection } = await import('../ApprovalActionsSection')

const KEY_FIELD = '公钥（ES256，PEM）'
const button = (name: string) => screen.getByRole('button', { name })
const role = (name: string) => within(screen.getByRole('group', { name: '谁能审批' })).getByRole('checkbox', { name })
const row = async () => within(await screen.findByTestId('approval-conn-c9'))

async function openNew() {
  render(<ApprovalActionsSection />)
  await row()
  fireEvent.click(button('新建业务连接'))
}

function fillNew() {
  fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: 'crm' } })
  fireEvent.change(screen.getByLabelText('HTTPS 地址'), { target: { value: 'https://crm.example.com' } })
  fireEvent.click(role('销售主管'))
  fireEvent.click(button('保存连接'))
}

beforeEach(() => {
  vi.clearAllMocks()
  permissions.canManageTeam = true
})

describe('ApprovalActionsSection', () => {
  it('shows a member only the admin notice and fetches nothing', async () => {
    permissions.canManageTeam = false
    render(<ApprovalActionsSection />)
    expect(screen.getByText('只有团队拥有者或管理员可以改配置。')).toBeInTheDocument()
    expect(screen.queryByText('业务连接')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    await Promise.resolve()
    expect(approvals.listConnections).not.toHaveBeenCalled()
    expect(listRoles).not.toHaveBeenCalled()
  })

  it('says so when there are no connections yet', async () => {
    approvals.listConnections.mockResolvedValueOnce([])
    render(<ApprovalActionsSection />)
    expect(await screen.findByText(/还没有业务连接/)).toBeInTheDocument()
    expect(screen.getByText('审批')).toBeInTheDocument()
  })

  it('asks for a name, a URL, an identity mode and approvers, then shows the public key', async () => {
    await openNew()
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getAllByRole('textbox')).toHaveLength(2)
    expect(dialog.getAllByRole('radio')).toHaveLength(2)
    expect(dialog.getByRole('radio', { name: '邮箱' })).toBeChecked()
    expect(dialog.getAllByRole('checkbox')).toHaveLength(2)
    fireEvent.click(button('保存连接'))
    expect(screen.getByText('请填写连接名称和 HTTPS 地址')).toBeInTheDocument()
    expect(approvals.createConnection).not.toHaveBeenCalled()

    fillNew()
    expect(await screen.findByLabelText(KEY_FIELD)).toHaveValue(PUBLIC_KEY)
    expect(screen.getByLabelText('密钥编号')).toHaveValue('k_1')
    expect(approvals.createConnection).toHaveBeenCalledWith('t1', { name: 'crm', baseUrl: 'https://crm.example.com' })
    expect(approvals.putConnectionApprovers).toHaveBeenCalledWith('t1', 'c9', ['r2'])
    expect(approvals.createConnection.mock.invocationCallOrder[0])
      .toBeLessThan(approvals.putConnectionApprovers.mock.invocationCallOrder[0])
  })

  it('continues the same connection when saving its approvers fails', async () => {
    approvals.putConnectionApprovers.mockRejectedValueOnce(new Error('roles failed'))
    approvals.updateConnection.mockResolvedValueOnce(FRESH)
    await openNew()
    fillNew()
    expect(await screen.findByText('roles failed')).toBeInTheDocument()
    await waitFor(() => expect(button('保存连接')).toBeEnabled())

    fireEvent.click(button('保存连接'))
    await screen.findByLabelText(KEY_FIELD)
    expect(approvals.createConnection).toHaveBeenCalledTimes(1)
    expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', { name: 'crm', baseUrl: 'https://crm.example.com', status: 'active' })
    expect(approvals.putConnectionApprovers).toHaveBeenCalledTimes(2)
  })

  it('shows the approvers and a way to the public key in the list', async () => {
    render(<ApprovalActionsSection />)
    const conn = await row()
    expect(conn.getByText('认人方式: 邮箱 · 谁能审批: 销售主管')).toBeInTheDocument()
    fireEvent.click(conn.getByRole('button', { name: '公钥' }))
    expect(await screen.findByLabelText(KEY_FIELD)).toHaveValue(PUBLIC_KEY)
  })

  it('edits a connection and leaves unchanged approvers alone', async () => {
    approvals.updateConnection.mockResolvedValueOnce({ ...CONNECTION, name: 'crm-prod' })
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '修改' }))
    expect(role('销售主管')).toBeChecked()
    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: 'crm-prod' } })
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
      name: 'crm-prod', baseUrl: 'https://crm.example.com', status: 'active',
    }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存连接' })).toBeNull())
    expect(approvals.putConnectionApprovers).not.toHaveBeenCalled()
    expect(screen.queryByLabelText(KEY_FIELD)).toBeNull()
  })

  it('creates a connection that identifies people by user id', async () => {
    approvals.createConnection.mockResolvedValueOnce(BY_ID)
    await openNew()
    fireEvent.click(screen.getByRole('radio', { name: '平台用户 ID' }))
    expect(screen.getByText(/没有邮箱的成员也能使用/)).toBeInTheDocument()
    expect(screen.queryByText(/会作废/)).toBeNull()
    fillNew()
    await screen.findByLabelText(KEY_FIELD)
    expect(approvals.createConnection).toHaveBeenCalledWith('t1', {
      name: 'crm', baseUrl: 'https://crm.example.com', identityMode: 'user_id',
    })
  })

  it('warns before switching how an existing connection identifies people', async () => {
    approvals.listConnections.mockResolvedValueOnce([BY_ID])
    render(<ApprovalActionsSection />)
    const conn = await row()
    expect(conn.getByText('认人方式: 平台用户 ID · 谁能审批: 销售主管')).toBeInTheDocument()
    fireEvent.click(conn.getByRole('button', { name: '修改' }))
    expect(screen.getByRole('radio', { name: '平台用户 ID' })).toBeChecked()
    expect(screen.queryByText(/会作废/)).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: '邮箱' }))
    expect(screen.getByText(/^保存后.*会作废/)).toBeInTheDocument()
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
      name: 'crm', baseUrl: 'https://crm.example.com', status: 'active', identityMode: 'email',
    }))
  })

  it('leaves an untouched identity mode to the server', async () => {
    approvals.listConnections.mockResolvedValueOnce([BY_ID])
    approvals.updateConnection.mockResolvedValueOnce(BY_ID)
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '修改' }))
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
      name: 'crm', baseUrl: 'https://crm.example.com', status: 'active',
    }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存连接' })).toBeNull())
  })

  it('says so when an older server ignores the chosen identity mode', async () => {
    await openNew()
    fireEvent.click(screen.getByRole('radio', { name: '平台用户 ID' }))
    fillNew()
    expect(await screen.findByText(/还不支持这种认人方式/)).toBeInTheDocument()
    expect(approvals.putConnectionApprovers).toHaveBeenCalledWith('t1', 'c9', ['r2'])
    expect(screen.queryByLabelText(KEY_FIELD)).toBeNull()
  })

  it('saves changed approvers when editing', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '修改' }))
    fireEvent.click(role('销售'))
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.putConnectionApprovers).toHaveBeenCalledWith('t1', 'c9', ['r2', 'r1']))
  })

  it('disables a connection after confirming, from the stored copy', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '停用' }))
    const dialog = within(await screen.findByRole('alertdialog'))
    expect(dialog.getByText('停用“crm”？')).toBeInTheDocument()
    expect(dialog.getByText(/公钥和审批人保持不变/)).toBeInTheDocument()
    expect(approvals.updateConnection).not.toHaveBeenCalled()

    // Someone else renamed it after this page loaded.
    approvals.listConnections.mockResolvedValueOnce([{ ...CONNECTION, name: 'crm-2' }])
    fireEvent.click(dialog.getByRole('button', { name: '停用' }))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
      name: 'crm-2', baseUrl: 'https://crm.example.com', status: 'inactive',
    }))
  })

  it('changes nothing when disabling is cancelled', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '停用' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(approvals.updateConnection).not.toHaveBeenCalled()
  })

  it('enables a disabled connection again', async () => {
    approvals.listConnections.mockResolvedValueOnce([DISABLED]).mockResolvedValueOnce([DISABLED])
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '启用' }))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
      name: 'crm', baseUrl: 'https://crm.example.com', status: 'active',
    }))
  })

  it('keeps a disabled connection disabled when it is edited', async () => {
    approvals.listConnections.mockResolvedValueOnce([DISABLED])
    render(<ApprovalActionsSection />)
    const conn = await row()
    expect(conn.getByText('未启用 · 认人方式: 邮箱 · 谁能审批: 销售主管')).toBeInTheDocument()
    fireEvent.click(conn.getByRole('button', { name: '修改' }))
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', expect.objectContaining({ status: 'inactive' })))
  })

  it('copies the public key, and replaces the key only after confirming', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    approvals.rotateConnectionKey.mockResolvedValueOnce({ ...CONNECTION, signingKeyId: 'k_2', signingPublicKey: 'NEW KEY' })
    render(<ApprovalActionsSection />)
    fireEvent.click((await row()).getByRole('button', { name: '公钥' }))
    await screen.findByLabelText(KEY_FIELD)
    expect(button('复制公钥')).toHaveFocus()
    fireEvent.click(button('复制公钥'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PUBLIC_KEY))
    writeText.mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(button('复制公钥'))
    await waitFor(() => expect(screen.getByLabelText(KEY_FIELD)).toHaveFocus())

    fireEvent.click(button('更换密钥'))
    const confirm = within(await screen.findByRole('alertdialog'))
    expect(confirm.getByText(/旧密钥立即停用/)).toBeInTheDocument()
    fireEvent.click(confirm.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(approvals.rotateConnectionKey).not.toHaveBeenCalled()

    fireEvent.click(button('更换密钥'))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '更换密钥' }))
    await waitFor(() => expect(screen.getByLabelText(KEY_FIELD)).toHaveValue('NEW KEY'))
    expect(screen.getByLabelText('密钥编号')).toHaveValue('k_2')
    expect(approvals.rotateConnectionKey).toHaveBeenCalledWith('t1', 'c9')
  })
})
