import * as React from "react"
import { useTranslation } from "react-i18next"
import { Search, SquarePen, PanelLeftIcon, Settings, ChevronUp, Mail, CalendarDays, LogOut, Users, Trophy, QrCode } from "lucide-react"

import { useSessionStore } from "@/stores/session-store"
import { useUIStore } from "@/stores/ui"
import { useCronStore } from "@/stores/cron"
import { useAuthStore } from "@/stores/auth-store"
import { isSsoPlaceholderEmail } from "@/lib/auth/sso-identity"
import { useCurrentTeamStore } from "@/stores/current-team"
import { useActorDirectory } from "@/stores/actor-directory-store"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  useSidebar,
} from "@/components/ui/sidebar"
import { cn, isTauri } from "@/lib/utils"
import { isMacPlatform } from "@/lib/platform"
import { sidebarSearchWithShortcutLabel } from "@/lib/platform-labels"
import { Button } from "@/components/ui/button"
import { AnimatedClock } from "@/components/ui/animated-clock"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { TrafficLights } from "@/components/ui/traffic-lights"
import { useSessionListActivityMap } from "@/hooks/use-session-list-activity-map"
import { SessionSearchDialog } from "@/components/sidebar/session-search-dialog"
import { DeviceLoginDialog } from "@/components/sidebar/DeviceLoginDialog"
import { SessionDetailDialog, type SessionDetailListHints } from "@/components/sidebar/SessionDetailDialog"
import { NavRail } from "@/components/sidebar/NavRail"
import { LocalDaemonCard } from "@/components/sidebar/LocalDaemonCard"
import { RailLocalDaemonEntry } from "@/components/sidebar/RailLocalDaemonEntry"
import { SIDEBAR_INTERACTIVE_CURSOR } from "@/components/sidebar/sidebar-interactive-cursor"
import { useMqttConnected } from "@/hooks/use-mqtt-connected"
import { recoverMqttConnection } from "@/stores/mqtt-reconnect"
import {
  NavRailModeContext,
  isRailMode,
  useNavRailMode,
  type NavRailMode,
} from "@/components/sidebar/nav-rail-mode"
import { useLayoutBreakpoint } from "@/hooks/use-layout-breakpoint"

/** Sidebar collapse / expand control (sidebar header, and second-column headers while the sidebar is collapsed or a drawer). */
export function SidebarCollapseToggle({ className }: { className?: string }) {
  const { t } = useTranslation()
  const { toggleSidebar, isMobile, openMobile, open, hasSidebar } = useSidebar()
  const expanded = isMobile ? openMobile : open
  // Inline, closing the sidebar narrows it to the icon rail rather than hiding
  // it, so the two directions are "back to the rail" and "keep it open".
  const label = isMobile
    ? expanded
      ? t("navigation.collapseSidebar", "Collapse sidebar")
      : t("navigation.expandSidebar", "Expand sidebar")
    : expanded
      ? t("navigation.collapseToRail", "Collapse to icons")
      : t("navigation.pinSidebar", "Keep sidebar open")
  if (!hasSidebar) return null
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn("h-7 w-7 text-muted-foreground hover:text-foreground", className)}
      onClick={toggleSidebar}
      title={label}
      aria-label={label}
    >
      <PanelLeftIcon className="h-4 w-4" />
    </Button>
  )
}

