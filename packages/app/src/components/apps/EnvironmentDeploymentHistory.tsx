import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getBackend } from '@/lib/backend/provider'
import type { AppTarget } from '@/lib/apps/environment-target'
import type { EnvironmentDeploymentAttempt, EnvironmentDeploymentPage } from '@/lib/backend/types'

function Evidence({ attempt }: { attempt: EnvironmentDeploymentAttempt }) {
  const { t } = useTranslation()
  return <>
    {attempt.gitCommitSha && <code title={attempt.gitCommitSha}>{attempt.gitCommitSha.slice(0, 10)}</code>}
    {attempt.artifactDigest && <span>{t('apps.deploymentHistory.artifact', '制品')} <code title={attempt.artifactDigest}>{attempt.artifactDigest.slice(0, 17)}</code></span>}
    {attempt.manifestDigest && <span>{t('apps.deploymentHistory.manifest', '清单')} <code title={attempt.manifestDigest}>{attempt.manifestDigest.slice(0, 17)}</code></span>}
  </>
}

function complete(attempt: EnvironmentDeploymentAttempt) {
  return !!(attempt.releaseId && attempt.gitCommitSha && attempt.artifactDigest && attempt.manifestDigest)
}

export function EnvironmentDeploymentHistory({ appId, appEnvironmentId }: AppTarget) {
  const { t } = useTranslation()
  const [page, setPage] = useState<EnvironmentDeploymentPage>()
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
      setHead(pin && pin.appId === appId && pin.appEnvironmentId === appEnvironmentId &&
        pin.bindingRevision === next.bindingRevision && pin.branch === next.branch &&
        git.branch === pin.branch && git.sha === pin.commitSha && /^[a-f0-9]{40}$/.test(pin.commitSha)
        ? pin.commitSha : undefined)
      setPage(previous => {
        if (!cursor || !previous) return next
        // Serving state may change between pages. Only the latest snapshot
        // determines what is live, including an explicit null after undeploy.
        return {...next, items:[...previous.items, ...next.items]}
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
      <span className="font-semibold text-foreground">{t('apps.deploymentHistory.title', '部署历史')}{page && ' · ' + page.name}</span>
      <button type="button" className="shrink-0 hover:text-foreground" disabled={loading} onClick={() => read()}>{t('apps.deploymentHistory.refresh', '刷新')}</button>
    </div>
    {failed && <p>{t('apps.deploymentHistory.error', '无法读取部署历史，请刷新或升级服务。')}</p>}
    {page && <>
      <p>{t('apps.deploymentHistory.head', '分支 HEAD')} · <code>{page.branch ?? '—'}</code> <code title={head}>{head?.slice(0, 10) ?? '—'}</code></p>
      {live ? <>
        <p className="flex flex-wrap gap-x-2">{t('apps.deploymentHistory.live', '在服提交')} <Evidence attempt={live}/></p>
        <p>{!head || !complete(live) ? incomplete : head === live.gitCommitSha
          ? t('apps.deploymentHistory.same', '提交相同') : t('apps.deploymentHistory.different', '提交不同')}</p>
      </> : <p>{t('apps.deploymentHistory.none', '暂无在服部署')}</p>}
      <ol className="divide-y divide-border-soft">
        {page.items.map(item => <li key={item.attemptId} className="flex flex-wrap gap-x-2 py-1.5">
          <code title={item.attemptId}>#{item.generation}</code>
          <span className="text-foreground">{labels[item.status]}</span>
          <time className="font-mono text-[11px]" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
          <code>{item.branch}</code>
          <Evidence attempt={item}/>
          {!complete(item) && <span>{incomplete}</span>}
        </li>)}
      </ol>
      {page.nextCursor && <button type="button" className="hover:text-foreground" disabled={loading}
        onClick={() => read(page.nextCursor!)}>{t('apps.deploymentHistory.more', '加载更多')}</button>}
    </>}
    {loading && <p>{t('apps.deploymentHistory.loading', '正在读取部署历史…')}</p>}
  </section>
}
