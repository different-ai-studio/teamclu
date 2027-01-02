import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, second?: string | { defaultValue?: string }, third?: Record<string, unknown>) => {
      const text = typeof second === 'string' ? second : (second?.defaultValue ?? key)
      return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(third?.[name] ?? ''))
    },
  }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/stores/current-team', () => ({
  useCurrentTeamStore: (sel: (s: unknown) => unknown) => sel({ team: { id: 't1' } }),
}))
vi.mock('@/lib/team/team-permissions', () => ({ useTeamPermissions: () => ({ canManageTeam: true }) }))

const PHONE = {
  id: 'a1',
  code: 'customer.update_phone',
  name: '修改客户手机号',
  connectionId: 'c1',
  params: [
    { name: 'customerId', label: '客户编号', type: 'string', required: true, pattern: 'C[0-9]+' },
    { name: 'phone', label: '新手机号', type: 'string', required: true },
  ],
  readRequest: { method: 'GET', path: '/customers/{customerId}', fields: { phone: 'phone' } },
  writeRequest: { method: 'PATCH', path: '/customers/{customerId}', body: { phone: '{phone}', source: 'teamclu-{customerId}' } },
  version: 1,
  status: 'active',
  updatedAt: null,
  roles: { submit: ['r1'], approve: ['r2'] },
}
const PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'
const TOKEN = {
  id: 'c9', name: 'crm', baseUrl: 'https://crm.example.com', mode: 'token', authHeader: '', hasSecret: false,
  directCalls: false, signingKeyId: 'k_1', signingPublicKey: PUBLIC_KEY, approverRoleIds: ['r2'], status: 'active', updatedAt: null,
}
const CONNECTION = {
  id: 'c1', name: '客户系统', baseUrl: 'https://crm.example.com', authHeader: 'Authorization',
  hasSecret: true, status: 'active', updatedAt: null,
}
const order: string[] = []
const track = <T,>(name: string, result: T) => vi.fn(async (..._args: unknown[]) => (order.push(name), result))
const approvals = {
  listConnections: vi.fn(async () => [CONNECTION]),
  listActions: vi.fn(async () => [PHONE]),
  createConnection: track('createConnection', { ...CONNECTION, id: 'c2' }),
  updateConnection: track('updateConnection', { ...CONNECTION, id: 'c2' }),
  rotateConnectionKey: track('rotateConnectionKey', {}),
  putConnectionApprovers: track('putConnectionApprovers', {}),
  putAction: track('putAction', PHONE),
  putActionRoles: track('putActionRoles', PHONE),
  testRead: vi.fn(),
}
vi.mock('@/lib/backend', () => ({
  getBackend: () => ({
    approvals,
    orgRoles: {
      list: async () => [
        { id: 'r1', name: '销售', status: 'active' },
        { id: 'r2', name: '销售主管', status: 'active' },
      ],
    },
  }),
}))

const { ApprovalActionsSection } = await import('../ApprovalActionsSection')

const CURL = `curl -X PUT 'https://erp.example.com/orders/SO1' -H 'X-API-Key: demo-key' -d '{"amount":1200,"currency":"CNY"}'`
const button = (name: string) => screen.getByRole('button', { name })
const pick = (group: string, role: string) =>
  fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('checkbox', { name: role }))

async function openNew(curl = CURL) {
  render(<ApprovalActionsSection />)
  await screen.findByTestId('approval-action-customer.update_phone')
  fireEvent.click(button('新建审批动作'))
  const box = screen.getByLabelText('cURL 请求') as HTMLTextAreaElement
  fireEvent.paste(box)
  fireEvent.change(box, { target: { value: curl } })
  return box
}

beforeEach(() => {
  vi.clearAllMocks()
  order.length = 0
  approvals.testRead.mockResolvedValue({ values: { amount: 1500 }, fields: { amount: 'data.amount' }, missing: [] })
})

