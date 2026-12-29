import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Bot, Check, ChevronDown, Loader2, Shield, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { getBackend } from '@/lib/backend'
import { cn } from '@/lib/utils'
import { useAppsStore } from '@/stores/apps-store'
import { EnvironmentPermissions } from './EnvironmentPermissions'
import { AppTabShell } from './AppTabShell'
import type {
  AppAccessCandidate,
  AppEnvironmentPermission,
  EnvironmentPermissionLevel,
  AppMemberAccessRow,
  AppPermissionLevel,
  AppRow,
  AppSummary,
} from '@/lib/backend/types'

const PERMISSION_LEVELS: AppPermissionLevel[] = ['read', 'write', 'admin']

type GrantKind = 'member' | 'agent'
const GRANT_KINDS: GrantKind[] = ['member', 'agent']

/**
 * Who on the team may work on this app.
 *
 * Moved out of the control panel, which had it as a 280px-wide stack of a
 * dropdown, a delete button and a second dropdown to grant with. The list is a
 * table of people; a table needs a row, and a row needs width.
 *
 * Not to be confused with the app permissions tab, which is about who on the
 * internet may open the deployed site. This one is about the workspace.
 *
 * Grantees are members and agents alike: an agent has its own account and no
 * access by default, so this is also where an agent is let in to push. An
 * agent whose daemon has not claimed an account yet is listed but cannot be
 * picked — the grant would name nobody who can act on it.
 */
export function AppAccessTabContent({ appId }: { appId: string }) {
  const { t } = useTranslation()
  return (
    <AppTabShell
      applicationScoped
      appId={appId}
      title={t('apps.access.tabTitle', '协作权限')}
      description={t(
        'apps.access.tabDescription',
        '团队里谁能改这个应用。跟线上站点的登录无关 —— 那在「应用权限」。',
      )}
    >
      {(app) => <AccessBody key={app.id} app={app} />}
    </AppTabShell>
  )
}

