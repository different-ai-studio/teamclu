import { create } from 'zustand'
import { isTauri } from '@/lib/utils'
import { appStoragePrefix } from '@/lib/config/build-config'

export interface DependencyInfo {
  name: string
  installed: boolean
  version: string | null
  required: boolean
  description: string
  install_commands: {
    macos: string
    windows: string
    linux: string
  }
  affected_features: string[]
  /** Install priority — lower numbers install first (e.g., Homebrew = 0, others = 1) */
  priority: number
}

/**
 * Installed vs available version of one dependency.
 *
 * For pi, "available" is the minimum `pi.lock.json` pins; the question the UI
 * asks is: is there something to update to.
 */
interface DependencyVersions {
  installed: string | null
  latest: string | null
  /** null = latest unknown (mirror unreachable); keep offering the update. */
  upToDate: boolean | null
  /**
   * At the pinned version and still unusable — pi's MCP SDK is installed beside
   * the extension by amuxd, not by npm, so a pi installed by hand is current
   * and broken at once. "Up to date" must not hide the button that repairs it.
   */
  needsRepair?: boolean
}

interface InstallResult {
  success: boolean
  error?: string
}

/** Event payload from Tauri dep-install-progress */
interface DepInstallProgressEvent {
  name: string
  status: 'started' | 'installing' | 'done' | 'failed'
  outputLine?: string | null
  error?: string | null
}

// ─── Store ───────────────────────────────────────────────────────────────────

interface DepsState {
  dependencies: DependencyInfo[]
  checked: boolean
  loading: boolean

  /** Install state */
  installing: boolean
  currentInstalling: string | null
  installQueue: string[]
  installResults: Record<string, InstallResult>
  installOutput: Record<string, string[]>
  /** Which operation produced the current results — drives the UI wording. */
  lastOperation: 'install' | 'update' | null
  /** Keyed by dependency name; absent means "not checked / unknown". */
  versions: Record<string, DependencyVersions>

  /** Check all dependencies via Tauri command */
  checkDependencies: () => Promise<DependencyInfo[]>

  /** Get a specific dependency by name */
  getDep: (name: string) => DependencyInfo | undefined

  /** Check if a specific dependency is installed */
  isInstalled: (name: string) => boolean

  /** Install dependencies serially in priority order */
  installDependencies: (names: string[]) => Promise<Record<string, InstallResult> | undefined>

  /** Update an already-installed dependency (the managed runtime → `amuxd install-pi`) */
  updateDependency: (name: string) => Promise<void>

  /** Reset install state for retry */
  resetInstallState: () => void

  /** Ask amuxd what the newest pi is (network; safe to fail). */
  checkVersions: () => Promise<void>
}


/**
 * Debug: set localStorage.setItem(`${appStoragePrefix}-debug-force-setup`, '1') to force
 * SetupGuide to show in browser dev mode with mock dependency data.
 * Remove the key to disable: localStorage.removeItem(`${appStoragePrefix}-debug-force-setup`)
 */
const isDebugForceSetup = () => {
  try {
    return localStorage.getItem(`${appStoragePrefix}-debug-force-setup`) === '1'
  } catch {
    return false
  }
}

/** Mock dependencies for browser dev mode testing */
function getMockDependencies(): DependencyInfo[] {
  return [
    { name: 'brew', installed: false, version: null, required: false, description: 'Package manager - needed to install other tools on macOS', install_commands: { macos: '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"', windows: '', linux: '' }, affected_features: ['Package Management'], priority: 0 },
    { name: 'git', installed: true, version: '2.43.0', required: false, description: 'Version control - needed for team Git sync', install_commands: { macos: 'xcode-select --install', windows: 'amuxd install-git', linux: 'sudo apt install git' }, affected_features: ['Apps'], priority: 1 },
    { name: 'gh', installed: false, version: null, required: false, description: 'GitHub CLI - needed for spec-plan, spec-pr, and issue management', install_commands: { macos: 'brew install gh', windows: 'winget install GitHub.cli', linux: 'sudo apt install -y gh' }, affected_features: ['spec-plan', 'spec-pr', 'GitHub Issues'], priority: 1 },
    { name: 'python3', installed: false, version: null, required: false, description: 'Python runtime - needed for uvx-based MCP servers and data analysis', install_commands: { macos: 'brew install python3', windows: 'winget install Python.Python.3', linux: 'sudo apt install -y python3' }, affected_features: ['MCP Servers (uvx-based)', 'Data Analysis'], priority: 1 },
    { name: 'node', installed: true, version: '24.20.0', required: true, description: 'Node.js runtime, installed and managed by the app', install_commands: { macos: '', windows: '', linux: '' }, affected_features: ['Local Agent'], priority: 1 },
    { name: 'pi', installed: true, version: '0.84.2', required: true, description: 'Agent runtime for the local AI agent, installed and managed by the app', install_commands: { macos: 'amuxd install-pi', windows: 'amuxd install-pi', linux: 'amuxd install-pi' }, affected_features: ['Local Agent'], priority: 1 },
  ]
}