/** Search, scheduled-session filter, and new chat — used below quick links in workspace sidebar or in collapsed main header. */
export function SidebarSecondarySessionActions({
  className,
  includeSearchDialog = true,
  /** When true, only the new-chat control is shown (workspace shell + collapsed sidebar inset header). */
  newChatOnly = false,
  /** In sidebar: full-width rounded new-chat row; search/cron stay on a line above, right-aligned. */
  newChatVariant = "compact",
}: {
  className?: string
  /** When false, omit the dialog + global ⌘K handler (use if another instance already owns search, e.g. collapsed header vs expanded sidebar). */
  includeSearchDialog?: boolean
  newChatOnly?: boolean
  newChatVariant?: "compact" | "sidebarWide"
}) {
  const { t } = useTranslation()
  const showCronSessions = useCronStore(s => s.showCronSessions)
  const toggleShowCronSessions = useCronStore(s => s.toggleShowCronSessions)
  const [searchOpen, setSearchOpen] = React.useState(false)

  const showSearchAndCron = !newChatOnly
  const effectiveIncludeSearchDialog = includeSearchDialog && showSearchAndCron

  React.useEffect(() => {
    if (!effectiveIncludeSearchDialog) return
    const down = (e: KeyboardEvent) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setSearchOpen((open) => !open)
      }
    }
    document.addEventListener('keydown', down)
    return () => document.removeEventListener('keydown', down)
  }, [effectiveIncludeSearchDialog])

  const handleNewSession = () => {
    useUIStore.getState().startNewChat()
  }

  const newChatLabel = t("chat.newChat", "New Chat")
  const useWideNewChat = newChatVariant === "sidebarWide" && !newChatOnly

  /** Match sidebar surface (#fff light); border uses `secondary` (same fill as New Chat) so edge reads as that gray, not page `background`. */
  const workspaceToolbarSquareBtn =
    "h-7 w-7 shrink-0 rounded-lg border border-secondary !bg-sidebar p-0 font-normal shadow-none disabled:opacity-40 dark:!bg-sidebar"

  const searchCronRow = showSearchAndCron ? (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-7 w-7 text-muted-foreground hover:text-foreground disabled:opacity-40"
        onClick={() => includeSearchDialog && setSearchOpen(true)}
        title={sidebarSearchWithShortcutLabel(t)}
      >
        <Search className="h-4 w-4" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={cn(
          "h-7 w-7 transition-colors disabled:opacity-40",
          showCronSessions
            ? "text-foreground bg-muted"
            : "text-muted-foreground hover:text-foreground"
        )}
        onClick={toggleShowCronSessions}
        title={showCronSessions ? t('sidebar.showAllSessions', 'Show all sessions') : t('sidebar.showCronSessions', 'Show scheduled sessions')}
      >
        <AnimatedClock className="h-4 w-4" animate={showCronSessions} />
      </Button>
    </>
  ) : null

  const newChatCompactIcon = (
    <Button
      variant="ghost"
      size="icon"
      className="h-7 w-7 text-muted-foreground hover:text-foreground disabled:opacity-40"
      onClick={handleNewSession}
      title={newChatLabel}
    >
      <SquarePen className="h-4 w-4" />
    </Button>
  )

  return (
    <>
      {effectiveIncludeSearchDialog && (
        <SessionSearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
      )}
      {useWideNewChat ? (
        <div className={cn("flex w-full items-stretch gap-1.5", className)}>
          <Button
            variant="secondary"
            className="h-7 min-w-0 flex-1 justify-center gap-1.5 rounded-lg px-2.5 text-xs font-normal shadow-none disabled:opacity-40"
            onClick={handleNewSession}
            title={newChatLabel}
          >
            <SquarePen className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{newChatLabel}</span>
          </Button>
          {showSearchAndCron && (
            <>
              <Button
                variant="outline"
                className={cn(
                  workspaceToolbarSquareBtn,
                  "text-muted-foreground hover:!bg-muted/30",
                )}
                onClick={() => includeSearchDialog && setSearchOpen(true)}
                title={sidebarSearchWithShortcutLabel(t)}
              >
                <Search className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="outline"
                className={cn(
                  workspaceToolbarSquareBtn,
                  "hover:!bg-muted/30",
                  showCronSessions
                    ? "!bg-secondary/35 text-foreground"
                    : "text-muted-foreground",
                )}
                onClick={toggleShowCronSessions}
                title={showCronSessions ? t('sidebar.showAllSessions', 'Show all sessions') : t('sidebar.showCronSessions', 'Show scheduled sessions')}
              >
                <AnimatedClock className="h-3.5 w-3.5" animate={showCronSessions} />
              </Button>
            </>
          )}
        </div>
      ) : (
        <div className={cn("flex items-center gap-0.5", className)}>
          {searchCronRow}
          {newChatCompactIcon}
        </div>
      )}
    </>
  )
}

