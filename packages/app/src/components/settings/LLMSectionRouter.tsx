import * as React from 'react'
import { PiLLMSection } from './PiLLMSection'
import { AgentModelDefaults } from './llm/AgentModelDefaults'
import { RuntimeSelectorCard } from './llm/RuntimeSelectorCard'
import { AcpRuntimeSection } from './llm/AcpRuntimeSection'
import {
  getAcpRuntimeStatus,
  type AcpRuntimeStatus,
} from '@/lib/daemon/daemon-acp-runtime'
import { encodeWorkspaceId } from '@/lib/daemon/daemon-local-client'
import { useEffectiveWorkspacePath } from '@/lib/workspace/effective-workspace'
import { ensureLocalDaemonCatalog } from '@/stores/local-daemon-catalog-store'
import { isTauri } from '@/lib/utils'

/**
 * The LLM settings pane.
 *
 * Supports switching the local daemon between the managed `pi` runtime and a
 * generic ACP v1 stdio runtime (Antigravity, Claude Code, Codex, Cursor, or
 * custom). Defaults live above the runtime-specific panel and read from the
 * active backend's live catalog.
 */
export function LLMSection() {
  const workspacePath = useEffectiveWorkspacePath()
  const workspaceId = React.useMemo(
    () => (workspacePath ? encodeWorkspaceId(workspacePath) : null),
    [workspacePath],
  )

  const [status, setStatus] = React.useState<AcpRuntimeStatus | null>(null)
  const [loading, setLoading] = React.useState<boolean>(isTauri())
  const [refreshing, setRefreshing] = React.useState<boolean>(false)
  const [reloadKey, setReloadKey] = React.useState<number>(0)

  const loadStatus = React.useCallback(
    async (refresh = false) => {
      if (!isTauri()) {
        setLoading(false)
        return
      }
      if (refresh) setRefreshing(true)
      try {
        const next = await getAcpRuntimeStatus(workspaceId, { refresh })
        setStatus(next)
      } catch {
        // Older daemons without `/v1/acp/status` run pi; keep default fallback.
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [workspaceId],
  )

  React.useEffect(() => {
    void loadStatus(false)
  }, [loadStatus])

  const handleRuntimeApplied = React.useCallback(async () => {
    await loadStatus(true)
    if (workspacePath) {
      void ensureLocalDaemonCatalog(workspacePath, undefined, { force: true })
    }
    setReloadKey((k) => k + 1)
  }, [loadStatus, workspacePath])

  const handleRefreshAcp = React.useCallback(() => {
    void (async () => {
      await loadStatus(true)
      if (workspacePath) {
        void ensureLocalDaemonCatalog(workspacePath, undefined, { force: true })
      }
      setReloadKey((k) => k + 1)
    })()
  }, [loadStatus, workspacePath])

  const activeRuntime = status?.activeRuntime ?? 'pi'

  return (
    <>
      <RuntimeSelectorCard
        status={status}
        loading={loading}
        onApplied={handleRuntimeApplied}
      />
      <AgentModelDefaults key={reloadKey} />
      {activeRuntime === 'acp' && status ? (
        <AcpRuntimeSection
          status={status}
          refreshing={refreshing}
          onRefresh={handleRefreshAcp}
        />
      ) : (
        <PiLLMSection />
      )}
    </>
  )
}
