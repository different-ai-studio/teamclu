import { create } from 'zustand'
import type { AppTypeId } from '@/lib/apps/app-types'

/** What a caller outside the create form can preselect in it. */
export interface CreateAppPreset {
  type?: AppTypeId
  /** `import` lands on the local-directory source, the first of the two imports. */
  source?: 'new' | 'import'
}

interface CreateAppPresetState {
  /** Cleared by the form once applied. */
  preset: CreateAppPreset | null
  /** Bumped per request, so the same preset asked twice still applies. */
  requestId: number
  request: (preset: CreateAppPreset) => void
}

/**
 * A preset for the create form, handed over through a store and not the tab
 * target: the create tab is one tab, and opening it while it is already open
 * focuses it instead of remounting — the form must still pick the new preset
 * up, which a mount-time read would miss.
 */
export const useCreateAppPresetStore = create<CreateAppPresetState>((set) => ({
  preset: null,
  requestId: 0,
  request: (preset) => set((s) => ({ preset, requestId: s.requestId + 1 })),
}))