function AccessBody({ app }: { app: AppRow | AppSummary }) {
  const { t } = useTranslation()
  const [members, setMembers] = React.useState<AppAccessCandidate[]>([])
  const [rows, setRows] = React.useState<AppMemberAccessRow[] | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [canManage, setCanManage] = React.useState(false)
  const [grantMemberId, setGrantMemberId] = React.useState('')
  const [grantLevel, setGrantLevel] = React.useState<AppPermissionLevel>('write')
  const [memberPickerOpen, setMemberPickerOpen] = React.useState(false)
  // Which kind the picker lists. People first: agents outnumber them several
  // times over, and the one-click wall of agent chips this replaces buried the
  // picker under it.
  const [grantKind, setGrantKind] = React.useState<GrantKind>('member')
  const invalidateAppSummary = useAppsStore((s) => s.invalidateAppSummary)

  const [permissions, setPermissions] = React.useState<AppEnvironmentPermission[]>([])
  const [permissionError, setPermissionError] = React.useState<'stale' | 'unavailable' | null>(null)
  const multi = !!app.multiEnvironmentEnabledAt
  const request = React.useRef<symbol | null>(null)

  const load = React.useCallback(async (quiet = false) => {
    const id = Symbol()
    request.current = id
    if (!quiet) setLoading(true)
    try {
      const [teamMembers, grants] = await Promise.all([
        getBackend().actors.listTeamActorsForAppAccess(app.teamId),
        getBackend().apps.listAppAccess(app.id),
      ])
      if (id !== request.current) return
      const snapshot = multi && grants ? await getBackend().apps.listAppEnvironmentPermissions(app.id) : []
      if (id !== request.current) return
      setPermissionError(null)
      setPermissions(snapshot)
      setMembers(teamMembers)
      setRows(grants ?? [])
      // Null is 404, which is also what a member without `admin` is told: the
      // ability to READ the grant list is the same permission as changing it.
      setCanManage(grants !== null)
    } catch (e) {
      if (id !== request.current || (quiet && !multi)) return
      const status = (e as { status?: number } | null)?.status
      if (multi && (status === 403 || status === 404)) {
        setPermissionError(null)
      } else {
        console.error('[AppAccessTab] failed to load access', e)
        if (multi) setPermissionError('unavailable')
      }
      setPermissions([])
      setMembers([])
      setRows([])
      setCanManage(false)
    } finally {
      if (id === request.current) setLoading(false)
    }
  }, [app.id, app.teamId, multi])

  React.useEffect(() => {
    void load()
    return () => { request.current = null }
  }, [load])

  const savePermission = async (
    appId: string, environmentId: string, memberId: string,
    level: EnvironmentPermissionLevel, revision: string,
  ) => {
    if (!canManage || saving || !multi || app.id !== appId) return
    setSaving(true)
    try {
      await getBackend().apps.setAppEnvironmentPermission(appId, environmentId, memberId, level, revision)
      invalidateAppSummary()
      await load(true)
    } catch (error) {
      const status = (error as { status?: number } | null)?.status
      setPermissions([])
      setPermissionError(status === 409 ? 'stale' : 'unavailable')
      if (status === 403 || status === 404) await load(true)
    } finally {
      setSaving(false)
    }
  }

  // The server's name first: the caller's directory hides agents it may not
  // talk to, and those rows used to show as a bare id.
  const memberName = React.useCallback(
    (row: AppMemberAccessRow) =>
      row.displayName ?? members.find((m) => m.id === row.memberId)?.displayName ?? row.memberId,
    [members],
  )
  const grantedRows = React.useMemo(() => (rows ?? []).filter((r) => !r.inherited), [rows])
  const inheritedRows = React.useMemo(() => (rows ?? []).filter((r) => r.inherited), [rows])
  const isAgent = React.useCallback(
    (row: AppMemberAccessRow) =>
      row.actorType === 'agent' || members.find((m) => m.id === row.memberId)?.actorType === 'agent',
    [members],
  )

  // Never the app's own creator: they are admin by construction.
  const candidates = React.useMemo(
    () =>
      members.filter(
        (m) => m.id !== app.createdByActorId && !rows?.some((row) => row.memberId === m.id),
      ),
    [members, rows, app.createdByActorId],
  )
  const countByKind = React.useMemo(
    () => ({
      member: candidates.filter((m) => m.actorType !== 'agent').length,
      agent: candidates.filter((m) => m.actorType === 'agent').length,
    }),
    [candidates],
  )
  const kindCandidates = React.useMemo(
    () => candidates.filter((m) => (grantKind === 'agent') === (m.actorType === 'agent')),
    [candidates, grantKind],
  )
  const pickable = React.useMemo(() => kindCandidates.filter((m) => m.connected), [kindCandidates])

  React.useEffect(() => {
    if (pickable.length === 0) {
      setGrantMemberId('')
      return
    }
    if (!pickable.some((m) => m.id === grantMemberId)) {
      setGrantMemberId(pickable[0]?.id ?? '')
    }
  }, [pickable, grantMemberId])

  const failed = (e: unknown) =>
    toast.error(t('apps.controlPanel.accessError', '权限操作失败'), {
      description: e instanceof Error ? e.message : String(e),
    })

  const grant = async (memberId = grantMemberId, level = grantLevel) => {
    if (!memberId || !canManage) return
    setSaving(true)
    try {
      const row = await getBackend().apps.setAppAccess(app.id, memberId, level)
      if (row) {
        setRows((prev) => {
          const list = prev ?? []
          const idx = list.findIndex((r) => r.memberId === row.memberId)
          if (idx < 0) return [...list, row]
          const next = [...list]
          next[idx] = row
          return next
        })
        toast.success(t('apps.controlPanel.accessGranted', '已授权'))
        invalidateAppSummary()
      }
      // A person's level moves their agents' inherited rows with it.
      if (row || multi) await load(true)
    } catch (e) {
      failed(e)
      if (multi) await load(true)
    } finally {
      setSaving(false)
    }
  }

  const update = async (memberId: string, level: AppPermissionLevel) => {
    setSaving(true)
    try {
      const row = await getBackend().apps.setAppAccess(app.id, memberId, level)
      if (row) {
        invalidateAppSummary()
        setRows((prev) => (prev ?? []).map((r) => (r.memberId === memberId ? row : r)))
      }
      if (row || multi) await load(true)
    } catch (e) {
      failed(e)
      if (multi) await load(true)
    } finally {
      setSaving(false)
    }
  }

  const revoke = async (memberId: string) => {
    setSaving(true)
    try {
      const ok = await getBackend().apps.removeAppAccess(app.id, memberId)
      if (ok) {
        setRows((prev) => (prev ?? []).filter((r) => r.memberId !== memberId))
        toast.success(t('apps.controlPanel.accessRevoked', '已撤销'))
        invalidateAppSummary()
      }
      if (ok || multi) await load(true)
    } catch (e) {
      failed(e)
      if (multi) await load(true)
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-4 text-[13px] text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('common.loading', 'Loading…')}
      </div>
    )
  }

  if (permissionError) {
    return (
      <div role="alert" className="flex items-center gap-2 text-[13px] text-muted-foreground">
        {permissionError === 'stale'
          ? t('apps.access.stale', '环境或成员权限已变化，请刷新后再修改。')
          : t('apps.access.unavailable', '无法确认环境权限，请刷新。')}
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
          {t('apps.access.refresh', '刷新')}
        </Button>
      </div>
    )
  }

  if (!canManage) {
    return (
      <p className="text-[13px] text-muted-foreground" data-testid="app-access-readonly">
        {t('apps.controlPanel.permissionsReadOnly', '仅创建者或 admin 可管理成员权限。')}
      </p>
    )
  }

  return (
    <div className="space-y-5" data-testid="app-access-tab">
      <div className="flex items-start gap-2 rounded-lg border border-border-soft bg-surface-2/40 px-3 py-2.5 text-[12.5px] text-muted-foreground">
        <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          {t(
            'apps.controlPanel.permissionsHint',
            'read 可查看和下载代码；write 可改代码；admin 可部署和授权。权限会同步到 Git 仓库。agent 自动继承主人对应用的权限（但不能授权、不能删除应用），只有主人没有权限时才需要单独授权。',
          )}
        </span>
      </div>

      {grantedRows.length > 0 ? (
        <ul className="divide-y divide-border-soft rounded-lg border border-border-soft">
          {grantedRows.map((row) => (
            <li key={row.memberId} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] text-foreground">
                <span className="truncate">{memberName(row)}</span>
                {isAgent(row) && <AgentBadge />}
              </span>
              <Select
                value={row.permissionLevel}
                onValueChange={(v) => void update(row.memberId, v as AppPermissionLevel)}
                disabled={saving}
              >
                <SelectTrigger className="h-8 w-[110px] shrink-0 rounded-[7px] font-mono text-[11.5px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PERMISSION_LEVELS.map((level) => (
                    <SelectItem key={level} value={level} className="font-mono text-[11.5px]">
                      {t(`apps.controlPanel.permission.${level}`, level)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0 text-muted-foreground"
                disabled={saving}
                onClick={() => void revoke(row.memberId)}
                title={t('apps.controlPanel.revokeAccess', '撤销')}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
              {multi && permissions.filter(p => p.memberId === row.memberId).map(p => (
                <div key={p.appEnvironmentId} className="w-full border-t border-dashed border-border-soft pt-2">
                  <EnvironmentPermissions
                    {...p}
                    memberName={memberName(row)}
                    appId={app.id}
                    expectedRevision={p.bindingRevision}
                    editable={p.editable && !saving}
                    onSave={savePermission}
                  />
                </div>
              ))}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground" data-testid="app-access-empty">
          {t('apps.controlPanel.noAccessRows', '尚未授权其他成员')}
        </p>
      )}

      {inheritedRows.length > 0 && (
        <details className="group" data-testid="app-access-inherited">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-[7px] text-[12.5px] font-medium text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronDown
              aria-hidden="true"
              className="size-3.5 shrink-0 -rotate-90 text-muted-foreground group-open:rotate-0"
            />
            {t('apps.controlPanel.inheritedAgents', '经主人继承的 agent')}
          </summary>
          <p className="mt-2 text-[12px] text-muted-foreground">
            {t(
              'apps.controlPanel.inheritedAgentsHint',
              '这些 agent 的主人有本应用的权限，agent 跟随主人的级别；要收回，请调整主人的权限。',
            )}
          </p>
          <ul className="mt-2 divide-y divide-border-soft rounded-lg border border-border-soft">
            {inheritedRows.map((row) => (
              <li
                key={row.memberId}
                className="flex items-center justify-between gap-3 px-3 py-2"
                data-testid={`app-access-inherited-${row.memberId}`}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px] text-foreground">
                  <span className="truncate">{memberName(row)}</span>
                  <AgentBadge />
                  {row.inheritedFrom && (
                    <span className="truncate text-[12px] text-muted-foreground">
                      {t('apps.controlPanel.inheritedFrom', '经 {{owner}} 继承', {
                        owner: row.inheritedFrom.displayName ?? row.inheritedFrom.actorId,
                      })}
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-[11.5px] text-muted-foreground">
                  {t(`apps.controlPanel.permission.${row.permissionLevel}`, row.permissionLevel)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {candidates.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border-soft pt-4">
          <div
            role="group"
            aria-label={t('apps.controlPanel.grantKind', '授权对象')}
            className="flex h-9 shrink-0 items-center gap-0.5 rounded-[7px] border border-border p-0.5"
          >
            {GRANT_KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                aria-pressed={grantKind === kind}
                data-testid={`app-access-kind-${kind}`}
                disabled={saving}
                onClick={() => {
                  setGrantKind(kind)
                  setMemberPickerOpen(false)
                }}
                className={cn(
                  'flex h-full items-center gap-1 rounded-[5px] px-2.5 text-[12.5px] transition-colors',
                  grantKind === kind
                    ? 'bg-selected font-semibold text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {kind === 'agent' && <Bot className="h-3.5 w-3.5" />}
                {kind === 'member' ? t('apps.controlPanel.kindMember', '人') : t('apps.controlPanel.kindAgent', 'Agent')}
                <span className="font-mono text-[10.5px] tabular-nums text-faint">{countByKind[kind]}</span>
              </button>
            ))}
          </div>
          <Popover open={memberPickerOpen} onOpenChange={setMemberPickerOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                role="combobox"
                aria-expanded={memberPickerOpen}
                data-testid="app-access-member-picker"
                disabled={saving}
                className="h-9 min-w-[180px] flex-1 justify-between rounded-[7px] px-3 text-[13px] font-normal"
              >
                <span className="truncate">
                  {pickable.find((m) => m.id === grantMemberId)?.displayName ??
                    (grantKind === 'agent'
                      ? t('apps.controlPanel.pickAgent', '选择 agent')
                      : t('apps.controlPanel.pickPerson', '选择成员'))}
                </span>
                <ChevronDown className="h-4 w-4 shrink-0 text-faint" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-[var(--radix-popover-trigger-width)] p-0">
              <Command>
                <CommandInput
                  placeholder={
                    grantKind === 'agent'
                      ? t('apps.controlPanel.searchAgent', '搜索 agent…')
                      : t('apps.controlPanel.searchMember', '搜索成员…')
                  }
                />
                <CommandList>
                  <CommandEmpty>{t('apps.controlPanel.noMatchingMembers', '没有匹配的成员')}</CommandEmpty>
                  {kindCandidates.map((m) => (
                    <CommandItem
                      key={m.id}
                      value={m.id}
                      keywords={[m.displayName]}
                      disabled={!m.connected}
                      onSelect={() => {
                        if (!m.connected) return
                        setGrantMemberId(m.id)
                        setMemberPickerOpen(false)
                      }}
                      title={
                        m.connected
                          ? undefined
                          : t('apps.controlPanel.agentNotConnected', '这个 agent 还没连上，连上后才能授权')
                      }
                      className="text-[13px]"
                    >
                      <Check className={m.id === grantMemberId ? 'opacity-100' : 'opacity-0'} />
                      <span className="truncate">{m.displayName}</span>
                      {m.actorType === 'agent' && <AgentBadge />}
                    </CommandItem>
                  ))}
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          <Select
            value={grantLevel}
            onValueChange={(v) => setGrantLevel(v as AppPermissionLevel)}
            disabled={saving}
          >
            <SelectTrigger className="h-9 w-[110px] rounded-[7px] font-mono text-[11.5px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PERMISSION_LEVELS.map((level) => (
                <SelectItem key={level} value={level} className="font-mono text-[11.5px]">
                  {t(`apps.controlPanel.permission.${level}`, level)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="sm"
            className="h-9 rounded-[7px] text-[13px]"
            disabled={saving || !grantMemberId}
            onClick={() => void grant()}
            data-testid="app-access-grant"
          >
            {t('apps.controlPanel.grantAccess', '授权')}
          </Button>
        </div>
      )}
    </div>
  )
}

function AgentBadge() {
  const { t } = useTranslation()
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] bg-surface-2 px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
      <Bot className="h-3 w-3" />
      {t('apps.controlPanel.agentBadge', 'agent')}
    </span>
  )
}