export const useDepsStore = create<DepsState>((set, get) => ({
  dependencies: [],
  checked: false,
  loading: false,

  // Install state
  installing: false,
  currentInstalling: null,
  installQueue: [],
  installResults: {},
  installOutput: {},
  lastOperation: null,
  versions: {},

  checkDependencies: async () => {
    if (!isTauri()) {
      // Debug mode: return mock data so SetupGuide can be tested in browser
      if (isDebugForceSetup()) {
        const mock = getMockDependencies()
        set({ dependencies: mock, checked: true, loading: false })
        return mock
      }
      set({ checked: true, loading: false })
      return []
    }

    set({ loading: true })
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const result = await invoke<DependencyInfo[]>('check_dependencies')
      set({ dependencies: result, checked: true, loading: false })
      return result
    } catch (err) {
      console.error('[DepsStore] Failed to check dependencies:', err)
      set({ checked: true, loading: false })
      return get().dependencies
    }
  },

  getDep: (name: string) => {
    return get().dependencies.find((d) => d.name === name)
  },

  isInstalled: (name: string) => {
    const dep = get().dependencies.find((d) => d.name === name)
    return dep?.installed ?? true // Default to true if not checked yet
  },

  installDependencies: async (names: string[]) => {
    if (!isTauri() || names.length === 0 || get().installing) return

    // Sort names by priority using current dependency data
    const deps = get().dependencies
    const sorted = [...names].sort((a, b) => {
      const depA = deps.find((d) => d.name === a)
      const depB = deps.find((d) => d.name === b)
      return (depA?.priority ?? 1) - (depB?.priority ?? 1)
    })

    // Reset install state
    const initialOutput: Record<string, string[]> = {}
    const initialResults: Record<string, InstallResult> = {}
    for (const name of sorted) {
      initialOutput[name] = []
      initialResults[name] = { success: false }
    }

    set({
      installing: true,
      installQueue: sorted,
      installResults: initialResults,
      installOutput: initialOutput,
      currentInstalling: null,
      lastOperation: 'install',
    })

    // Listen for progress events
    let unlisten: (() => void) | undefined
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const { listen } = await import('@tauri-apps/api/event')
      unlisten = await listen<DepInstallProgressEvent>('dep-install-progress', (event) => {
        const { name: eventName, status, outputLine, error } = event.payload
        const state = get()
        // The Node row runs the managed Pi installer, which reports "pi".
        const name = eventName === 'pi' && state.currentInstalling === 'node' ? 'node' : eventName
        if (name !== state.currentInstalling || status === 'done') return

        if (status === 'installing' && outputLine) {
          const currentOutput = state.installOutput[name] || []
          set({
            installOutput: {
              ...state.installOutput,
              [name]: [...currentOutput, outputLine],
            },
          })
        } else if (status === 'failed') {
          set({
            installResults: {
              ...state.installResults,
              [name]: { success: false, error: error ?? 'Installation failed' },
            },
          })
        }
      })

      // The command result is authoritative. Progress can arrive before or after it.
      for (const name of sorted) {
        set({ currentInstalling: name })
        try {
          const success = await invoke<boolean>('install_dependency', { name })
          const previous = get().installResults[name]
          const result = success
            ? { success: true }
            : { success: false, error: previous?.error ?? 'Installation failed' }
          set({ installResults: { ...get().installResults, [name]: result } })
        } catch (err) {
          console.error(`[DepsStore] Failed to install ${name}:`, err)
          const state = get()
          set({
            installResults: {
              ...state.installResults,
              [name]: { success: false, error: String(err) },
            },
          })
        }
      }
      return get().installResults
    } finally {
      unlisten?.()
      set({ installing: false, currentInstalling: null })
    }
  },

  updateDependency: async (name: string) => {
    if (!isTauri()) return

    const { invoke } = await import('@tauri-apps/api/core')
    const { listen } = await import('@tauri-apps/api/event')

    set({
      installing: true,
      installQueue: [name],
      installResults: { [name]: { success: false } },
      installOutput: { [name]: [] },
      currentInstalling: name,
      lastOperation: 'update',
    })

    const unlisten = await listen<DepInstallProgressEvent>('dep-install-progress', (event) => {
      const { name: evName, status, outputLine, error } = event.payload
      const state = get()
      if (status === 'started') {
        set({ currentInstalling: evName })
      } else if (status === 'installing' && outputLine) {
        const currentOutput = state.installOutput[evName] || []
        set({ installOutput: { ...state.installOutput, [evName]: [...currentOutput, outputLine] } })
      } else if (status === 'done') {
        set({ installResults: { ...state.installResults, [evName]: { success: true } } })
      } else if (status === 'failed') {
        set({ installResults: { ...state.installResults, [evName]: { success: false, error: error ?? 'Update failed' } } })
      }
    })

    try {
      await invoke<boolean>('update_dependency', { name })
    } catch (err) {
      console.error(`[DepsStore] Failed to update ${name}:`, err)
      const state = get()
      set({ installResults: { ...state.installResults, [name]: { success: false, error: String(err) } } })
    } finally {
      unlisten()
      set({ installing: false, currentInstalling: null })
    }
  },

  checkVersions: async () => {
    if (!isTauri()) return
    const { invoke } = await import('@tauri-apps/api/core')
    // pi's answer comes from `amuxd doctor` (offline: the target is pinned in
    // pi.lock.json). Unknown is a valid state; the UI keeps offering the
    // update rather than claiming currency.
    await Promise.all(
      (['pi'] as const).map(async (name) => {
        try {
          const result = await invoke<DependencyVersions>(`${name}_versions`)
          set((s) => ({ versions: { ...s.versions, [name]: result } }))
        } catch (err) {
          console.warn(`[DepsStore] ${name} version check failed:`, err)
          set((s) => {
            const { [name]: _dropped, ...rest } = s.versions
            return { versions: rest }
          })
        }
      }),
    )
  },

  resetInstallState: () => {
    if (get().installing) return
    set({
      installing: false,
      currentInstalling: null,
      installQueue: [],
      installResults: {},
      installOutput: {},
      lastOperation: null,
    })
  },
}))
