import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getBackend } from '@/lib/backend/provider'
import { appsCacheKey, rollbackKey, useAppsStore, type RollbackRequest } from '@/stores/apps-store'
import { EnvironmentRollbackDialog, RollbackBlocked, RollbackUnconfirmed } from './EnvironmentRollbackDialog'
import type { AppTarget } from '@/lib/apps/environment-target'
import type { EnvironmentDeploymentAttempt, EnvironmentDeploymentPage } from '@/lib/backend/types'

function Evidence({ attempt }: { attempt: EnvironmentDeploymentAttempt }) {
  const { t } = useTranslation()
  return <>
    {attempt.gitCommitSha && <code title={attempt.gitCommitSha}>{attempt.gitCommitSha.slice(0, 10)}</code>}
    {(attempt.artifactDigest || attempt.manifestDigest) && (
      <details className="min-w-0 text-[11px]">
        <summary className="cursor-pointer font-sans hover:text-foreground">{t('apps.deploymentHistory.details', '版本详情')}</summary>
        {attempt.artifactDigest && <div className="break-all">{t('apps.deploymentHistory.artifact', '制品')} <code>{attempt.artifactDigest}</code></div>}
        {attempt.manifestDigest && <div className="break-all">{t('apps.deploymentHistory.manifest', '清单')} <code>{attempt.manifestDigest}</code></div>}
      </details>
    )}
  </>
}

function complete(attempt: EnvironmentDeploymentAttempt) {
  return !!(attempt.releaseId && attempt.gitCommitSha && attempt.artifactDigest && attempt.manifestDigest)
}

type Props = AppTarget & {
  teamId: string
  appName: string
  canRollback: boolean
  onRefresh?: () => void
}

