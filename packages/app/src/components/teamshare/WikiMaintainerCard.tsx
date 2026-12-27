import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useCurrentTeamStore } from '@/stores/current-team'
import { useWikiMaintainerStore } from '@/stores/wiki-maintainer-store'
import {
  cancelWikiMaintenance,
  discoverWikiSourceDirectories,
  hasUnselectedSessionConclusions,
  loadWikiCompilerModels,
  adoptExistingWiki,
  loadWikiMaintenanceBootstrap,
  loadWikiSourceChanges,
  pickSavedCompilerModel,
  prepareWikiMaintenance,
  publishWikiMaintenance,
  type WikiSourceChanges,
} from '@/lib/knowledge/wiki-maintainer-client'
import {
  WikiMaintainerRunSheet,
  type WikiCompilerModel,
  type WikiPrepareSummary,
  type WikiSourceDirectory,
} from '@/components/teamshare/WikiMaintainerRunSheet'

const NO_SOURCE_DIRECTORIES: string[] = []

type Props = {
  /** `false` turns the hint into first-run guidance; `undefined` means not known yet. */
  published?: boolean
}

/**
 * One entry point for people who maintain Wiki. Pipeline names and machine
 * setup stay behind the sheet; members only see the read-only explanation.
 */
export function WikiMaintainerCard({ published }: Props = {}) {
  const { t } = useTranslation()
  const teamId = useCurrentTeamStore((s) => s.team?.id)
  const { canManageTeam } = useTeamPermissions()
  const selectedByTeam = useWikiMaintainerStore((s) => s.sourceDirectoriesByTeamId)
  const selected = teamId ? (selectedByTeam[teamId] ?? NO_SOURCE_DIRECTORIES) : NO_SOURCE_DIRECTORIES
  const saveSelection = useWikiMaintainerStore((s) => s.setSourceDirectories)
  const savedModel = useWikiMaintainerStore((s) =>
    teamId ? (s.compilerModelByTeamId[teamId] ?? '') : '',
  )
  const saveCompilerModel = useWikiMaintainerStore((s) => s.setCompilerModel)
  const [open, setOpen] = React.useState(false)
  const [loading, setLoading] = React.useState(false)
  const [directories, setDirectories] = React.useState<WikiSourceDirectory[]>([])
  const [unsupportedFiles, setUnsupportedFiles] = React.useState<string[]>([])
  const [compilerModels, setCompilerModels] = React.useState<WikiCompilerModel[]>([])
  const [compilerModel, setCompilerModel] = React.useState(savedModel)
  const [recoveredSummary, setRecoveredSummary] =
    React.useState<WikiPrepareSummary | null>(null)
  const [checkpointModel, setCheckpointModel] = React.useState('')
  const [needsAdopt, setNeedsAdopt] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  const [changes, setChanges] = React.useState<WikiSourceChanges | null>(null)
  const [conclusionsLeftOut, setConclusionsLeftOut] = React.useState(false)

  // On entry, and again when the sheet closes: a run just answered it.
  React.useEffect(() => {
    if (!teamId || !canManageTeam || published === false || open) return
    let cancelled = false
    setChanges(null)
    setConclusionsLeftOut(false)
    loadWikiSourceChanges(teamId)
      .then((next) => {
        if (!cancelled) setChanges(next)
      })
      .catch((reason) => {
        console.warn('[WikiMaintainerCard] could not compare sources:', reason)
      })
    hasUnselectedSessionConclusions(teamId)
      .then((next) => {
        if (!cancelled) setConclusionsLeftOut(next)
      })
      .catch((reason) => {
        console.warn('[WikiMaintainerCard] could not look for session conclusions:', reason)
      })
    return () => {
      cancelled = true
    }
  }, [teamId, canManageTeam, published, open])

  const changeParts = changes
    ? [
        changes.added > 0 &&
          t('teamShare.wikiSourcesAdded', '{{count}} new', { count: changes.added }),
        changes.changed > 0 &&
          t('teamShare.wikiSourcesChanged', '{{count}} updated', { count: changes.changed }),
        changes.deleted > 0 &&
          t('teamShare.wikiSourcesDeleted', '{{count}} deleted', { count: changes.deleted }),
      ].filter((part): part is string => typeof part === 'string')
    : []

  const openMaintainer = async () => {
    if (!teamId) return
    setLoading(true)
    setLoadError(null)
    try {
      const [discovered, nextModels, bootstrap] = await Promise.all([
        discoverWikiSourceDirectories(teamId),
        loadWikiCompilerModels(teamId),
        loadWikiMaintenanceBootstrap(teamId),
      ])
      const requiredModel = bootstrap.checkpointModel ?? ''
      const nextModel = requiredModel
        ? nextModels.some((model) => model.id === requiredModel)
          ? requiredModel
          : ''
        : pickSavedCompilerModel(bootstrap.compilerModel || savedModel, nextModels)
      setDirectories(discovered.directories)
      setUnsupportedFiles(discovered.unsupported)
      setCompilerModels(nextModels)
      setCompilerModel(nextModel)
      setCheckpointModel(requiredModel)
      setNeedsAdopt(bootstrap.needsAdopt === true)
      setRecoveredSummary(bootstrap.recoveredSummary)
      if (bootstrap.sourceDirectories.length > 0) {
        saveSelection(teamId, bootstrap.sourceDirectories)
      }
      if (nextModel) saveCompilerModel(teamId, nextModel)
      setOpen(true)
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <div
        className="shrink-0 border-t border-border-soft px-3 py-2.5"
        data-testid="wiki-maintainer-card"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-foreground">
              {t('teamShare.wikiCardTitle', 'LLM Wiki')}
            </div>
            <p
              className="mt-0.5 text-[11.5px] leading-relaxed text-muted-foreground"
              data-testid="wiki-maintainer-hint"
            >
              {published === false
                ? canManageTeam
                  ? t(
                      'teamShare.wikiCardEmptyAdmin',
                      'No Wiki yet. Put policies, processes and FAQs into folders under Documents, then use Maintain Wiki to compile and publish.',
                    )
                  : t(
                      'teamShare.wikiCardEmptyMember',
                      'The team has not published a Wiki yet. It appears under wiki/ once an owner or admin compiles it from Documents.',
                    )
                : canManageTeam
                  ? t(
                      'teamShare.wikiCardAdminHint',
                      'Choose folders or files, review the result, then publish. Wiki pages stay read-only.',
                    )
                  : t(
                      'teamShare.wikiCardHintOff',
                      'wiki/ is published by an owner or admin. Pages are read-only. Ask about policies in a session.',
                    )}
            </p>
          </div>
          {canManageTeam && (
            <Button
              type="button"
              size="sm"
              className="h-8 shrink-0"
              disabled={!teamId || loading}
              onClick={() => void openMaintainer()}
            >
              {loading && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {t('teamShare.wikiMaintainAction', 'Maintain Wiki')}
            </Button>
          )}
        </div>
        {changeParts.length > 0 && (
          <p
            className="mt-2 text-[11.5px] leading-relaxed text-foreground"
            data-testid="wiki-source-changes"
          >
            {t('teamShare.wikiSourcesOutdated', 'Documents since the last compile: {{changes}}. Maintain the Wiki to include them.', {
              changes: changeParts.join(' · '),
            })}
          </p>
        )}
        {conclusionsLeftOut && (
          <p
            className="mt-2 text-[11.5px] leading-relaxed text-foreground"
            data-testid="wiki-conclusions-left-out"
          >
            {t(
              'teamShare.wikiConclusionsLeftOut',
              'Documents has a 会话结论 folder that is not a Wiki source yet. Select it in Maintain Wiki to include session conclusions.',
            )}
          </p>
        )}
        {loadError && <p className="mt-2 text-[11.5px] text-destructive">{loadError}</p>}
      </div>
      {teamId && (
        <WikiMaintainerRunSheet
          open={open}
          teamId={teamId}
          sourceDirectories={directories}
          unsupportedFiles={unsupportedFiles}
          compilerModels={compilerModels}
          initialSelected={selected}
          initialCompilerModel={compilerModel}
          initialSummary={recoveredSummary}
          checkpointModel={checkpointModel}
          needsAdopt={needsAdopt}
          onAdopt={adoptExistingWiki}
          onSaveSelection={saveSelection}
          onSaveCompilerModel={saveCompilerModel}
          onPrepare={prepareWikiMaintenance}
          onPublish={publishWikiMaintenance}
          onCancel={cancelWikiMaintenance}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
