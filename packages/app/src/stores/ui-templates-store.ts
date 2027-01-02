import { create } from "zustand"
import type { Spec } from "@json-render/core"
import { getBackend } from "@/lib/backend/provider"

/**
 * Team-owned declarative UI template (#2815).
 * Stored in Cloud API (`amux.ui_templates`) and cached per team in memory
 * so agents can invoke `{ "template": "crm/customer-detail", "state": {...} }`
 * with zero client release.
 */
export interface UiTemplateRecord {
  id: string
  teamId: string
  slug: string
  name: string
  description: string
  inputSchema: Record<string, unknown>
  specTemplate: Spec
  boundSkillOrApi?: string | null
  version: number
  visibility: "team" | "org"
  managedByPartner?: string | null
  packSlug?: string | null
  updatedAt: string
}

export interface SaveUiTemplateInput {
  teamId: string
  slug: string
  name: string
  description: string
  inputSchema?: Record<string, unknown>
  specTemplate: Spec
  boundSkillOrApi?: string | null
  visibility?: "team" | "org"
}

interface UiTemplatesStore {
  bySlug: Record<string, UiTemplateRecord>
  loadedTeamId: string | null
  loading: boolean
  error: string | null
  loadForTeam: (teamId: string, opts?: { force?: boolean }) => Promise<void>
  saveTemplate: (input: SaveUiTemplateInput) => Promise<UiTemplateRecord>
  deleteTemplate: (teamId: string, slug: string) => Promise<void>
  registerLocalTemplate: (tpl: UiTemplateRecord) => void
  getTemplate: (slug: string) => UiTemplateRecord | null
}

/**
 * Deeply clone a template Spec and merge runtime invocation state so replaying
 * a template across multiple chat messages never mutates the cached definition.
 */
export function instantiateUiTemplate(
  template: UiTemplateRecord,
  runtimeState?: Record<string, unknown>,
): Spec {
  const cloned = JSON.parse(JSON.stringify(template.specTemplate)) as Spec
  return {
    ...cloned,
    state: {
      ...(cloned.state ?? {}),
      ...(runtimeState ?? {}),
    },
  }
}

export const useUiTemplatesStore = create<UiTemplatesStore>((set, get) => ({
  bySlug: {},
  loadedTeamId: null,
  loading: false,
  error: null,

  loadForTeam: async (teamId, opts) => {
    if (!teamId) return
    if (!opts?.force && get().loadedTeamId === teamId) return
    set({ loading: true, error: null })
    try {
      const backend = getBackend()
      const items = backend.uiTemplates
        ? await backend.uiTemplates.list(teamId)
        : []
      const map: Record<string, UiTemplateRecord> = {}
      for (const item of items) {
        map[item.slug] = item
      }
      set((s) => ({
        // When switching teams, replace the map so partner-projected templates
        // from one org never leak into another team's cache (#2933).
        bySlug: s.loadedTeamId && s.loadedTeamId !== teamId ? map : { ...s.bySlug, ...map },
        loadedTeamId: teamId,
        loading: false,
      }))
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  saveTemplate: async (input) => {
    const backend = getBackend()
    let saved: UiTemplateRecord
    if (backend.uiTemplates) {
      try {
        saved = await backend.uiTemplates.upsert(input)
      } catch {
        // Offline or pre-migration dev fallback: store in local team cache so authoring stays unblocked
        const existing = get().bySlug[input.slug]
        saved = {
          id: existing?.id ?? `local-${Date.now()}`,
          teamId: input.teamId,
          slug: input.slug,
          name: input.name,
          description: input.description,
          inputSchema: input.inputSchema ?? {},
          specTemplate: input.specTemplate,
          boundSkillOrApi: input.boundSkillOrApi ?? null,
          version: (existing?.version ?? 0) + 1,
          visibility: input.visibility ?? "team",
          updatedAt: new Date().toISOString(),
        }
      }
    } else {
      const existing = get().bySlug[input.slug]
      saved = {
        id: existing?.id ?? `local-${Date.now()}`,
        teamId: input.teamId,
        slug: input.slug,
        name: input.name,
        description: input.description,
        inputSchema: input.inputSchema ?? {},
        specTemplate: input.specTemplate,
        boundSkillOrApi: input.boundSkillOrApi ?? null,
        version: (existing?.version ?? 0) + 1,
        visibility: input.visibility ?? "team",
        updatedAt: new Date().toISOString(),
      }
    }
    set((s) => ({
      bySlug: { ...s.bySlug, [saved.slug]: saved },
    }))
    return saved
  },

  deleteTemplate: async (teamId, slug) => {
    const existing = get().bySlug[slug]
    if (existing?.managedByPartner) {
      throw new Error(`partner-managed UI template is read-only: ${slug}`)
    }
    const backend = getBackend()
    if (backend.uiTemplates) {
      try {
        await backend.uiTemplates.remove(teamId, slug)
      } catch {
        // Remove local copy regardless
      }
    }
    set((s) => {
      const next = { ...s.bySlug }
      delete next[slug]
      return { bySlug: next }
    })
  },

  registerLocalTemplate: (tpl) =>
    set((s) => ({
      bySlug: { ...s.bySlug, [tpl.slug]: tpl },
    })),

  getTemplate: (slug) => get().bySlug[slug] ?? null,
}))