function SidebarUserAccountMenu() {
  const { t, i18n } = useTranslation()
  const authSession = useAuthStore((s) => s.session)
  const signOut = useAuthStore((s) => s.signOut)
  const currentTeam = useCurrentTeamStore((s) => s.team)
  const currentMember = useCurrentTeamStore((s) => s.currentMember)
  const openSettings = useUIStore((s) => s.openSettings)
  // The desktop app's *own* MQTT link. Distinct from the daemon's MQTT link,
  // which the LocalDaemonCard dot reports — see #522. Only surfaced when it is
  // known to be down; `null` (still probing) shows nothing.
  const appMqttConnected = useMqttConnected()
  const appMqttDown = appMqttConnected === false
  const { actors: directoryActors } = useActorDirectory()
  const [failedAvatarUrls, setFailedAvatarUrls] = React.useState<string[]>([])
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [deviceLoginOpen, setDeviceLoginOpen] = React.useState(false)
  const rail = isRailMode(useNavRailMode())

  if (!authSession) return null

  const meta = authSession.user.userMetadata ?? undefined
  // The photo set on your own contact profile wins over the sign-in provider's.
  // It comes from the directory, which the upload patches, so a new photo shows
  // here straight away. A picture that fails to load drops to the next one.
  const memberAvatarUrl = currentMember
    ? directoryActors.find((a) => a.id === currentMember.id)?.avatar_url ?? null
    : null
  const providerAvatarUrl = typeof meta?.avatar_url === 'string' ? meta.avatar_url : null
  const avatarUrl =
    [memberAvatarUrl, providerAvatarUrl].find((url) => !!url && !failedAvatarUrls.includes(url)) ?? null
  // Enterprise sign-in accounts carry an internal, never-mailed address; show
  // nothing rather than a uuid.
  const email = isSsoPlaceholderEmail(authSession.user.email) ? "" : authSession.user.email || ""
  const fallbackName =
    (typeof meta?.full_name === 'string' && meta.full_name) ||
    (typeof meta?.name === 'string' && meta.name) ||
    (email ? email.split("@")[0] : "") ||
    t("common.user", "User")
  const userName = currentMember?.displayName || fallbackName
  const joinedAt = (() => {
    const value = currentMember?.joinedAt
    if (!value) return t("common.notAvailable", "Not available")
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return t("common.notAvailable", "Not available")
    return new Intl.DateTimeFormat(i18n?.language || undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(date)
  })()

  return (
    <>
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            "min-w-0 rounded-lg text-ink-2 hover:bg-black/[0.04] hover:text-foreground",
            rail
              ? "h-8 w-full justify-center px-0"
              : "h-8 shrink max-w-full gap-1.5 px-2 text-[12px]",
          )}
          title={rail ? userName : undefined}
          data-testid="sidebar-user-menu-trigger"
        >
          <span className={cn("relative flex shrink-0", rail ? "h-5 w-5" : "h-4 w-4")}>
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt=""
                className="h-full w-full rounded-full object-cover"
                onError={() => setFailedAvatarUrls((urls) => [...urls, avatarUrl])}
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center rounded-full bg-muted text-[9px] font-medium text-foreground">
                {(userName?.[0] || "?").toUpperCase()}
              </div>
            )}
            {appMqttDown ? (
              <span
                role="status"
                aria-label={t('sidebar.appMqttDisconnected', 'Cannot reach the messaging server')}
                data-testid="sidebar-app-mqtt-dot"
                className="absolute -right-0.5 -top-0.5 h-[6px] w-[6px] rounded-full bg-coral ring-1 ring-paper"
              />
            ) : null}
          </span>
          <span className={rail ? "sr-only" : "min-w-0 truncate"}>{userName}</span>
          {rail ? null : <ChevronUp className="h-3.5 w-3.5 shrink-0" />}
        </Button>
      </DropdownMenuTrigger>
      {/* Opens beside the sidebar, bottom-aligned with the trigger, rather
          than over the sidebar — on the rail and in the full list alike. The
          offset clears the footer's inset (6px on the rail, 10px in the list)
          so the menu starts the same 6px past the sidebar's edge in both. */}
      <DropdownMenuContent
        align="end"
        side="right"
        sideOffset={rail ? 12 : 16}
        className="w-72 p-2"
      >
        <DropdownMenuLabel className="px-2 py-1">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">{userName}</div>
            {/* Sign this account in on a phone by QR code (#2322). */}
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                setDeviceLoginOpen(true)
              }}
              title={t("deviceLogin.entry", "Sign in on your phone")}
              aria-label={t("deviceLogin.entry", "Sign in on your phone")}
              data-testid="sidebar-device-login-trigger"
              className="flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground transition-colors hover:bg-black/[0.05] hover:text-foreground"
            >
              <QrCode className="h-4 w-4" />
              {/* A bare QR icon gave no hint what it was for. */}
              <span>{t("deviceLogin.entryShort", "Phone sign-in")}</span>
            </button>
          </div>
          {currentMember?.role && (
            <div className="mt-0.5 font-mono text-[11px] font-normal text-muted-foreground">
              {currentMember.role}
            </div>
          )}
        </DropdownMenuLabel>
        {appMqttDown ? (
          <>
            <DropdownMenuSeparator />
            <button
              type="button"
              onClick={() => {
                void recoverMqttConnection()
                openSettings('general')
              }}
              data-testid="sidebar-app-mqtt-notice"
              className="flex w-full items-start gap-2 rounded-[8px] px-2 py-1.5 text-left transition-colors hover:bg-[color:var(--coral-soft)]/40"
            >
              <span
                aria-hidden
                className="mt-[5px] inline-block h-2 w-2 shrink-0 rounded-full bg-coral"
              />
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block text-[12px] font-semibold text-foreground">
                  {t('sidebar.appMqttDisconnected', 'Cannot reach the messaging server')}
                </span>
                <span className="block text-[11px] text-muted-foreground">
                  {t('sidebar.appMqttDisconnectedHint', 'Tap to retry or configure the server')}
                </span>
              </span>
            </button>
          </>
        ) : null}
        <DropdownMenuSeparator />
        <div className="space-y-1 px-2 py-1.5 text-[12px]">
          {email ? (
            <div className="flex items-start gap-2">
              <Mail className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <div className="text-faint">{t("auth.email", "Email")}</div>
                <div className="truncate font-mono text-[11px] text-foreground">
                  {email}
                </div>
              </div>
            </div>
          ) : null}
          <div className="flex items-start gap-2">
            <Users className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="text-faint">{t("settings.team.teamName", "Team name")}</div>
              <div className="truncate text-foreground">
                {currentTeam?.name || t("common.notAvailable", "Not available")}
              </div>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <CalendarDays className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <div className="text-faint">{t("settings.team.joinedAt", "Joined")}</div>
              <div className="font-mono text-[11px] text-foreground">{joinedAt}</div>
            </div>
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => openSettings('leaderboard')}>
          <Trophy className="mr-2 h-4 w-4" />
          {t('settings.nav.leaderboard', 'Team Leaderboard')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => { void signOut('user_menu') }} variant="destructive">
          <LogOut className="mr-2 h-4 w-4" />
          {t('common.signOut', 'Sign out')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <DeviceLoginDialog open={deviceLoginOpen} onOpenChange={setDeviceLoginOpen} />
    </>
  )
}

