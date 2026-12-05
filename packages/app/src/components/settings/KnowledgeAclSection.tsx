import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Lock, Trash2, AlertTriangle, Loader2 } from 'lucide-react'
import { getBackend } from '@/lib/backend'
import { useTeamPermissions } from '@/lib/team/team-permissions'
import { useCurrentTeamStore } from '@/stores/current-team'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { SettingCard, SectionHeader } from './shared'
import type { KnowledgeAclRule } from '@/lib/backend/cloud-api/knowledge-acl'
import {
  isDocumentLibraryPrefix,
  type DocumentLibrary,
} from '@/lib/backend/cloud-api/document-libraries'

/**
 * Knowledge access — per-directory permissions for the team vault.
 *
 * Design: docs/specs/2026-08-31-knowledge-path-acl-design.md
 *
 * Owner/admin only; the API refuses everyone else, and this page just declines
 * to render for them.
 *
 * Two things about this screen are load-bearing rather than cosmetic:
 *
 *   1. **The confirmation step.** Restricting a directory that already holds
 *      files takes them off every unlisted member's device. The impact numbers
 *      come from a server-side dry run, and the API refuses the write without
 *      `confirmRevokeExisting`, so the admin cannot get here by accident.
 *   2. **The wording.** We say access "stops syncing", never "is revoked" or
 *      "is recalled". Content already copied to someone's disk cannot be taken
 *      back, and a permissions screen that implies otherwise is how people end
 *      up putting genuinely sensitive material somewhere it does not belong.
 */
