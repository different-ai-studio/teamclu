import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApprovalChangeList } from '@/components/approvals/ApprovalChangeList'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  CurlImportError,
  SECRET_MASK,
  compileAction,
  isValidRequestPath,
  parseCurlRequest,
  pathParams,
  pathWithinConnection,
  suggestActionCode,
  type CurlImportErrorCode,
  type ImportedField,
  type ImportedRequest,
} from '@/lib/approvals/curl-import'
import { approvalChangeRows } from '@/lib/approvals/change-rows'
import { getBackend } from '@/lib/backend'
import type {
  ApprovalAction,
  ApprovalConnection,
  ApprovalReadTestResult,
} from '@/lib/backend/cloud-api/approvals'
import type { OrgRole } from '@/lib/backend/cloud-api/org-roles'
import { cn } from '@/lib/utils'
import { SettingCard } from './shared'

const CODE_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/
const FIELD_PATH_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/
const NEW_CONNECTION = 'new'

type Step = 1 | 2 | 3
type TestState =
  | { state: 'running' }
  | { state: 'failed'; detail: string }
  | { state: 'done'; result: ApprovalReadTestResult }

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A fixed value is stored as a template, so it must not read as one. */
const canFix = (f: ImportedField) =>
  f.in === 'body' && typeof f.sample === 'string' && f.sample.length <= 300 && pathParams(f.sample).length === 0

function uniqueName(base: string, taken: string[]): string {
  let name = base
  for (let n = 2; taken.includes(name); n++) name = `${base} ${n}`
  return name
}

function Notice({ tone, children }: { tone?: 'error' | 'success'; children: React.ReactNode }) {
  return (
    <div
      role={tone === 'error' ? 'alert' : undefined}
      className={cn(
        'mt-3 rounded-lg border border-border bg-background px-3 py-2 text-[12.5px]',
        tone === 'error' && 'border-destructive/40 text-destructive',
      )}
    >
      {children}
    </div>
  )
}

function Labelled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="mt-3 block space-y-1">
      <span className="text-[11.5px] text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