/** As a drawer, the sidebar is a way to get somewhere: once the user has gone
 * there — picked a section, opened a session, left for another view — it gets
 * out of the way. Inline it stays put, as before. */
function useCloseDrawerOnNavigate(onPickSection?: () => void) {
  const { isMobile, openMobile, setOpenMobile } = useSidebar()
  const sidebarFilter = useUIStore(s => s.sidebarFilter)
  const currentView = useUIStore(s => s.currentView)
  const activeSessionId = useSessionStore(s => s.activeSessionId)
  const seen = React.useRef({ sidebarFilter, currentView, activeSessionId })

  React.useEffect(() => {
    const prev = seen.current
    seen.current = { sidebarFilter, currentView, activeSessionId }
    if (!isMobile || !openMobile) return
    const filterChanged = prev.sidebarFilter !== sidebarFilter
    if (!filterChanged && prev.currentView === currentView && prev.activeSessionId === activeSessionId) return
    setOpenMobile(false)
    // 'all' is the session list, which opening a session or a new chat also
    // resets to; only a section that needs the second column to be seen asks
    // for it.
    if (filterChanged && sidebarFilter.kind !== 'all') onPickSection?.()
  }, [sidebarFilter, currentView, activeSessionId, isMobile, openMobile, setOpenMobile, onPickSection])
}