describe('ApprovalActionsSection', () => {
  it('turns a pasted request into an enabled action', async () => {
    const box = await openNew()
    expect(box.value).not.toContain('demo-key')
    fireEvent.click(button('下一步'))
    fireEvent.click(screen.getByRole('checkbox', { name: '每次填写currency' }))
    fireEvent.change(screen.getByLabelText('amount 的显示名称'), { target: { value: '金额' } })
    fireEvent.click(button('下一步'))

    expect(button('启用')).toBeDisabled()
    pick('谁能发起', '销售')
    pick('谁能审批', '销售主管')
    expect(button('启用')).toBeDisabled()
    fireEvent.click(button('测试查询'))
    await waitFor(() => expect(button('启用')).toBeEnabled())
    expect(approvals.testRead).toHaveBeenCalledWith('t1', expect.objectContaining({
      connection: { name: 'erp.example.com', baseUrl: 'https://erp.example.com', authHeader: 'X-API-Key', secret: 'demo-key' },
      values: { orderId: 'SO1' },
    }))

    fireEvent.click(button('启用'))
    await waitFor(() => expect(screen.queryByTestId('approval-action-wizard')).toBeNull())
    expect(order).toEqual(['createConnection', 'putAction', 'putActionRoles', 'putAction'])
    expect(approvals.putAction.mock.calls.map((c) => (c[2] as { status: string }).status)).toEqual(['inactive', 'active'])
    expect(approvals.putAction).toHaveBeenLastCalledWith('t1', 'order.update_amount', expect.objectContaining({
      connectionId: 'c2',
      readRequest: { method: 'GET', path: '/orders/{orderId}', fields: { amount: 'data.amount' } },
      writeRequest: { method: 'PUT', path: '/orders/{orderId}', body: { amount: '{amount}', currency: 'CNY' } },
    }))
    expect(approvals.putActionRoles).toHaveBeenCalledWith('t1', 'order.update_amount', { submit: ['r1'], approve: ['r2'] })
  })

  it('reuses a saved connection and never reuses an existing code', async () => {
    await openNew(`curl -X PATCH 'https://crm.example.com/customers/C1' -H 'Token: x' -d '{"phone":"1"}'`)
    expect(screen.getByLabelText('业务连接')).toHaveValue('c1')
    fireEvent.click(button('下一步'))
    expect(screen.getByLabelText('动作代码（供技能调用）')).toHaveValue('customer.update_phone_2')
    fireEvent.change(screen.getByLabelText('动作代码（供技能调用）'), { target: { value: 'customer.update_phone' } })
    expect(button('下一步')).toBeDisabled()
  })

  it('blocks enabling until every field is located', async () => {
    approvals.testRead.mockResolvedValueOnce({ values: { amount: null, currency: 'CNY' }, fields: { amount: 'amount', currency: 'currency' }, missing: ['amount'] })
    await openNew()
    fireEvent.click(button('下一步'))
    fireEvent.click(button('下一步'))
    pick('谁能发起', '销售')
    pick('谁能审批', '销售主管')
    fireEvent.click(button('测试查询'))
    const path = await screen.findByLabelText(/在返回内容中的位置/)
    expect(button('启用')).toBeDisabled()
    fireEvent.change(path, { target: { value: 'result.total' } })
    fireEvent.click(button('测试查询'))
    await waitFor(() => expect(button('启用')).toBeEnabled())
    expect(approvals.testRead).toHaveBeenLastCalledWith('t1', expect.objectContaining({
      readRequest: expect.objectContaining({ fields: { amount: 'result.total', currency: 'currency' } }),
    }))
  })

  it('continues a half-finished save instead of creating a second connection', async () => {
    approvals.putActionRoles.mockRejectedValueOnce(new Error('roles failed'))
    await openNew()
    fireEvent.click(button('下一步'))
    fireEvent.click(button('下一步'))
    pick('谁能发起', '销售')
    pick('谁能审批', '销售主管')
    fireEvent.click(button('测试查询'))
    await waitFor(() => expect(button('启用')).toBeEnabled())
    fireEvent.click(button('启用'))
    expect(await screen.findByText('roles failed')).toBeInTheDocument()
    fireEvent.click(button('启用'))
    await waitFor(() => expect(screen.queryByTestId('approval-action-wizard')).toBeNull())
    expect(approvals.createConnection).toHaveBeenCalledTimes(1)
    expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c2', expect.anything())
  })

  it('keeps patterns and custom templates when only a label is edited', async () => {
    approvals.testRead.mockResolvedValueOnce({ values: { phone: '138' }, fields: { phone: 'phone' }, missing: [] })
    render(<ApprovalActionsSection />)
    fireEvent.click(within(await screen.findByTestId('approval-action-customer.update_phone')).getByRole('button', { name: '修改' }))
    fireEvent.change(screen.getByLabelText('phone 的显示名称'), { target: { value: '手机号' } })
    fireEvent.click(button('下一步'))
    fireEvent.change(screen.getByLabelText('客户编号'), { target: { value: 'C1' } })
    fireEvent.click(button('测试查询'))
    await waitFor(() => expect(button('保存动作')).toBeEnabled())
    fireEvent.click(button('保存动作'))
    await waitFor(() => expect(approvals.putAction).toHaveBeenCalledTimes(1))
    expect(approvals.putAction).toHaveBeenCalledWith('t1', PHONE.code, {
      name: PHONE.name,
      connectionId: 'c1',
      params: [PHONE.params[0], { ...PHONE.params[1], label: '手机号' }],
      readRequest: PHONE.readRequest,
      writeRequest: PHONE.writeRequest,
      status: 'active',
    })
    expect(approvals.createConnection).not.toHaveBeenCalled()
  })

  it('creates a connection without a cURL request', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click(await screen.findByRole('button', { name: '新建业务连接' }))
    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: 'erp' } })
    fireEvent.change(screen.getByLabelText('HTTPS 地址'), { target: { value: 'https://erp.example.com' } })
    fireEvent.click(button('保存连接'))
    expect(screen.getByText('请填写写凭据')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('写凭据'), { target: { value: 'k' } })
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.createConnection).toHaveBeenCalledWith('t1', {
      name: 'erp', baseUrl: 'https://erp.example.com', authHeader: 'Authorization', directCalls: true, secret: 'k',
    }))
  })

  it('does not turn direct calls on when an existing connection is edited', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click(within(await screen.findByTestId('approval-conn-c1')).getByRole('button', { name: '修改' }))
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c1', expect.objectContaining({ directCalls: false })))
  })

  it('stores a rule off until its approvers are saved', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click(await screen.findByRole('button', { name: '新建接口规则' }))
    fireEvent.change(screen.getByLabelText('路径'), { target: { value: 'customers' } })
    fireEvent.click(button('保存规则'))
    expect(screen.getByRole('alert')).toHaveTextContent('路径需以 / 开头')
    fireEvent.change(screen.getByLabelText('路径'), { target: { value: '/customers/*' } })
    fireEvent.change(screen.getByLabelText('请求方法'), { target: { value: 'PATCH' } })
    pick('谁能审批', '销售主管')
    fireEvent.click(button('保存规则'))
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存规则' })).toBeNull())
    expect(order).toEqual(['putAction', 'putActionRoles', 'putAction'])
    expect(approvals.putAction.mock.calls.map((c) => (c[2] as { status: string }).status)).toEqual(['inactive', 'active'])
    expect(approvals.putAction).toHaveBeenLastCalledWith('t1', expect.stringMatching(/^api\.rule_[0-9a-f]{32}$/), {
      kind: 'api', name: 'PATCH /customers/*', connectionId: 'c1', match: { method: 'PATCH', path: '/customers/*' }, status: 'active',
    })
    expect(approvals.putActionRoles).toHaveBeenCalledWith('t1', expect.any(String), { submit: [], approve: ['r2'] })
  })

  it('lists a rule apart from field-level actions', async () => {
    approvals.listActions.mockResolvedValueOnce([
      PHONE,
      { ...PHONE, id: 'r9', code: 'api.rule_9', name: '客户写接口', kind: 'api', match: { method: '*', path: '/customers/*' } } as never,
    ])
    render(<ApprovalActionsSection />)
    expect(await screen.findByTestId('approval-rule-r9')).toHaveTextContent('所有写请求 /customers/*')
    expect(screen.queryByTestId('approval-action-api.rule_9')).toBeNull()
  })

  const row = async (id: string) => within(await screen.findByTestId(id))
  const ACTION_ROW = 'approval-action-customer.update_phone'

  it('disables an action after confirming, from the stored copy', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click((await row(ACTION_ROW)).getByRole('button', { name: '停用' }))
    const dialog = within(await screen.findByRole('alertdialog'))
    expect(dialog.getByText('停用“修改客户手机号”？')).toBeInTheDocument()
    expect(dialog.queryByRole('alert')).toBeNull()
    expect(approvals.putAction).not.toHaveBeenCalled()

    // Someone else renamed it after this page loaded.
    approvals.listActions.mockResolvedValueOnce([{ ...PHONE, name: '改手机号' }])
    fireEvent.click(dialog.getByRole('button', { name: '停用' }))
    await waitFor(() => expect(approvals.putAction).toHaveBeenCalledWith('t1', PHONE.code, {
      name: '改手机号', connectionId: 'c1', params: PHONE.params,
      readRequest: PHONE.readRequest, writeRequest: PHONE.writeRequest, status: 'inactive',
    }))
    expect(approvals.putActionRoles).not.toHaveBeenCalled()
  })

  it('changes nothing when disabling is cancelled', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click((await row('approval-conn-c1')).getByRole('button', { name: '停用' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(approvals.updateConnection).not.toHaveBeenCalled()
  })

  it('warns that direct calls would skip approval once the action is off', async () => {
    approvals.listConnections.mockResolvedValueOnce([{ ...CONNECTION, directCalls: true } as never])
    render(<ApprovalActionsSection />)
    fireEvent.click((await row(ACTION_ROW)).getByRole('button', { name: '停用' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('不经审批直接执行')
  })

  it('enables an action again, but not one that has no roles yet', async () => {
    const off = { ...PHONE, status: 'inactive' }
    approvals.listActions.mockResolvedValueOnce([
      off,
      { ...off, id: 'a2', code: 'customer.half', roles: { submit: [], approve: [] } },
    ])
    render(<ApprovalActionsSection />)
    expect((await row('approval-action-customer.half')).queryByRole('button', { name: '启用' })).toBeNull()
    fireEvent.click((await row(ACTION_ROW)).getByRole('button', { name: '启用' }))
    await waitFor(() => expect(approvals.putAction).toHaveBeenCalledWith('t1', PHONE.code, expect.objectContaining({ status: 'active' })))
  })

  it('disables a connection without touching its credential or direct calls', async () => {
    render(<ApprovalActionsSection />)
    fireEvent.click((await row('approval-conn-c1')).getByRole('button', { name: '停用' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '停用' }))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c1', {
      name: '客户系统', baseUrl: 'https://crm.example.com', authHeader: 'Authorization', status: 'inactive',
    }))
  })

  it('keeps a disabled connection disabled when it is edited', async () => {
    approvals.listConnections.mockResolvedValueOnce([{ ...CONNECTION, status: 'inactive' }])
    render(<ApprovalActionsSection />)
    const conn = await row('approval-conn-c1')
    expect(conn.getByText(/未启用/)).toBeInTheDocument()
    fireEvent.click(conn.getByRole('button', { name: '修改' }))
    fireEvent.click(button('保存连接'))
    await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c1', expect.objectContaining({ status: 'inactive' })))
  })

  describe('token connections', () => {
    const KEY_FIELD = '公钥（ES256，PEM）'
    const tokenMode = () => fireEvent.click(screen.getByRole('radio', { name: /^签发身份凭证/ }))

    it('makes one without a credential, saves its approvers and shows the public key', async () => {
      approvals.createConnection.mockResolvedValueOnce({ ...TOKEN, approverRoleIds: [] })
      approvals.putConnectionApprovers.mockResolvedValueOnce(TOKEN)
      render(<ApprovalActionsSection />)
      fireEvent.click(await screen.findByRole('button', { name: '新建业务连接' }))
      expect(screen.getByRole('radio', { name: /^云端代发/ })).toBeChecked()
      tokenMode()
      expect(screen.queryByLabelText('写凭据')).toBeNull()
      expect(screen.queryByLabelText('凭据请求头')).toBeNull()
      expect(screen.queryByText('允许直接调用')).toBeNull()
      fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: 'crm' } })
      fireEvent.change(screen.getByLabelText('HTTPS 地址'), { target: { value: 'https://crm.example.com' } })
      pick('谁能审批', '销售主管')
      fireEvent.click(button('保存连接'))

      expect(await screen.findByLabelText(KEY_FIELD)).toHaveValue(PUBLIC_KEY)
      expect(screen.getByLabelText('密钥编号')).toHaveValue('k_1')
      expect(approvals.createConnection).toHaveBeenCalledWith('t1', { mode: 'token', name: 'crm', baseUrl: 'https://crm.example.com' })
      expect(approvals.putConnectionApprovers).toHaveBeenCalledWith('t1', 'c9', ['r2'])
      expect(approvals.createConnection.mock.invocationCallOrder[0])
        .toBeLessThan(approvals.putConnectionApprovers.mock.invocationCallOrder[0])
    })

    it('continues the same connection when saving its approvers fails', async () => {
      approvals.createConnection.mockResolvedValueOnce({ ...TOKEN, approverRoleIds: [] })
      approvals.putConnectionApprovers.mockRejectedValueOnce(new Error('roles failed'))
      approvals.updateConnection.mockResolvedValueOnce({ ...TOKEN, approverRoleIds: [] })
      approvals.putConnectionApprovers.mockResolvedValueOnce(TOKEN)
      render(<ApprovalActionsSection />)
      fireEvent.click(await screen.findByRole('button', { name: '新建业务连接' }))
      tokenMode()
      fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: 'crm' } })
      fireEvent.change(screen.getByLabelText('HTTPS 地址'), { target: { value: 'https://crm.example.com' } })
      pick('谁能审批', '销售主管')
      fireEvent.click(button('保存连接'))
      expect(await screen.findByText('roles failed')).toBeInTheDocument()
      await waitFor(() => expect(button('保存连接')).toBeEnabled())

      fireEvent.click(button('保存连接'))
      await screen.findByLabelText(KEY_FIELD)
      expect(approvals.createConnection).toHaveBeenCalledTimes(1)
      expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', { name: 'crm', baseUrl: 'https://crm.example.com', status: 'active' })
      expect(approvals.putConnectionApprovers).toHaveBeenCalledTimes(2)
    })

    it('lists one with its approvers and keeps it out of rules and actions', async () => {
      approvals.listConnections.mockResolvedValueOnce([CONNECTION, TOKEN])
      await openNew(`curl -X PATCH 'https://crm.example.com/customers/C1' -H 'Token: x' -d '{"phone":"1"}'`)
      const offered = within(screen.getByLabelText('业务连接')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)
      expect(offered).toContain('c1')
      expect(offered).not.toContain('c9')
    })

    it('shows the mode, the approvers and a way to the public key in the list', async () => {
      approvals.listConnections.mockResolvedValueOnce([CONNECTION, TOKEN])
      render(<ApprovalActionsSection />)
      const token = await row('approval-conn-c9')
      expect(token.getByText('签发身份凭证 · 谁能审批: 销售主管')).toBeInTheDocument()
      expect(token.queryByText('Authorization')).toBeNull()
      expect((await row('approval-conn-c1')).queryByRole('button', { name: '公钥' })).toBeNull()
      fireEvent.click(token.getByRole('button', { name: '公钥' }))
      expect(await screen.findByLabelText(KEY_FIELD)).toHaveValue(PUBLIC_KEY)
    })

    it('edits one without offering another mode, and leaves unchanged approvers alone', async () => {
      approvals.listConnections.mockResolvedValueOnce([TOKEN])
      approvals.updateConnection.mockResolvedValueOnce({ ...TOKEN, name: 'crm-prod' })
      render(<ApprovalActionsSection />)
      fireEvent.click((await row('approval-conn-c9')).getByRole('button', { name: '修改' }))
      expect(screen.queryByRole('radio')).toBeNull()
      expect(screen.queryByLabelText('写凭据')).toBeNull()
      expect(within(screen.getByRole('group', { name: '谁能审批' })).getByRole('checkbox', { name: '销售主管' })).toBeChecked()
      fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: 'crm-prod' } })
      fireEvent.click(button('保存连接'))
      await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
        name: 'crm-prod', baseUrl: 'https://crm.example.com', status: 'active',
      }))
      await waitFor(() => expect(screen.queryByRole('button', { name: '保存连接' })).toBeNull())
      expect(approvals.putConnectionApprovers).not.toHaveBeenCalled()
      expect(screen.queryByLabelText(KEY_FIELD)).toBeNull()
    })

    it('disables one without sending credential fields', async () => {
      approvals.listConnections.mockResolvedValueOnce([TOKEN]).mockResolvedValueOnce([TOKEN])
      render(<ApprovalActionsSection />)
      fireEvent.click((await row('approval-conn-c9')).getByRole('button', { name: '停用' }))
      const dialog = within(await screen.findByRole('alertdialog'))
      expect(dialog.getByText(/公钥和审批人保持不变/)).toBeInTheDocument()
      fireEvent.click(dialog.getByRole('button', { name: '停用' }))
      await waitFor(() => expect(approvals.updateConnection).toHaveBeenCalledWith('t1', 'c9', {
        name: 'crm', baseUrl: 'https://crm.example.com', status: 'inactive',
      }))
    })

    it('copies the public key, and replaces the key only after confirming', async () => {
      const writeText = vi.fn(async () => undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      approvals.listConnections.mockResolvedValueOnce([TOKEN])
      approvals.rotateConnectionKey.mockResolvedValueOnce({ ...TOKEN, signingKeyId: 'k_2', signingPublicKey: 'NEW KEY' })
      render(<ApprovalActionsSection />)
      fireEvent.click((await row('approval-conn-c9')).getByRole('button', { name: '公钥' }))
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
})
