/**
 * useChannelConfig - Generic hook that wraps common channel store patterns.
 * Reduces boilerplate in each channel component for:
 * - Local config state synced with store
 * - Gateway status polling when connected
 * - Start/stop/restart gateway logic
 * - Save with hasChanges tracking
 */
import * as React from 'react'
import { toast } from 'sonner'
import { describeChannelError } from '@/stores/channels/describe-error'
import i18n from '@/lib/i18n'

interface GatewayStatusLike {
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  errorMessage?: string
}

interface UseChannelConfigOptions<TConfig> {
  /** Current config from the store (may be null if not loaded) */
  storeConfig: TConfig | null
  /** Default config value */
  defaultConfig: TConfig
  /** Gateway status object from the store */
  gatewayStatus: GatewayStatusLike
  /** Whether the store is in a loading state */
  isLoading: boolean
  /** Whether there are unsaved changes that need a restart */
  hasChanges: boolean
  /** Set the hasChanges flag in the store */
  setHasChanges: (v: boolean) => void
  /** Save config to the store/backend */
  saveConfig: (config: TConfig) => Promise<void>
  /** Start the gateway */
  startGateway: () => Promise<void>
  /** Stop the gateway */
  stopGateway: () => Promise<void>
  /** Refresh gateway status (called on interval when connected) */
  refreshStatus: () => void
  /** Optional: toggle enabled state (some channels have a quick toggle) */
  toggleEnabled?: (enabled: boolean, config: TConfig) => void
  /** Fold inherited workspace/model into the payload at save time. */
  prepareConfig?: (config: TConfig) => TConfig
}

interface UseChannelConfigResult<TConfig> {
  /** Local config state (editable copy) */
  localConfig: TConfig
  /** Update fields on the local config. A function reads the latest copy. */
  updateLocalConfig: (updates: Partial<TConfig> | ((prev: TConfig) => Partial<TConfig>)) => void
  /** Whether the gateway is currently connecting */
  isConnecting: boolean
  /** Whether the gateway is running (connected or connecting) */
  isRunning: boolean
  /** Whether a save started from `handleSave` is still in flight */
  isSaving: boolean
  /** Save config to the backend */
  handleSave: () => Promise<void>
  /** Start or stop the gateway */
  handleStartStop: () => Promise<void>
  /** Restart: stop, save, start */
  handleRestart: () => Promise<void>
}

export function useChannelConfig<TConfig extends object>(
  options: UseChannelConfigOptions<TConfig>
): UseChannelConfigResult<TConfig> {
  const {
    storeConfig,
    defaultConfig,
    gatewayStatus,
    setHasChanges,
    saveConfig,
    startGateway,
    stopGateway,
    refreshStatus,
    prepareConfig,
  } = options

  const [localConfig, setLocalConfig] = React.useState<TConfig>(defaultConfig)
  const [isSaving, setIsSaving] = React.useState(false)

  // Sync local config with store
  React.useEffect(() => {
    if (storeConfig) {
      setLocalConfig(storeConfig)
    }
  }, [storeConfig])

  // Refresh status periodically when connected
  React.useEffect(() => {
    if (gatewayStatus.status === 'connected' || gatewayStatus.status === 'connecting') {
      const interval = setInterval(refreshStatus, 5000)
      return () => clearInterval(interval)
    }
  }, [gatewayStatus.status, refreshStatus])

  const isConnecting = gatewayStatus.status === 'connecting'
  const isRunning = gatewayStatus.status === 'connected' || isConnecting

  const updateLocalConfig = React.useCallback((updates: Partial<TConfig> | ((prev: TConfig) => Partial<TConfig>)) => {
    setLocalConfig(prev => {
      const patch = typeof updates === 'function' ? updates(prev) : updates
      return { ...prev, ...patch }
    })
  }, [])

  const preparedConfig = React.useCallback(
    () => (prepareConfig ? prepareConfig(localConfig) : localConfig),
    [localConfig, prepareConfig],
  )

  // Saving used to be entirely silent: no toast on success, and the failure
  // toast could not fire because the stores swallowed their own errors. The
  // button just sat there either way, so "did that work?" had no answer.
  const handleSave = React.useCallback(async () => {
    setIsSaving(true)
    const config = preparedConfig()
    setLocalConfig(config)
    try {
      await saveConfig(config)
      if (isRunning) {
        setHasChanges(true)
      }
      toast.success(i18n.t('settings.channels.saveSuccess', 'Changes saved'))
    } catch (err) {
      toast.error(i18n.t('settings.channels.saveError', 'Failed to save changes'), {
        description: err instanceof Error ? describeChannelError(err) : undefined,
      })
    } finally {
      setIsSaving(false)
    }
  }, [preparedConfig, isRunning, saveConfig, setHasChanges])

  const handleStartStop = React.useCallback(async () => {
    try {
      if (gatewayStatus.status === 'connected' || gatewayStatus.status === 'connecting') {
        await stopGateway()
      } else {
        const config = preparedConfig()
        setLocalConfig(config)
        await saveConfig(config)
        await startGateway()
      }
    } catch {
      // Error is handled by the store
    }
  }, [gatewayStatus.status, preparedConfig, saveConfig, startGateway, stopGateway])

  const handleRestart = React.useCallback(async () => {
    const config = preparedConfig()
    setLocalConfig(config)
    await stopGateway()
    await saveConfig(config)
    await startGateway()
    setHasChanges(false)
  }, [preparedConfig, saveConfig, startGateway, stopGateway, setHasChanges])

  return {
    localConfig,
    updateLocalConfig,
    isConnecting,
    isRunning,
    isSaving,
    handleSave,
    handleStartStop,
    handleRestart,
  }
}