export function KnowledgeAclSection() {
  const { t } = useTranslation()
  // `canManageTeam` is the repo's existing owner-or-admin gate (env vars,
  // shared-secret deletion). The API enforces the same thing server-side; this
  // only decides whether to render the page.
  const { canManageTeam: canManage } = useTeamPermissions()

  const [rules, setRules] = React.useState<KnowledgeAclRule[] | null>(null)
  const [libraries, setLibraries] = React.useState<DocumentLibrary[] | null>(null)
  const [members, setMembers] = React.useState<{ id: string; displayName: string }[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)

  const teamId = useCurrentTeamStore((s) => s.team?.id) ?? null

  const load = React.useCallback(async () => {
    if (!teamId || !canManage) return
    setError(null)
    try {
      // Libraries load on their own: an FC that predates the endpoint answers
      // 404, and that must not hide the knowledge rules it can still serve.
      const librariesLoad = getBackend()
        .documentLibraries.listDocumentLibraries(teamId)
        .catch((e: unknown) => {
          setError(e instanceof Error ? e.message : String(e))
          return null
        })
      const [items, libraryItems, memberRows] = await Promise.all([
        getBackend().knowledgeAcl.listKnowledgeAcl(teamId),
        librariesLoad,
        getBackend().actors.listTeamMembersForAccess(teamId),
      ])
      // Without the library list, top-level documents rules stay with the
      // per-member rules so they remain visible and removable.
      setRules(
        libraryItems === null
          ? items
          : items.filter((rule) => !isDocumentLibraryPrefix(rule.pathPrefix)),
      )
      setLibraries(libraryItems ?? [])
      setMembers(
        memberRows.map((m: { id: string; displayName: string }) => ({
          id: m.id,
          displayName: m.displayName,
        })),
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setRules([])
      setLibraries([])
    }
  }, [teamId, canManage])

  React.useEffect(() => {
    void load()
  }, [load])

  const toggleGrant = async (rule: KnowledgeAclRule, actorId: string) => {
    if (!teamId) return
    const granted = rule.actorIds.includes(actorId)
    setBusy(true)
    setError(null)
    try {
      await getBackend().knowledgeAcl.updateKnowledgeAcl(teamId, rule.id,
        granted ? { removeActorIds: [actorId] } : { addActorIds: [actorId] },
      )
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (rule: KnowledgeAclRule) => {
    if (!teamId) return
    setBusy(true)
    setError(null)
    try {
      await getBackend().knowledgeAcl.deleteKnowledgeAcl(teamId, rule.id)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const removeLibrary = async (library: DocumentLibrary) => {
    if (!teamId) return
    setBusy(true)
    setError(null)
    try {
      await getBackend().documentLibraries.deleteDocumentLibrary(teamId, library.id)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!canManage) {
    return (
      <div className="mx-auto w-full max-w-[960px] p-6">
        <SectionHeader
          icon={Lock}
          title={t('settings.knowledgeAcl.title', 'Knowledge Access')}
          description={t(
            'settings.knowledgeAcl.ownerOnly',
            'Only the team owner or an admin can manage knowledge directory access.',
          )}
        />
      </div>
    )
  }

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-4 p-6">
      <SectionHeader
        icon={Lock}
        title={t('settings.knowledgeAcl.title', 'Knowledge Access')}
        description={t(
          'settings.knowledgeAcl.description',
          'Restrict a knowledge directory to specific members. Anyone not listed stops receiving it.',
        )}
      />

      {/*
        Said once, plainly, on the page where someone decides to trust this.
        Knowledge is stored unencrypted server-side; this controls who inside the
        team receives it, and nothing more.
      */}
      <SettingCard>
        <div className="flex gap-3 text-sm text-muted-foreground">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            {t(
              'settings.knowledgeAcl.scopeNotice',
              'This controls who on your team receives a directory. Knowledge is stored unencrypted on the server, so it is not hidden from whoever operates it. Removing access stops future syncing — it cannot take back copies already on someone’s device.',
            )}
          </p>
        </div>
      </SettingCard>

      {error && (
        <SettingCard>
          <p className="text-sm text-destructive">{error}</p>
        </SettingCard>
      )}

      {rules === null || libraries === null ? (
        <SettingCard>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('common.loading', 'Loading…')}
          </div>
        </SettingCard>
      ) : (
        <>
          {/* ── Document library folders (role-gated) ───────────────────── */}
          <div className="flex flex-col gap-3">
            <h4 className="text-[13px] font-semibold text-ink-2">
              {t('settings.knowledgeAcl.documentLibrariesTitle', '资料库文件夹')}
            </h4>
            {libraries.length === 0 ? (
              <SettingCard>
                <p className="text-sm text-muted-foreground">
                  {t(
                    'settings.knowledgeAcl.documentLibrariesEmpty',
                    'No document folders are restricted by role.',
                  )}
                </p>
              </SettingCard>
            ) : (
              libraries.map((library) => (
                <SettingCard key={library.id}>
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="font-mono text-sm">{library.pathPrefix}</p>
                      {library.audience === 'actors' ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t(
                            'settings.knowledgeAcl.documentLibraryActorAudience',
                            '当前仍按成员授权',
                          )}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {library.enforcement === 'writers'
                            ? t('settings.knowledgeAcl.documentLibraryWriters', {
                                defaultValue: 'Everyone can read. Can modify: {{roles}}',
                                roles: library.roles.map((role) => role.name).join(' · '),
                              })
                            : library.roles.map((role) => role.name).join(' · ')}
                        </p>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => void removeLibrary(library)}
                      aria-label={t('settings.knowledgeAcl.removeRule', 'Remove restriction')}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </SettingCard>
              ))
            )}
          </div>

          {/* ── Knowledge / nested rules (per-member) ───────────────────── */}
          {rules.length === 0 && libraries.length === 0 ? (
            <SettingCard>
              <p className="text-sm text-muted-foreground">
                {t(
                  'settings.knowledgeAcl.empty',
                  'No restricted directories. Every member receives the whole knowledge vault.',
                )}
              </p>
            </SettingCard>
          ) : rules.length === 0 ? null : (
            rules.map((rule) => (
              <SettingCard key={rule.id}>
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="font-mono text-sm">{rule.pathPrefix}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {rule.enforcement === 'writers'
                        ? t('settings.knowledgeAcl.writersCount', {
                            defaultValue: 'Everyone can read. {{count}} member(s) can modify.',
                            count: rule.actorIds.length,
                          })
                        : t('settings.knowledgeAcl.grantedCount', {
                            defaultValue: '{{count}} member(s) have access',
                            count: rule.actorIds.length,
                          })}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void remove(rule)}
                    aria-label={t('settings.knowledgeAcl.removeRule', 'Remove restriction')}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                <div className="mt-3 flex flex-wrap gap-3">
                  {members.map((m) => (
                    <label key={m.id} className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={rule.actorIds.includes(m.id)}
                        disabled={busy}
                        onCheckedChange={() => void toggleGrant(rule, m.id)}
                      />
                      <span className="truncate">{m.displayName}</span>
                    </label>
                  ))}
                </div>
              </SettingCard>
            ))
          )}
        </>
      )}

      <SettingCard>
        <p className="text-sm text-muted-foreground">
          {t(
            'settings.knowledgeAcl.addHint',
            'To restrict a folder, right-click it in the knowledge tree and choose Permissions. Setting it there means the folder is already chosen, and the dialog can show what it inherits from its parent.',
          )}
        </p>
      </SettingCard>
    </div>
  )
}
