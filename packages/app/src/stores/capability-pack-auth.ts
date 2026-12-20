import { create } from 'zustand'
import type { ConnectorProbe } from '@/lib/daemon/capability-connectors'

export const EMPTY_PROBES: Record<string, ConnectorProbe> = {}

interface CapabilityPackAuthState {
  /** Pack whose authorization panel is open. Null keeps the panel closed. */
  slug: string | null
  probesByPack: Record<string, Record<string, ConnectorProbe>>
  open: (slug: string) => void
  close: () => void
  noteProbes: (slug: string, probes: Record<string, ConnectorProbe>) => void
}

export const useCapabilityPackAuthStore = create<CapabilityPackAuthState>((set) => ({
  slug: null,
  probesByPack: {},
  open: (slug) => set({ slug }),
  close: () => set({ slug: null }),
  noteProbes: (slug, probes) =>
    set((state) => ({
      probesByPack: { ...state.probesByPack, [slug]: probes },
    })),
}))
