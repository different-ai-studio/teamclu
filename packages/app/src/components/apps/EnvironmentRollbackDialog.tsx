import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { getBackend } from '@/lib/backend/provider'
import type { EnvironmentRollbackPreview } from '@/lib/backend/types'
import type { AppTarget } from '@/lib/apps/environment-target'
import { appsCacheKey, useAppsStore, type RollbackRequest } from '@/stores/apps-store'
import { usePanelActive } from './use-panel-target'

export function RollbackBlocked({ reasons }: { reasons: string[] }) {
  const { t } = useTranslation()
  const explain = (code: string) => {
    switch (code) {
      case 'version_unavailable': return t('apps.rollback.unavailable', '版本已清理或不可用。')
      case 'not_written': return t('apps.rollback.notWritten', '原回滚请求已结束，未切换版本。请刷新发布记录。')
      case 'admin_required': return t('apps.rollback.admin', '仅环境管理员可以回滚。')
      case 'protected_environment': return t('apps.rollback.protected', '受保护环境不支持直接回滚。')
      case 'busy': return t('apps.rollback.busy', '该环境有操作正在进行。')
      case 'ledger_changed': return t('apps.rollback.ledger', '数据库迁移记录已变化。')
      case 'ledger_unreadable': return t('apps.rollback.unreadable', '无法核实数据库迁移记录。')
      case 'credentials_changed': return t('apps.rollback.credentials', '凭据已变化。')
      case 'config_changed': return t('apps.rollback.config', '运行配置或环境变量已变化。')
      case 'binding_changed': return t('apps.rollback.binding', '环境绑定已变化。')
      case 'key_changed': return t('apps.rollback.key', '校验密钥已变化。')
      case 'serving':
      case 'alias_changed': return t('apps.rollback.changed', '在服版本已变化，请刷新发布记录。')
      default: return t('apps.rollback.unverified', '无法确认此版本可安全回滚。')
    }
  }
  return <span>{[...new Set(reasons.map(explain))].join(' ')} {t('apps.rollback.agent', '请让智能体协助恢复。')}</span>
}

export function RollbackUnconfirmed({ retryBlocked }: { retryBlocked?: boolean }) {
  const { t } = useTranslation()
  return retryBlocked
    ? t('apps.rollback.retryBlocked', '本次重试受阻，原回滚结果尚未确认。请检查登录状态和环境权限后重试原请求。')
    : t('apps.rollback.unknown', '回滚结果尚未确认。请仅重试原请求。')
}

type Props = Pick<RollbackRequest, 'from' | 'to'> & {
  target: AppTarget
  appName: string
  environmentName: string
  teamId: string
  accountKey: string
  retryBlocked?: boolean
  retry?: RollbackRequest
  close: () => void
  refreshed: () => void
}

export function EnvironmentRollbackDialog({ target, teamId, accountKey, appName, environmentName, from, to, retry, retryBlocked, close, refreshed }: Props) {
  const { t } = useTranslation()
  const active = usePanelActive()
  const submit = useAppsStore(state => state.submitRollback)
  const sending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState(retry?.confirmation.reason ?? '')
  const [unknown, setUnknown] = useState(retry)
  const [preview, setPreview] = useState<EnvironmentRollbackPreview>()
  const [blocked, setBlocked] = useState<string[]>()
  const [revision, setRevision] = useState(0)
  const { appId, appEnvironmentId } = target
  useEffect(() => {
    if (retry && !revision) return
    let cancelled = false
    const current = () => !cancelled && appsCacheKey(teamId) === accountKey
    void getBackend().apps.previewEnvironmentRollback({ appId, appEnvironmentId }, to.attemptId).then(result => {
      if (!current()) return
      if (result.expectedServingId !== from.attemptId) setBlocked(['serving'])
      else if (!result.allowed || result.reasonCodes.length) setBlocked(result.reasonCodes)
      else setPreview(result)
    }).catch(() => { if (current()) setBlocked(['missing_evidence']) })
    return () => { cancelled = true }
  }, [appId, appEnvironmentId, teamId, accountKey, from.attemptId, to.attemptId, revision, retry])

  const valid = !!reason.trim() && reason.length <= 500 && !/\p{Cc}/u.test(reason)
  const confirm = async () => {
    if (sending.current || !active.current || blocked || !valid || (!unknown && !preview)) return
    const request = unknown ?? {
      from, to,
      confirmation: {
        deploymentId: to.attemptId, reason: reason.trim(), requestId: crypto.randomUUID(),
        expectedGeneration: preview!.expectedGeneration, expectedServingId: preview!.expectedServingId,
        previewDigest: preview!.previewDigest,
      },
    }
    sending.current = true
    setBusy(true)
    const outcome = await submit(teamId, accountKey, target, request)
    if (!active.current) return
    sending.current = false
    setBusy(false)
    if (outcome === 'success') return refreshed()
    if (outcome === 'unknown') return setUnknown(request)
    setUnknown(undefined)
    setPreview(undefined)
    if (outcome === 'not_written') setBlocked(['not_written'])
    else if (outcome === 'conflict') setRevision(value => value + 1)
    else setBlocked(['missing_evidence'])
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent showCloseButton={!busy} className="max-h-[90vh] overflow-auto rounded-[14px] bg-paper text-[13px]">
      <DialogHeader>
        <DialogTitle>{t('apps.rollback.action', '回滚到此版本')}</DialogTitle>
        <DialogDescription className="break-all">{appName} · {environmentName}</DialogDescription>
      </DialogHeader>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg bg-panel p-3">
        <dt>{t('apps.rollback.from', '当前版本')}</dt>
        <dd className="font-mono" title={from.gitCommitSha ?? undefined}>#{from.generation} · {from.gitCommitSha?.slice(0, 10) ?? '—'}</dd>
        <dt>{t('apps.rollback.to', '目标版本')}</dt>
        <dd className="font-mono" title={to.gitCommitSha ?? undefined}>#{to.generation} · {to.gitCommitSha?.slice(0, 10) ?? '—'}</dd>
      </dl>
      <p className="leading-relaxed text-ink-2">{t('apps.rollback.impact', '原网址将切换到目标版本，期间可能短暂中断。数据库、文件、Git 和外部系统不会恢复。')}</p>
      {unknown ? <p role="alert"><RollbackUnconfirmed retryBlocked={retryBlocked} /></p>
        : blocked ? <p role="alert"><RollbackBlocked reasons={blocked} /></p>
          : !preview ? <p role="status">{t('common.loading')}</p>
            : revision > 0 && <p role="status">{t('apps.rollback.conflict', '预览已更新，请重新核对后确认。')}</p>}
      {(preview || unknown) && <label className="grid gap-1.5">
        {t('apps.rollback.reason', '回滚原因')}
        <input className="rounded-lg border border-border bg-background px-3 py-2" disabled={busy || !!unknown}
          required maxLength={500} value={reason} onChange={event => setReason(event.target.value)} />
      </label>}
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={close}>{t('common.close')}</Button>
        {(preview || unknown) && <Button disabled={!valid || busy} onClick={() => void confirm()}>
          {busy ? t('common.loading') : unknown ? t('apps.rollback.retry', '重试原请求') : t('apps.rollback.confirm', '确认回滚')}
        </Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
