import { create } from 'zustand'
import { toast } from 'sonner'
import { invoke } from '@tauri-apps/api/core'
import { useRuntimeStateStore } from '@/stores/runtime-state-store'
import {
  putDaemonDeviceProviderAuth,
  deleteDaemonDeviceProviderAuth,
  getDeviceProviders,
  getDaemonDeviceProviderAuthMethods,
  type DaemonProviderInfo,
} from '@/lib/daemon/daemon-local-client'
import {
  fallbackProviderAuthMethods,
  mergeProviderAuthMethods,
} from '@/lib/daemon/daemon-provider-auth'
import {
  providerApiKeyName,
} from '@/lib/agent/provider-ids'
import { teamProviderModelDisplayName } from '@/lib/agent/team-model-label'
import { TEAM_SHARED_PROVIDER_ID } from '@/lib/agent/team-provider'

const DEFAULT_CONNECTABLE_PROVIDERS: ProviderEntry[] = [
  { id: 'openai', name: 'OpenAI', configured: false },
]

function daemonProvidersToConfigured(
  daemonProviders: DaemonProviderInfo[],
  disconnectedIds: Set<string>,
): { configuredProviders: ConfiguredProvider[]; providers: ProviderEntry[] } {
  const configuredProviders: ConfiguredProvider[] = daemonProviders
    .filter((p) => p.authenticated && !disconnectedIds.has(p.id))
    .map((p) => ({
      id: p.id,
      name: p.display_name,
      models: p.models.map((modelId) => ({
        id: modelId,
        name:
          p.id === TEAM_SHARED_PROVIDER_ID
            ? teamProviderModelDisplayName(modelId, modelId)
            : modelId,
      })),
    }))

  const providers: ProviderEntry[] = daemonProviders.map((p) => ({
    id: p.id,
    name: p.display_name,
    configured: p.authenticated && !disconnectedIds.has(p.id),
  }))

  providers.sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  return { configuredProviders, providers }
}

async function persistProviderApiKeyBestEffort(
  providerId: string,
  apiKey: string,
  description: string,
): Promise<void> {
  const isRef = /^\$\{?.+\}?$/.test(apiKey)
  if (!apiKey || isRef) return
  try {
    await invoke('env_catalog_set', {
      scope: 'personal',
      key: providerApiKeyName(providerId),
      value: apiKey,
      description,
    })
  } catch (err) {
    console.warn('[LLM] env_catalog_set failed; continuing with direct provider auth', err)
  }
}


/**
 * Union the daemon snapshot with models observed on live runtimes.
 *
 * The team provider is the exception: its model list is owned by the cloud and
 * materialized into `providers.json` by the daemon, so the daemon snapshot is the
 * only authority on *membership*. Runtime state arrives over a retained MQTT
 * topic, which replays the model list a runtime was spawned with — unioning that
 * in would resurrect models the team has since dropped, and no refresh could
 * ever clear them. So runtime state may only refine team model display names,
 * never add or keep members.
 *
 * `teamListAuthoritative` is false when the daemon did not answer: with no
 * snapshot to trust we fall back to the union rather than blanking the picker.
 */
function mergeConfiguredProviders(
  configuredProviders: ConfiguredProvider[],
  runtimeProviders: ConfiguredProvider[],
  options: { teamListAuthoritative: boolean } = { teamListAuthoritative: false },
): ConfiguredProvider[] {
  const merged = new Map<string, ConfiguredProvider>()
  const ownsTeamList =
    options.teamListAuthoritative &&
    configuredProviders.some((provider) => provider.id === TEAM_SHARED_PROVIDER_ID)

  for (const [index, provider] of [...configuredProviders, ...runtimeProviders].entries()) {
    const fromRuntime = index >= configuredProviders.length
    const isTeam = provider.id === TEAM_SHARED_PROVIDER_ID

    if (fromRuntime && isTeam && ownsTeamList) {
      const existing = merged.get(provider.id)!
      for (const model of provider.models) {
        const target = existing.models.find((existingModel) => existingModel.id === model.id)
        if (target) {
          const runtimeName = model.name?.trim() || target.name
          target.name = teamProviderModelDisplayName(model.id, runtimeName)
        }
      }
      continue
    }

    const existing = merged.get(provider.id)
    if (!existing) {
      merged.set(provider.id, {
        id: provider.id,
        name: provider.name,
        models: [...provider.models],
      })
      continue
    }
    for (const model of provider.models) {
      if (!existing.models.some((existingModel) => existingModel.id === model.id)) {
        existing.models.push(model)
      }
    }
  }

  return Array.from(merged.values())
}