export function EnvironmentDeploymentHistory({ appId, appEnvironmentId, teamId, appName, canRollback, onRefresh }: Props) {
  const target = { appId, appEnvironmentId }
  const accountKey = appsCacheKey(teamId)
  const pending = useAppsStore(s => s.rollbacks?.[rollbackKey(accountKey, target)])
  const [dialog, setDialog] = useState<Pick<RollbackRequest, 'from' | 'to'> & { retry?: RollbackRequest }>()
  const { t } = useTranslation()
  const [page, setPage] = useState<EnvironmentDeploymentPage>()
  const [sameTree, setSameTree] = useState<boolean>()
  const [head, setHead] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [request, setRequest] = useState<{cursor?: string}>({})
  useEffect(() => {
    let stopped = false
    const load = async () => {
      const apps = getBackend().apps
      const {cursor} = request
      const [next, git] = await Promise.all([
        apps.listEnvironmentDeployments({appId, appEnvironmentId}, cursor),
        apps.getGitHead(appId, {appEnvironmentId}).catch(() => null),
      ])
      if (stopped) return
      const pin = git?.sourcePin
      const verifiedHead = pin && pin.appId === appId && pin.appEnvironmentId === appEnvironmentId &&
        pin.bindingRevision === next.bindingRevision && pin.branch === next.branch &&
        git.branch === pin.branch && git.sha === pin.commitSha && /^[a-f0-9]{40}$/.test(pin.commitSha)
        ? pin.commitSha : undefined
      setHead(verifiedHead)
      setSameTree(undefined)
      const serving = next.servingAttempt
      // A promotion deploys the sealed source, not the merge commit. Treat
      // request evidence as optional so readers still see history without it.
      if (verifiedHead && pin && /^[a-f0-9]{40}$/.test(pin.treeSha) &&
          next.appId === appId && next.appEnvironmentId === appEnvironmentId &&
          serving?.appEnvironmentId === appEnvironmentId && serving.serving && serving.status === 'succeeded' &&
          complete(serving) && serving.gitCommitSha !== verifiedHead) {
        void apps.listEnvironmentRequests({ appId, appEnvironmentId }).then(({ items }) => {
          if (stopped) return
          const match = items.find(row => row.appId === appId && row.appEnvironmentId === appEnvironmentId &&
            row.kind === 'promotion' && row.state === 'released' && row.releaseId === serving.releaseId &&
            row.snapshot.targetBranch === next.branch && row.snapshot.commitSha === serving.gitCommitSha &&
            row.snapshot.artifactDigest === serving.artifactDigest)
          const tree = match?.snapshot.treeSha
          if (tree && /^[a-f0-9]{40}$/.test(tree)) setSameTree(tree === pin.treeSha)
        }).catch(() => { /* Keep the commit-only comparison. */ })
      }
      setPage(previous => {
        if (!cursor || !previous) return next
        // Serving state may change between pages. Only the latest snapshot
        // determines what is live, including an explicit null after undeploy.
        const retained = previous.items.map(item => {
          if (next.servingAttempt && item.attemptId === next.servingAttempt.attemptId) return next.servingAttempt
          if (item.serving || previous.bindingRevision !== next.bindingRevision ||
              previous.servingAttempt?.attemptId !== next.servingAttempt?.attemptId) {
            // Old eligibility belongs to the earlier snapshot.
            return { ...item, serving: false, rollbackAvailable: undefined, unavailableReason: undefined }
          }
          return item
        })
        return { ...next, items: [...retained, ...next.items] }
      })
    }
    void load().catch(() => {
      if (!stopped) {
        setPage(undefined)
        setHead(undefined)
        setFailed(true)
      }
    }).finally(() => { if (!stopped) setLoading(false) })
    return () => { stopped = true }
  }, [appId, appEnvironmentId, request])

  function read(cursor?: string) {
    setFailed(false)
    setLoading(true)
    setRequest({cursor})
  }
  const live = page?.servingAttempt
  const incomplete = t('apps.deploymentHistory.incomplete', '无法完整比较')
  const labels = {
    pending: t('apps.deploymentHistory.pending', '等待中'),
    running: t('apps.deploymentHistory.running', '执行中'),
    succeeded: t('apps.deploymentHistory.succeeded', '成功'),
    failed: t('apps.deploymentHistory.failed', '失败'),
    cancelled: t('apps.deploymentHistory.cancelled', '已取消'),
  }
  return <section className="w-full min-w-0 space-y-1.5 break-words text-[12px] text-muted-foreground">
    <div className="flex items-center justify-between gap-2">
      <span className="font-semibold text-foreground">{t('apps.deploymentHistory.title', '发布记录')}{page && ' · ' + page.name}</span>
      <button type="button" className="shrink-0 hover:text-foreground" disabled={loading} onClick={() => { read(); onRefresh?.() }}>{t('apps.deploymentHistory.refresh', '刷新')}</button>
    </div>
    {failed && <p>{t('apps.deploymentHistory.error', '无法读取部署历史，请刷新或升级服务。')}</p>}
    {page && <>
      {canRollback && pending && !dialog && <p role="status">
        {pending.sending ? t('apps.rollback.sending', '正在提交回滚请求…') : <>
          <RollbackUnconfirmed retryBlocked={pending.retryBlocked} />
          <button type="button" className="ml-2 text-foreground underline" onClick={() =>
            setDialog({ from: pending.request.from, to: pending.request.to, retry: pending.request })}>
            {t('apps.rollback.review', '查看原请求')}
          </button>
        </>}
      </p>}
      {canRollback && dialog && <EnvironmentRollbackDialog {...dialog} retryBlocked={pending?.retryBlocked} target={target} teamId={teamId} accountKey={accountKey}
        appName={appName} environmentName={page.name} close={() => setDialog(undefined)}
        refreshed={() => { setDialog(undefined); read() }} />}
      <p>{t('apps.deploymentHistory.head', '分支最新提交')} · <code>{page.branch ?? '—'}</code> <code title={head}>{head?.slice(0, 10) ?? '—'}</code></p>
      {live ? <>
        <div className="flex flex-wrap items-center gap-x-2">{t('apps.deploymentHistory.live', '在服版本来源')} <code>#{live.generation}</code> <Evidence attempt={live}/></div>
        <p>{!head || !complete(live) ? incomplete : head === live.gitCommitSha
          ? t('apps.deploymentHistory.same', '提交相同')
          : sameTree === true ? t('apps.deploymentHistory.sameTree', '分支源码与在服版本一致')
          : sameTree === false ? t('apps.deploymentHistory.changedTree', '分支源码与在服版本不同')
          : t('apps.deploymentHistory.different', '提交编号不同，无法确认源码是否一致')}</p>
      </> : <p>{t('apps.deploymentHistory.none', '暂无在服部署')}</p>}
      <ol className="ml-1 mt-3 border-l border-border">
        {page.items.map(item => <li key={item.attemptId} aria-current={item.serving || undefined}
          className="relative flex flex-wrap items-center gap-x-2 gap-y-1 pb-4 pl-3 last:pb-0">
          <span aria-hidden="true" className={'absolute -left-1 top-1.5 size-2 rounded-full border ' +
            (item.serving ? 'border-foreground bg-foreground' : 'border-muted-foreground bg-paper')} />
          <code className="font-semibold text-foreground" title={item.attemptId}>#{item.generation}</code>
          <span className="text-foreground">{labels[item.status]}</span>
          {item.serving && <span className="rounded bg-panel px-1 text-[11px] text-ink-2">{t('apps.environments.serving', '在服')}</span>}
          <time className="font-mono text-[11px]" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString(undefined, {
            month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
          })}</time>
          <div className="flex w-full flex-wrap gap-x-2 break-all font-mono text-[11px]">
            <span>{item.branch}</span>
            <Evidence attempt={item}/>
          </div>
          {!complete(item) && <span>{incomplete}</span>}
          {item.status === 'succeeded' && !item.serving && <>
            {canRollback && live && item.rollbackAvailable === true && !item.unavailableReason && !pending &&
              <button type="button" disabled={loading} className="rounded-[7px] border border-border bg-paper px-2 py-1 text-ink-2 hover:bg-panel"
                onClick={() => setDialog({ from: live, to: item })}>{t('apps.rollback.action', '回滚到此版本')}</button>}
            {item.rollbackAvailable === false && item.unavailableReason &&
              <RollbackBlocked reasons={[item.unavailableReason]} />}
          </>}
        </li>)}
      </ol>
      {page.nextCursor && <button type="button" className="hover:text-foreground" disabled={loading}
        onClick={() => read(page.nextCursor!)}>{t('apps.deploymentHistory.more', '加载更多')}</button>}
    </>}
    {loading && <p>{t('apps.deploymentHistory.loading', '正在读取部署历史…')}</p>}
  </section>
}