export function AppSidebar({
  className,
  onPickSection,
  ...props
}: React.ComponentProps<typeof Sidebar> & {
  /** Called when a section is picked from the drawer, for layouts where the
   * second column it fills is not on screen. */
  onPickSection?: () => void
}) {
  const { t } = useTranslation()
  const activeSessionId = useSessionStore(s => s.activeSessionId)
  useCloseDrawerOnNavigate(onPickSection)
  const sessionActivityMap = useSessionListActivityMap(activeSessionId)
  const teamId = useCurrentTeamStore((s) => s.team?.id ?? null)
  const { open, isMobile, toggleSidebar } = useSidebar()
  // Pinning open is a wide-window affordance: on a medium window the full list
  // would leave the chat too little room, so it stays a rail there.
  const canPin = useLayoutBreakpoint() === "wide"
  // Unpinned on a desktop window, the first column is a fixed rail of tiles —
  // icon over label — so every destination is readable without hovering.
  const rail = !isMobile && !open
  const mode: NavRailMode = rail ? "rail" : "list"
  const pinLabel = t("navigation.pinSidebar", "Keep sidebar open")

  const [detailSessionId, setDetailSessionId] = React.useState<string | null>(null)
  const [detailHints, setDetailHints] = React.useState<SessionDetailListHints | null>(null)

  const openSettings = useUIStore(s => s.openSettings)

  const handleSelectSession = (id: string) => {
    useUIStore.getState().switchToSession(id)
  }

  const settingsLabel = t('common.settings', 'Settings')
  // Only macOS Tauri windows overlay traffic lights into the top-left of the
  // webview. On Windows/Linux (native title bar above the page), rail mode puts
  // the pin toggle in the footer, so an h-12 SidebarHeader would be 48px of
  // empty dead air above 新聊天.
  const hasOverlayTrafficLights = isTauri() && isMacPlatform()
  const showSidebarHeader = hasOverlayTrafficLights || (!rail && (canPin || isMobile))

  return (
    <Sidebar
      variant="sidebar"
      collapsible="icon"
      className={cn(
        SIDEBAR_INTERACTIVE_CURSOR,
        className,
      )}
      data-nav-mode={mode}
      {...props}
    >
      <SessionDetailDialog
        sessionId={detailSessionId}
        teamId={teamId}
        hints={detailHints}
        activity={detailSessionId ? sessionActivityMap.get(detailSessionId) : undefined}
        activeSessionId={activeSessionId}
        onOpenChange={(open) => {
          if (!open) {
            setDetailSessionId(null)
            setDetailHints(null)
          }
        }}
        onOpenSession={handleSelectSession}
      />
      <NavRailModeContext.Provider value={mode}>
      <div className="flex h-full flex-col overflow-hidden">
        {/* Header: custom traffic lights (macOS Tauri) or collapse toggle (expanded) */}
        {showSidebarHeader ? (
          <SidebarHeader
            className="flex-row items-center h-12 shrink-0 px-2 pt-0 pb-0"
            data-tauri-drag-region
          >
            <TrafficLights />
            {/* Flexible drag region */}
            <div className="flex-1" data-tauri-drag-region />
            {/* The traffic lights fill the collapsed rail's header, so the pin
                control only shows once the rail has widened. */}
            {!rail && (canPin || isMobile) ? <SidebarCollapseToggle /> : null}
          </SidebarHeader>
        ) : null}

        <SidebarContent className={cn("overflow-hidden", !showSidebarHeader && "pt-2.5")}>
          <NavRail />
        </SidebarContent>

        {rail ? (
          <SidebarFooter className="gap-0.5 px-1.5 pb-3 pt-1">
            {/* Icons only down here, stacked tight: settings and the account
                are found by their glyphs, and the room goes to the
                destinations above. The traffic lights fill the rail's header,
                so the control that pins the full sidebar open lives here. */}
            {canPin ? (
              <button
                type="button"
                onClick={toggleSidebar}
                title={pinLabel}
                aria-label={pinLabel}
                className="flex h-8 w-full items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-black/[0.04] hover:text-foreground"
              >
                <PanelLeftIcon className="h-4 w-4" />
              </button>
            ) : null}
            {/* The team card has no room on the rail; its agent sits here and
                opens the card on click. */}
            <RailLocalDaemonEntry />
            <button
              type="button"
              onClick={() => openSettings()}
              title={settingsLabel}
              aria-label={settingsLabel}
              className="flex h-8 w-full items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-black/[0.04] hover:text-foreground"
            >
              <Settings className="h-4 w-4" />
            </button>
            <SidebarUserAccountMenu />
          </SidebarFooter>
        ) : (
        <SidebarFooter className="gap-2 px-2.5 pb-2 pt-1">
          <LocalDaemonCard />

            <div className="flex min-w-0 items-center justify-between gap-1 overflow-hidden">
              <Button
                variant="ghost"
                size="sm"
                className="h-8 shrink-0 gap-1.5 rounded-lg px-2 text-[12px] text-ink-2 hover:bg-black/[0.04] hover:text-foreground"
                onClick={() => openSettings()}
              >
                <Settings className="h-3.5 w-3.5 shrink-0" />
                {settingsLabel}
              </Button>
              <div className="min-w-0 overflow-hidden">
                <SidebarUserAccountMenu />
              </div>
            </div>

        </SidebarFooter>
        )}
      </div>
      </NavRailModeContext.Provider>
    </Sidebar>
  )
}