export function RolePicker({
  legend,
  roles,
  value,
  onChange,
}: {
  legend: string
  roles: OrgRole[]
  value: string[]
  onChange: (next: string[]) => void
}) {
  return (
    <fieldset className="mt-4">
      <legend className="text-[13px] font-semibold">{legend}</legend>
      <div className="mt-2 flex flex-wrap gap-2">
        {roles.map((r) => (
          <label
            key={r.id}
            className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-[12.5px] has-[:checked]:border-foreground has-[:checked]:bg-selected"
          >
            <input
              type="checkbox"
              className="accent-foreground"
              checked={value.includes(r.id)}
              onChange={(e) => onChange(e.target.checked ? [...value, r.id] : value.filter((id) => id !== r.id))}
            />
            {r.name}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

export function ApprovalActionWizard({
  teamId,
  editing,
  actions,
  connections,
  roles,
  onClose,
  onSaved,
}: {
  teamId: string
  editing: ApprovalAction | null
  actions: ApprovalAction[]
  connections: ApprovalConnection[]
  roles: OrgRole[]
  onClose: () => void
  onSaved: () => void
}) {
  const { t } = useTranslation()
  const [step, setStep] = React.useState<Step>(editing ? 2 : 1)
  const [source, setSource] = React.useState('')
  const [request, setRequest] = React.useState<ImportedRequest | null>(null)
  const [importError, setImportError] = React.useState<{ code: CurlImportErrorCode; detail: string } | null>(null)
  const [connectionId, setConnectionId] = React.useState(editing?.connectionId ?? NEW_CONNECTION)
  const [connectionName, setConnectionName] = React.useState('')
  const [name, setName] = React.useState(editing?.name ?? '')
  const [code, setCode] = React.useState(editing?.code ?? '')
  const [readPath, setReadPath] = React.useState(editing?.readRequest.path ?? '')
  const [labels, setLabels] = React.useState<Record<string, string>>(() =>
    Object.fromEntries((editing?.params ?? []).map((p) => [p.name, p.label])),
  )
  const [fixed, setFixed] = React.useState<ReadonlySet<string>>(new Set())
  const [submitRoles, setSubmitRoles] = React.useState<string[]>(editing?.roles.submit ?? [])
  const [approveRoles, setApproveRoles] = React.useState<string[]>(editing?.roles.approve ?? [])
  const [testValues, setTestValues] = React.useState<Record<string, string>>({})
  const [fieldPaths, setFieldPaths] = React.useState<Record<string, string>>({})
  const [test, setTest] = React.useState<TestState | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [saveError, setSaveError] = React.useState<string | null>(null)

  const pasted = React.useRef(false)
  const testRun = React.useRef(0)
  // What an earlier, half-finished save already stored, so a retry continues it.
  const [storedConnectionId, setStoredConnectionId] = React.useState<string | null>(null)
  const [actionStored, setActionStored] = React.useState(false)
  const heading = React.useRef<HTMLHeadingElement>(null)

  React.useEffect(() => {
    heading.current?.focus()
  }, [step])

  const resetTest = () => {
    testRun.current += 1
    setTest(null)
  }

  const matching = request ? connections.filter((c) => pathWithinConnection(request, c.baseUrl) !== null) : []
  const connection = connections.find((c) => c.id === connectionId) ?? null
  const writePath = request
    ? ((connection && pathWithinConnection(request, connection.baseUrl)) ?? request.path)
    : (editing?.writeRequest.path ?? '')

  const compiled = request
    ? compileAction(request, { path: writePath, readPath, labels, fixed })
    : editing
      ? {
          params: editing.params.map((p) => ({ ...p, label: (labels[p.name] ?? p.label).trim() })),
          readRequest: { ...editing.readRequest, path: readPath },
          writeRequest: editing.writeRequest,
        }
      : null
  const params = compiled?.params ?? []
  const requiredNames = params.filter((p) => p.required !== false).map((p) => p.name)
  const readFields = { ...compiled?.readRequest.fields }
  for (const key of Object.keys(readFields)) if (fieldPaths[key]) readFields[key] = fieldPaths[key].trim()
  const readParams = params.filter((p) => pathParams(readPath).includes(p.name))
  const labelOf = (key: string) => params.find((p) => p.name === key)?.label || key

  const chooseConnection = (id: string, from: ImportedRequest) => {
    const conn = connections.find((c) => c.id === id)
    setConnectionId(id)
    setReadPath((conn && pathWithinConnection(from, conn.baseUrl)) ?? from.path)
    resetTest()
  }

  const readSource = (text: string, mask: boolean) => {
    setSource(text)
    setImportError(null)
    resetTest()
    if (!text.trim()) {
      setRequest(null)
      return
    }
    let next: ImportedRequest
    try {
      next = parseCurlRequest(text)
      if (next.secret === SECRET_MASK) {
        if (!request || request.authHeader !== next.authHeader || request.origin !== next.origin) {
          throw new CurlImportError('credential')
        }
        next = { ...next, secret: request.secret }
      }
    } catch (e) {
      setRequest(null)
      setImportError(e instanceof CurlImportError ? { code: e.code, detail: e.detail } : { code: 'notCurl', detail: '' })
      return
    }
    if (mask) setSource(next.maskedSource)
    setRequest(next)
    const resource = t(`settings.approvalActions.resourceNames.${next.resource}`, { defaultValue: '' })
    const label = (f: ImportedField) => {
      if (f.in === 'body') return t(`settings.approvalActions.fieldNames.${f.name.toLowerCase()}`, { defaultValue: f.name })
      return t('settings.approvalActions.idLabel', '{{resource}}编号', {
        resource: t(`settings.approvalActions.resourceNames.${f.resource}`, { defaultValue: '' }),
      }).trim()
    }
    const nextLabels = Object.fromEntries(next.fields.map((f) => [f.name, label(f).slice(0, 40)]))
    const first = next.fields.find((f) => f.in === 'body')
    setLabels(nextLabels)
    setFixed(new Set())
    setFieldPaths({})
    setTestValues(Object.fromEntries(next.fields.filter((f) => f.in === 'path').map((f) => [f.name, String(f.sample)])))
    if (!editing) {
      setName(
        t('settings.approvalActions.defaultName', '修改{{resource}}{{field}}', {
          resource,
          field: first ? nextLabels[first.name] : '',
        }).slice(0, 80),
      )
      if (!actionStored) setCode(suggestActionCode(next, actions.map((a) => a.code)))
    }
    setConnectionName(uniqueName(new URL(next.origin).host.slice(0, 70), connections.map((c) => c.name)))
    const best = connections
      .filter((c) => c.status === 'active' && pathWithinConnection(next, c.baseUrl) !== null)
      .sort((a, b) => b.baseUrl.length - a.baseUrl.length)[0]
    chooseConnection(best?.id ?? NEW_CONNECTION, next)
  }

  const blocker = ((): string | null => {
    if (step === 1) return request ? null : t('settings.approvalActions.needRequest', '粘贴请求后继续')
    if (step === 2) {
      if (!name.trim()) return t('settings.approvalActions.needName', '请填写动作名称')
      if (params.some((p) => !p.label)) return t('settings.approvalActions.needLabels', '请填写字段名称')
      if (!Object.keys(readFields).length) return t('settings.approvalActions.needField', '至少保留一个每次填写的字段')
      if (!isValidRequestPath(readPath, requiredNames)) {
        return t('settings.approvalActions.invalidReadPath', '查询路径需以 / 开头，且只能引用必填字段')
      }
      if (!CODE_RE.test(code)) {
        return t('settings.approvalActions.invalidCode', '动作代码须为 domain.action，例如 customer.update_phone')
      }
      if (!editing && !actionStored && actions.some((a) => a.code === code)) {
        return t('settings.approvalActions.codeTaken', '动作代码已存在，请换一个')
      }
      if (request && connectionId === NEW_CONNECTION) {
        const label = connectionName.trim()
        if (!label) return t('settings.approvalActions.needConnName', '请填写连接名称')
        if (connections.some((c) => c.name === label)) return t('settings.approvalActions.connNameTaken', '连接名称已存在，请换一个')
      }
      return null
    }
    if (!roles.some((r) => submitRoles.includes(r.id))) return t('settings.approvalActions.needSubmitRole', '请选择谁能发起')
    if (!roles.some((r) => approveRoles.includes(r.id))) return t('settings.approvalActions.needApproveRole', '请选择谁能审批')
    if (test?.state !== 'done' || test.result.missing.length) return t('settings.approvalActions.needTest', '请先测试查询')
    return null
  })()

  const newConnection = () => ({
    name: connectionName.trim(),
    baseUrl: request!.origin,
    authHeader: request!.authHeader,
    secret: request!.secret,
  })

  const runTest = async () => {
    if (!compiled) return
    const run = ++testRun.current
    setTest({ state: 'running' })
    try {
      const values = Object.fromEntries(
        readParams.map((p) => {
          const raw = (testValues[p.name] ?? '').trim()
          return [p.name, p.type === 'integer' && /^-?\d+$/.test(raw) ? Number(raw) : raw]
        }),
      )
      const result = await getBackend().approvals.testRead(teamId, {
        ...(connectionId === NEW_CONNECTION ? { connection: newConnection() } : { connectionId }),
        params: compiled.params,
        readRequest: { ...compiled.readRequest, fields: readFields },
        values,
      })
      if (run === testRun.current) setTest({ state: 'done', result })
    } catch (e) {
      if (run === testRun.current) setTest({ state: 'failed', detail: errorText(e) })
    }
  }

  const save = async () => {
    if (!compiled || test?.state !== 'done') return
    setSaving(true)
    setSaveError(null)
    try {
      const api = getBackend().approvals
      if (!editing && !actionStored) {
        // PUT replaces, so look again: someone may have taken the code meanwhile.
        const latest = await api.listActions(teamId)
        if (latest.some((a) => a.code === code)) {
          throw new Error(t('settings.approvalActions.codeTaken', '动作代码已存在，请换一个'))
        }
      }
      let targetConnection = connectionId
      if (connectionId === NEW_CONNECTION) {
        const saved = storedConnectionId
          ? await api.updateConnection(teamId, storedConnectionId, newConnection())
          : await api.createConnection(teamId, newConnection())
        setStoredConnectionId(saved.id)
        targetConnection = saved.id
      }
      const action = {
        name: name.trim(),
        connectionId: targetConnection,
        params: compiled.params,
        readRequest: { ...compiled.readRequest, fields: test.result.fields },
        writeRequest: compiled.writeRequest,
      }
      if (!editing) {
        // Off until its roles are stored; a failure in between leaves it unused.
        await api.putAction(teamId, code, { ...action, status: 'inactive' })
        setActionStored(true)
      }
      await api.putActionRoles(teamId, code, { submit: submitRoles, approve: approveRoles })
      await api.putAction(teamId, code, { ...action, status: 'active' })
      toast.success(
        editing
          ? t('settings.approvalActions.actionUpdated', '审批动作已保存')
          : t('settings.approvalActions.actionEnabled', '审批动作已启用'),
      )
      onSaved()
    } catch (e) {
      setSaveError(errorText(e))
    } finally {
      setSaving(false)
    }
  }

  const stepNames = [
    t('settings.approvalActions.stepPaste', '粘贴请求'),
    t('settings.approvalActions.stepConfirm', '确认内容'),
    t('settings.approvalActions.stepRoles', '角色与测试'),
  ]
  const samples = Object.fromEntries((request?.fields ?? []).map((f) => [f.name, f.sample]))
  const toFill = t('settings.approvalActions.filledOnRequest', '申请时填写')
  const current = t('settings.approvalActions.currentValue', '当前值')
  const previewRows = approvalChangeRows({
    params: Object.fromEntries(params.map((p) => [p.name, samples[p.name] ?? toFill])),
    beforeValues: Object.fromEntries(
      Object.keys(readFields).map((key) => [key, test?.state === 'done' ? test.result.values[key] : current]),
    ),
    paramLabels: labels,
  })
  const selfApproval = submitRoles.some((id) => approveRoles.includes(id))

  return (
    <div className="space-y-4" data-testid="approval-action-wizard">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-bold">
          {editing
            ? t('settings.approvalActions.editAction', '修改审批动作')
            : t('settings.approvalActions.newAction', '新建审批动作')}
        </h2>
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
          {t('common.cancel', '取消')}
        </Button>
      </div>
      <ol className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
        {stepNames.map((label, i) => (
          <li
            key={label}
            aria-current={step === i + 1 ? 'step' : undefined}
            className={step === i + 1 ? 'border-b-2 border-foreground font-semibold' : 'text-muted-foreground'}
          >
            {i + 1}. {label}
          </li>
        ))}
      </ol>

      <div className="@container">
        <div className="grid items-start gap-4 @2xl:grid-cols-[minmax(0,1fr)_260px]">
          <SettingCard>
            {step === 1 ? (
              <>
                <h3 ref={heading} tabIndex={-1} className="text-[13px] font-semibold outline-none">
                  {t('settings.approvalActions.pasteTitle', '粘贴修改数据的请求')}
                </h3>
                <p className="mt-1 text-[12.5px] text-muted-foreground">
                  {t(
                    'settings.approvalActions.pasteHint',
                    '在业务系统的接口文档或接口工具里选择“复制为 cURL”。没有的话，请向业务系统的开发人员索取。',
                  )}
                </p>
                <textarea
                  aria-label={t('settings.approvalActions.curl', 'cURL 请求')}
                  className="mt-3 min-h-36 w-full resize-y rounded-lg border border-border bg-paper px-3 py-2 font-mono text-[12px]"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="curl -X PATCH 'https://…'"
                  value={source}
                  onPaste={() => {
                    pasted.current = true
                  }}
                  onChange={(e) => {
                    readSource(e.target.value, pasted.current)
                    pasted.current = false
                  }}
                  onBlur={() => {
                    if (request) setSource(request.maskedSource)
                  }}
                />
                {importError ? (
                  <Notice tone="error">
                    {t(`settings.approvalActions.import.${importError.code}`, { detail: importError.detail })}
                  </Notice>
                ) : null}
                {request ? (
                  <>
                    <dl className="mt-4 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 border-t border-border-soft pt-3 text-[12.5px]">
                      <dt className="text-muted-foreground">{t('settings.approvalActions.system', '业务系统')}</dt>
                      <dd>
                        {matching.length ? (
                          <select
                            aria-label={t('settings.approvalActions.actionConn', '业务连接')}
                            className="h-8 w-full rounded-md border border-border bg-paper px-2"
                            value={connectionId}
                            onChange={(e) => chooseConnection(e.target.value, request)}
                          >
                            {matching.map((c) => (
                              <option key={c.id} value={c.id}>
                                {t('settings.approvalActions.useSaved', '{{name}}（沿用已保存的凭据）', { name: c.name })}
                              </option>
                            ))}
                            <option value={NEW_CONNECTION}>
                              {t('settings.approvalActions.useNew', '新建连接（使用这次的凭据）')}
                            </option>
                          </select>
                        ) : (
                          t('settings.approvalActions.willCreate', '{{host}}（将新建连接）', {
                            host: new URL(request.origin).host,
                          })
                        )}
                      </dd>
                      <dt className="text-muted-foreground">{t('settings.approvalActions.writeRequest', '修改接口')}</dt>
                      <dd className="break-all font-mono text-[11.5px]">
                        {request.method} {request.path}
                      </dd>
                      <dt className="text-muted-foreground">{t('settings.approvalActions.credential', '凭据')}</dt>
                      <dd>
                        {connectionId === NEW_CONNECTION
                          ? t('settings.approvalActions.credentialFound', '已识别 {{header}}，加密后只存云端', {
                              header: request.authHeader,
                            })
                          : t('settings.approvalActions.credentialUnused', '不使用这次粘贴的凭据')}
                      </dd>
                      <dt className="text-muted-foreground">{t('settings.approvalActions.fields', '字段')}</dt>
                      <dd>{request.fields.map((f) => labels[f.name]).join(' · ')}</dd>
                    </dl>
                    {connectionId === NEW_CONNECTION && request.authHeader.toLowerCase() === 'cookie' ? (
                      <Notice>
                        {t('settings.approvalActions.cookieWarning', '识别到的是登录 Cookie，通常很快会过期。建议改用专门的 API Key。')}
                      </Notice>
                    ) : null}
                    {request.droppedHeaders.length ? (
                      <Notice>
                        {t('settings.approvalActions.droppedHeaders', '这些请求头不会发送：{{names}}。如果业务系统必须要它们，这个接口暂时不能用。', {
                          names: request.droppedHeaders.join(', '),
                        })}
                      </Notice>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}

            {step === 2 ? (
              <>
                <h3 ref={heading} tabIndex={-1} className="text-[13px] font-semibold outline-none">
                  {t('settings.approvalActions.confirmTitle', '确认要改什么')}
                </h3>
                <p className="mt-1 text-[12.5px] text-muted-foreground">
                  {request
                    ? t('settings.approvalActions.confirmHint', '勾选每次申请都会变化的字段，其余字段固定使用示例里的值。')
                    : t('settings.approvalActions.confirmEditHint', '要增减字段或更换接口，请重新粘贴请求。')}
                </p>
                <Labelled label={t('settings.approvalActions.actionName', '动作名称')}>
                  <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
                </Labelled>
                <ul className="mt-4 divide-y divide-border-soft">
                  {(request
                    ? request.fields.map((f) => ({ name: f.name, sample: String(f.sample), fixable: canFix(f) }))
                    : params.map((p) => ({ name: p.name, sample: p.name, fixable: false }))
                  ).map((f) => (
                    <li key={f.name} className="grid grid-cols-[88px_minmax(0,1fr)_minmax(0,110px)] items-center gap-2 py-1.5">
                      <label className="flex items-center gap-1.5 text-[12px]">
                        <input
                          type="checkbox"
                          className="accent-foreground"
                          aria-label={t('settings.approvalActions.variableField', '每次填写{{name}}', { name: labels[f.name] || f.name })}
                          checked={!fixed.has(f.name)}
                          disabled={!f.fixable}
                          onChange={(e) => {
                            const next = new Set(fixed)
                            if (e.target.checked) next.delete(f.name)
                            else next.add(f.name)
                            setFixed(next)
                            resetTest()
                          }}
                        />
                        {fixed.has(f.name)
                          ? t('settings.approvalActions.fieldFixed', '固定')
                          : t('settings.approvalActions.fieldVariable', '每次填写')}
                      </label>
                      <Input
                        aria-label={t('settings.approvalActions.fieldLabel', '{{name}} 的显示名称', { name: f.name })}
                        value={labels[f.name] ?? ''}
                        maxLength={40}
                        onChange={(e) => setLabels({ ...labels, [f.name]: e.target.value })}
                      />
                      <span className="truncate font-mono text-[11px] text-muted-foreground" title={f.sample}>
                        {f.sample}
                      </span>
                    </li>
                  ))}
                </ul>
                <details className="mt-4 border-t border-border-soft pt-3">
                  <summary className="cursor-pointer text-[12.5px] text-ink-2">
                    {t('settings.approvalActions.advanced', '高级设置（通常不用改）')}
                  </summary>
                  <Labelled label={t('settings.approvalActions.readPath', '查询路径')}>
                    <Input
                      className="font-mono text-[12px]"
                      value={readPath}
                      onChange={(e) => {
                        setReadPath(e.target.value.trim())
                        resetTest()
                      }}
                    />
                  </Labelled>
                  <Labelled label={t('settings.approvalActions.actionCodeForSkill', '动作代码（供技能调用）')}>
                    <Input
                      className="font-mono text-[12px]"
                      value={code}
                      disabled={Boolean(editing) || actionStored}
                      onChange={(e) => setCode(e.target.value.trim())}
                    />
                  </Labelled>
                  {request && connectionId === NEW_CONNECTION ? (
                    <Labelled label={t('settings.approvalActions.connName', '连接名称')}>
                      <Input value={connectionName} maxLength={80} onChange={(e) => setConnectionName(e.target.value)} />
                    </Labelled>
                  ) : null}
                </details>
              </>
            ) : null}

            {step === 3 ? (
              <>
                <h3 ref={heading} tabIndex={-1} className="text-[13px] font-semibold outline-none">
                  {t('settings.approvalActions.rolesTitle', '选择角色并测试')}
                </h3>
                <p className="mt-1 text-[12.5px] text-muted-foreground">
                  {roles.length
                    ? t('settings.approvalActions.rolesHint', '角色来自“组织角色”。只有所选角色的成员可以操作。')
                    : t('settings.approvalActions.noRoles', '还没有可用的角色，请先到“组织角色”里创建。')}
                </p>
                <RolePicker
                  legend={t('settings.approvalActions.submitRoles', '谁能发起')}
                  roles={roles}
                  value={submitRoles}
                  onChange={setSubmitRoles}
                />
                <RolePicker
                  legend={t('settings.approvalActions.approveRoles', '谁能审批')}
                  roles={roles}
                  value={approveRoles}
                  onChange={setApproveRoles}
                />
                {selfApproval ? (
                  <Notice>
                    {t('settings.approvalActions.selfApproval', '有角色同时能发起和审批，这些成员可以批准自己的申请。')}
                  </Notice>
                ) : null}
                <div className="mt-5 border-t border-border-soft pt-4">
                  <p className="text-[13px] font-semibold">{t('settings.approvalActions.testRead', '测试查询')}</p>
                  <p className="text-[12.5px] text-muted-foreground">
                    {t('settings.approvalActions.testHint', '只读取当前值，不会修改业务数据。')}
                  </p>
                  {readParams.map((p) => (
                    <Labelled key={p.name} label={p.label}>
                      <Input
                        value={testValues[p.name] ?? ''}
                        onChange={(e) => {
                          setTestValues({ ...testValues, [p.name]: e.target.value })
                          resetTest()
                        }}
                      />
                    </Labelled>
                  ))}
                  {test?.state === 'done' || Object.keys(fieldPaths).length
                    ? Object.keys(readFields)
                        .filter((key) => key in fieldPaths || (test?.state === 'done' && test.result.missing.includes(key)))
                        .map((key) => (
                          <Labelled
                            key={key}
                            label={t('settings.approvalActions.fieldPath', '“{{name}}”在返回内容中的位置，例如 data.{{key}}', {
                              name: labelOf(key),
                              key,
                            })}
                          >
                            <Input
                              className="font-mono text-[12px]"
                              value={fieldPaths[key] ?? ''}
                              onChange={(e) => {
                                setFieldPaths({ ...fieldPaths, [key]: e.target.value })
                                resetTest()
                              }}
                            />
                          </Labelled>
                        ))
                    : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-3"
                    disabled={
                      saving ||
                      test?.state === 'running' ||
                      readParams.some((p) => !(testValues[p.name] ?? '').trim()) ||
                      Object.values(readFields).some((path) => !FIELD_PATH_RE.test(path))
                    }
                    onClick={() => void runTest()}
                  >
                    {test?.state === 'running' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                    {t('settings.approvalActions.testRead', '测试查询')}
                  </Button>
                  <div aria-live="polite">
                    {test?.state === 'failed' ? (
                      <Notice tone="error">
                        <p>{t('settings.approvalActions.testFailed', '没有查到数据。请检查编号、查询路径和凭据。')}</p>
                        <p className="mt-0.5 font-mono text-[11px]">{test.detail}</p>
                      </Notice>
                    ) : null}
                    {test?.state === 'done' && test.result.missing.length ? (
                      <Notice tone="error">
                        {t('settings.approvalActions.testMissing', '返回内容里无法确定这些字段：{{names}}。请填写它们的位置后重新测试。', {
                          names: test.result.missing.map(labelOf).join(', '),
                        })}
                      </Notice>
                    ) : null}
                    {test?.state === 'done' && !test.result.missing.length ? (
                      <Notice tone="success">
                        {t('settings.approvalActions.testPassed', '查询成功。请核对当前值是否正确。')}
                        <ul className="mt-1 font-mono text-[11px]">
                          {Object.keys(readFields).map((key) => (
                            <li key={key} className="break-words">
                              {labelOf(key)}: {test.result.values[key] == null ? '—' : String(test.result.values[key])}
                            </li>
                          ))}
                        </ul>
                      </Notice>
                    ) : null}
                  </div>
                </div>
                {saveError ? <Notice tone="error">{saveError}</Notice> : null}
              </>
            ) : null}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border-soft pt-3">
              <div>
                {step > 1 ? (
                  <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setStep((step - 1) as Step)}>
                    {step === 2 && !request
                      ? t('settings.approvalActions.pasteAgain', '重新粘贴请求')
                      : t('settings.approvalActions.back', '上一步')}
                  </Button>
                ) : null}
              </div>
              <div className="flex items-center gap-3">
                <span className="text-[12px] text-muted-foreground">{blocker}</span>
                <Button
                  type="button"
                  size="sm"
                  disabled={Boolean(blocker) || saving}
                  onClick={() => (step === 3 ? void save() : setStep((step + 1) as Step))}
                >
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  {step < 3
                    ? t('settings.approvalActions.next', '下一步')
                    : editing?.status === 'active'
                      ? t('settings.approvalActions.saveAction', '保存动作')
                      : t('settings.approvalActions.enable', '启用')}
                </Button>
              </div>
            </div>
          </SettingCard>

          <aside>
            <p className="mb-1.5 text-[12px] text-muted-foreground">
              {t('settings.approvalActions.previewTitle', '审批人会看到')}
            </p>
            {compiled ? (
              <SettingCard>
                <p className="mb-2 text-[13px] font-semibold">{name || t('settings.approvalActions.actionName', '动作名称')}</p>
                <ApprovalChangeList rows={previewRows} />
              </SettingCard>
            ) : (
              <p className="text-[12.5px] text-muted-foreground">
                {t('settings.approvalActions.previewEmpty', '识别请求后，这里会显示审批单。')}
              </p>
            )}
          </aside>
        </div>
      </div>
    </div>
  )
}