function mergeProviderEntries(
  providers: ProviderEntry[],
  configuredProviders: ConfiguredProvider[],
): ProviderEntry[] {
  const byProvider = new Map(
    [...DEFAULT_CONNECTABLE_PROVIDERS, ...providers].map((provider) => [
      provider.id,
      { ...provider },
    ]),
  )

  for (const provider of configuredProviders) {
    const existing = byProvider.get(provider.id)
    if (existing) {
      existing.configured = true
      if (!existing.name) existing.name = provider.name
    } else {
      byProvider.set(provider.id, {
        id: provider.id,
        name: provider.name,
        configured: true,
      })
    }
  }

  return Array.from(byProvider.values()).sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

const daemonProvidersInflight = new Map<string, Promise<DaemonProviderInfo[] | null>>()

/**
 * Last successful daemon answer per scope. Not a TTL cache — every explicit
 * refresh still goes to the daemon. It exists so a change in what live runtimes
 * advertise can be re-merged locally (`syncRuntimeModels`) instead of costing a
 * `GET …/providers` round-trip each time an agent's retained state lands.
 */
const lastDaemonProviders = new Map<string, DaemonProviderInfo[]>()

function providerDisplayName(providerId: string): string {
  switch (providerId.toLowerCase()) {
    case 'openai':
      return 'OpenAI'
    case 'opencode':
      return 'OpenCode'
    default:
      return providerId
        .split(/[-_\s]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ') || providerId
  }
}

function splitRuntimeModelId(runtimeModelId: string): [string, string] {
  const trimmed = runtimeModelId.trim()
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    return [trimmed.slice(0, slash), trimmed.slice(slash + 1)]
  }
  // pi is the only runtime (ADR-0014); a bare model id is a pi model.
  return ['pi', trimmed]
}

function runtimeModelsToConfigured(disconnectedIds: Set<string>): ConfiguredProvider[] {
  const byProvider = new Map<string, ConfiguredProvider>()
  const entries = Object.values(useRuntimeStateStore.getState().byRuntimeId)

  for (const entry of entries) {
    for (const runtimeModel of entry.info.availableModels) {
      const modelRef = runtimeModel.id?.trim()
      if (!modelRef) continue

      const [providerId, modelId] = splitRuntimeModelId(modelRef)
      if (!providerId || !modelId || disconnectedIds.has(providerId)) continue

      let provider = byProvider.get(providerId)
      if (!provider) {
        provider = {
          id: providerId,
          name: providerDisplayName(providerId),
          models: [],
        }
        byProvider.set(providerId, provider)
      }
      if (!provider.models.some((model) => model.id === modelId)) {
        const rawName = runtimeModel.displayName?.trim() || modelId
        provider.models.push({
          id: modelId,
          name:
            providerId === TEAM_SHARED_PROVIDER_ID
              ? teamProviderModelDisplayName(modelId, rawName)
              : rawName,
        })
      }
    }
  }

  return Array.from(byProvider.values())
}

/** Provider credentials are the machine's, never a workspace's (ADR-0017). */
const DEVICE_SCOPE = 'device'

async function loadDeviceProviders(): Promise<DaemonProviderInfo[] | null> {
  const existing = daemonProvidersInflight.get(DEVICE_SCOPE)
  if (existing) return existing
  const request = getDeviceProviders()
    .then((providers) => {
      if (providers) lastDaemonProviders.set(DEVICE_SCOPE, providers)
      return providers
    })
    .finally(() => {
      daemonProvidersInflight.delete(DEVICE_SCOPE)
    })
  daemonProvidersInflight.set(DEVICE_SCOPE, request)
  return request
}

/**
 * Minimum gap between daemon re-reads triggered by runtime model changes.
 * Runtime state arrives on retained MQTT topics for every agent in the team, so
 * on a busy team the observed model set can flap as agents come and go; the
 * local re-merge is immediate, the daemon read is coalesced to this cadence.
 */
export const RUNTIME_MODELS_REFETCH_MIN_MS = 60_000

let lastRuntimeTriggeredFetchAt = 0
let runtimeRefetchTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Signature of the model set live runtimes advertise — the only runtime input
 * `runtimeModelsToConfigured` reads. Runtime ids, current-model picks and agent
 * presence are deliberately left out: none of them changes the merged catalog,
 * and keying on them re-read `/providers` every time any agent's state landed
 * (93 reads in 43 minutes on one busy desktop).
 */
export function runtimeModelSetSignature(
  byRuntimeId: Record<string, { info: { availableModels: Array<{ id?: string; displayName?: string }> } }>,
): string {
  const pairs = new Set<string>()
  for (const entry of Object.values(byRuntimeId)) {
    for (const model of entry.info.availableModels) {
      const id = model.id?.trim()
      if (!id) continue
      pairs.add(`${id}\u0000${model.displayName?.trim() ?? ''}`)
    }
  }
  return Array.from(pairs).sort().join('\u0001')
}

/** Test seam — forget cached daemon answers and pending runtime refetches. */
export function resetProviderStoreCachesForTests(): void {
  daemonProvidersInflight.clear()
  lastDaemonProviders.clear()
  lastRuntimeTriggeredFetchAt = 0
  if (runtimeRefetchTimer) clearTimeout(runtimeRefetchTimer)
  runtimeRefetchTimer = null
}

async function loadDaemonProviderSnapshot(
  disconnectedIds: Set<string>,
): Promise<{
  configuredProviders: ConfiguredProvider[]
  providers: ProviderEntry[]
} | null> {
  const daemonProviders = await loadDeviceProviders()
  const snapshot = daemonProvidersToConfigured(daemonProviders ?? [], disconnectedIds)
  const configuredProviders = mergeConfiguredProviders(
    snapshot.configuredProviders,
    runtimeModelsToConfigured(disconnectedIds),
    { teamListAuthoritative: daemonProviders !== null },
  )
  return {
    configuredProviders,
    providers: mergeProviderEntries(snapshot.providers, configuredProviders),
  }
}

export interface ProviderAuthMethod {
  type: 'oauth' | 'api'
  label: string
  prompts?: unknown[]
}

// A model option available for selection in the ChatPanel
interface ModelOption {
  id: string
  name: string
  provider: string
}

// Provider entry for the Settings provider list
interface ProviderEntry {
  id: string
  name: string
  configured: boolean // true if in the `connected` list
}

// Configured provider with full model info (from GET /config/providers)
interface ConfiguredProvider {
  id: string
  name: string
  models: Array<{ id: string; name: string }>
}

function flattenConfiguredProviders(configuredProviders: ConfiguredProvider[]): ModelOption[] {
  return configuredProviders.flatMap((provider) =>
    provider.models.map((model) => ({
      id: model.id,
      name:
        provider.id === TEAM_SHARED_PROVIDER_ID
          ? teamProviderModelDisplayName(model.id, model.name)
          : model.name,
      provider: provider.id,
    })),
  )
}

interface ProviderState {
  // All available providers (from GET /provider), with configured status
  providers: ProviderEntry[]
  providersLoading: boolean

  // Configured providers with model details (from GET /config/providers)
  configuredProviders: ConfiguredProvider[]
  configuredProvidersLoading: boolean

  // Flattened model list built from configuredProviders
  models: ModelOption[]

  // Auth methods per provider (from GET /provider/auth)
  authMethods: Record<string, ProviderAuthMethod[]>

  // Provider IDs disconnected in the current session. The agent runtime reports
  // custom providers (defined in the legacy workspace config) as "connected"
  // even after auth is removed, so we track them here and filter during refreshes.
  _disconnectedIds: Set<string>

  // Actions
  refreshAuthMethods: () => Promise<void>
  refreshProviders: () => Promise<void>
  refreshConfiguredProviders: () => Promise<void>
  /**
   * React to a change in the models live runtimes advertise: re-merge locally
   * right away from the last daemon answer, and re-read the daemon at most once
   * per `RUNTIME_MODELS_REFETCH_MIN_MS` (the team list may have changed too).
   */
  syncRuntimeModels: () => Promise<void>
  connectProvider: (providerId: string, apiKey: string) => Promise<boolean>
  disconnectProvider: (providerId: string) => Promise<boolean>
  initAll: () => Promise<void>
}

export const useProviderStore = create<ProviderState>((set, get) => ({
  // Initial state
  authMethods: {},
  providers: [],
  providersLoading: false,
  configuredProviders: [],
  configuredProvidersLoading: false,
  models: [],
  _disconnectedIds: new Set<string>(),

  refreshAuthMethods: async () => {
    // Device-level (#742's reasoning, extended to OAuth): auth methods are a
    // property of what's connected to this machine, not of a workspace, so
    // this must work before any project directory has been resolved.
    try {
      const methods = await getDaemonDeviceProviderAuthMethods()
      if (methods) {
        set({
          authMethods: mergeProviderAuthMethods(
            methods as Record<string, ProviderAuthMethod[]>,
          ),
        })
        return
      }
    } catch (err) {
      console.error('Failed to load auth methods from daemon:', err)
    }
    set({ authMethods: fallbackProviderAuthMethods() })
  },

  refreshProviders: async () => {
    set({ providersLoading: true })
    try {
      const snapshot = await loadDaemonProviderSnapshot(get()._disconnectedIds)
      if (!snapshot) {
        set({ providersLoading: false })
        return
      }
      set({ providers: snapshot.providers, providersLoading: false })
    } catch (err) {
      console.error('Failed to load providers:', err)
      set({ providersLoading: false })
    }
  },

  refreshConfiguredProviders: async () => {
    set({ configuredProvidersLoading: true })
    try {
      const snapshot = await loadDaemonProviderSnapshot(get()._disconnectedIds)
      if (!snapshot) {
        set({ configuredProvidersLoading: false })
        return
      }
      set({
        configuredProviders: snapshot.configuredProviders,
        models: flattenConfiguredProviders(snapshot.configuredProviders),
        configuredProvidersLoading: false,
      })
    } catch (err) {
      console.error('Failed to load configured providers:', err)
      set({ configuredProvidersLoading: false })
    }
  },

  connectProvider: async (providerId: string, apiKey: string) => {
    // #742: provider credentials are device-level, so a workspace is no longer
    // required to configure one. First-run onboarding connects a provider
    // before any project directory has been resolved.
    const trimmedKey = apiKey.trim()
    if (!trimmedKey) return false
    try {
      await persistProviderApiKeyBestEffort(
        providerId,
        trimmedKey,
        `API key for provider ${providerId}`,
      )
      // The daemon stores the literal apiKey in providers.json; it does not
      // resolve desktop ${ref} placeholders from the personal secret store.
      await putDaemonDeviceProviderAuth(providerId, { api_key: trimmedKey })
      set((state) => {
        const newDisconnected = new Set(state._disconnectedIds)
        newDisconnected.delete(providerId)
        return { _disconnectedIds: newDisconnected }
      })
      // The daemon refreshes its runtime hosts itself on a device-level write.
      await Promise.all([get().refreshProviders(), get().refreshConfiguredProviders()])
      return true
    } catch (err) {
      console.error('[LLM connect] Failed to connect provider:', err)
      toast.error('Failed to connect provider', {
        description: err instanceof Error ? err.message : 'Unknown error',
      })
      return false
    }
  },

  disconnectProvider: async (providerId: string) => {
    try {
      await deleteDaemonDeviceProviderAuth(providerId)
      set((state) => {
        const newDisconnected = new Set(state._disconnectedIds)
        newDisconnected.add(providerId)
        return {
          _disconnectedIds: newDisconnected,
          providers: state.providers
            .map((p) => (p.id === providerId ? { ...p, configured: false } : p))
            .sort((a, b) => {
              if (a.configured !== b.configured) return a.configured ? -1 : 1
              return a.name.localeCompare(b.name)
            }),
          configuredProviders: state.configuredProviders.filter((p) => p.id !== providerId),
          models: state.models.filter((m) => m.provider !== providerId),
        }
      })
      return true
    } catch (err) {
      console.error('Failed to disconnect provider:', err)
      toast.error('Failed to disconnect provider', {
        description: err instanceof Error ? err.message : 'Unknown error',
      })
      return false
    }
  },

  syncRuntimeModels: async () => {
    const cached = lastDaemonProviders.get(DEVICE_SCOPE)
    if (!cached) {
      // Nothing to re-merge against yet: this is the first read.
      lastRuntimeTriggeredFetchAt = Date.now()
      await get().initAll()
      return
    }

    const disconnectedIds = get()._disconnectedIds
    const baseSnapshot = daemonProvidersToConfigured(cached, disconnectedIds)
    const configuredProviders = mergeConfiguredProviders(
      baseSnapshot.configuredProviders,
      runtimeModelsToConfigured(disconnectedIds),
      { teamListAuthoritative: true },
    )
    set({
      providers: mergeProviderEntries(baseSnapshot.providers, configuredProviders),
      configuredProviders,
      models: flattenConfiguredProviders(configuredProviders),
    })

    if (runtimeRefetchTimer) return
    const wait = Math.max(0, lastRuntimeTriggeredFetchAt + RUNTIME_MODELS_REFETCH_MIN_MS - Date.now())
    runtimeRefetchTimer = setTimeout(() => {
      runtimeRefetchTimer = null
      lastRuntimeTriggeredFetchAt = Date.now()
      void get().initAll()
    }, wait)
  },

  // Initialize all data at once
  initAll: async () => {
    set({ providersLoading: true, configuredProvidersLoading: true })
    try {
      const daemonProviders = await loadDeviceProviders()
      const baseSnapshot = daemonProvidersToConfigured(daemonProviders ?? [], get()._disconnectedIds)
      const configuredProviders = mergeConfiguredProviders(
        baseSnapshot.configuredProviders,
        runtimeModelsToConfigured(get()._disconnectedIds),
        { teamListAuthoritative: daemonProviders !== null },
      )
      set({
        providers: mergeProviderEntries(baseSnapshot.providers, configuredProviders),
        configuredProviders,
        models: flattenConfiguredProviders(configuredProviders),
      })
    } catch (err) {
      console.error('Failed to initialize providers:', err)
    } finally {
      set({ providersLoading: false, configuredProvidersLoading: false })
    }

    // This store no longer resolves "the selected model". It used to keep a
    // workspace-global `currentModelKey` here, which meant a per-session answer
    // and a per-workspace answer competed for the same slot — the pill showed
    // one model while the outgoing message was stamped with another. Model
    // selection is per (session, agent) and belongs entirely to
    // `selectAgentModel`; this store owns providers, credentials and the model
    // catalog only.
  },
}))

