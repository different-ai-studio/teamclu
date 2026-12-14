import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAuthStore, type AuthClaimResult } from "@/stores/auth-store";
import { useCurrentTeamStore, readCachedCurrentTeam } from "@/stores/current-team";
import { getBackend } from "@/lib/backend";
import { isTauri, removeStartupSkeleton } from "@/lib/utils";
import { isChromeExtension } from "@/lib/config/platform";
import { devSkipDaemonOnboarding } from "@/lib/config/dev-onboarding-flags";
import { resolveDefaultDisplayName } from "@/lib/actor/default-display-name";
import { DesktopOnboarding } from "./DesktopOnboarding";
import { LoginScreen } from "./LoginScreen";
import { isLocaleLocked, availableLanguages } from "@/lib/i18n";
import { LanguageStep } from "@/components/onboarding/LanguageStep";
import { useOnboardingStore } from "@/stores/onboarding";
import { DaemonOnboardingWizard } from "@/components/auth/DaemonOnboardingWizard";
import { GateHold } from "@/components/auth/GateHold";
import { TeamBootstrapErrorScreen } from "@/components/auth/TeamBootstrapErrorScreen";
import { useDaemonOnboardingStore } from "@/stores/daemon-onboarding";
import { markLocalAgentInstallPending, useLocalAgentInstallStore } from "@/stores/local-agent-install";
import { refreshSession } from "@/lib/auth";
import { CloudApiError } from "@/lib/backend/cloud-api/http";
import { humanizeFcError } from "@/lib/team/fc-error";
import { markStartup } from "@/lib/telemetry/startup-perf";
import { TeamPicker } from "./TeamPicker";
import { PendingInvitesDialog } from "@/components/auth/PendingInvitesDialog";
import { extensionTeamOnboarding } from "@/lib/config/build-config";
import { isExtensionAutoCreateTeamEnabled } from "@/lib/config/extension-auto-create-team";
import { NoTeamScreen } from "./NoTeamScreen";
import { NameYourTeamScreen } from "./NameYourTeamScreen";
import { IdentityPickerScreen } from "./IdentityPickerScreen";
import { useWebView2Gate } from "@/lib/auth/webview2-runtime";
import { WebView2UpdateScreen } from "./WebView2UpdateScreen";
import { useInviteLinkConfirmation } from "@/lib/team/invite-link-confirmation";
import { useJoinLinkConfirmation } from "@/lib/team/join-link-confirmation";
import {
  clearSuccessfulJoinLinkRedeem,
  currentJoinLinkRedeem,
  JoinLinkHttpError,
  joinLinkGoneMessage,
  redeemAcceptedJoinLinkOnce,
  successfulJoinLinkRedeem,
} from "@/lib/team/join-link";
import { getFreshAccessToken } from "@/lib/auth/session-store";
import type { MembershipTeam } from "@/lib/backend";
import { useShallow } from "zustand/react/shallow";

/** A one-option "choice" is noise: single-locale builds skip the language step
 *  entirely rather than showing a screen with nothing to decide. */
const canChooseLanguage = !isLocaleLocked && availableLanguages.length > 1;

/** Desktop already asks before sign-in. The extension shares that first-run
 *  question so a side-panel user can confirm or override the system locale
 *  before the login screen. Plain web is left alone: it is not this change's
 *  surface and still follows the persisted or system language. */
function shouldAskLanguageOnThisSurface(): boolean {
  return isTauri() || isChromeExtension();
}

interface AuthGateProps {
  children: React.ReactNode;
}

type BootstrapState =
  | "idle"
  | "checking"
  | "ready"
  | "need_team_name"
  | "no_team"
  | "error";

function memberTeams(teams: MembershipTeam[]): MembershipTeam[] {
  return teams.filter((team) => team.isMember !== false);
}

/** True when the user must explicitly pick: several teams, or a joinable public one. */
/**
 * The login chooser offers only the signed-in account's org. Membership comes
 * back phone-wide (every identity sharing the phone), so without this, picking
 * an account — in the phone account picker or the admin console's 快捷登录 —
 * changes nothing about which teams follow. No row flagged means the server
 * could not name a home org, or none of these teams are in it: show them all.
 *
 * Only the choice is narrowed. A remembered team is still looked up in the
 * full list: sign-out clears it, so it only survives a relaunch, where it is a
 * cross-org switch the user made in Settings and must not be undone.
 */
export function narrowToHomeOrg(teams: MembershipTeam[]): MembershipTeam[] {
  const home = teams.filter((team) => team.inHomeOrg === true);
  return home.length > 0 ? home : teams;
}

function needsTeamPicker(teams: MembershipTeam[]): boolean {
  return memberTeams(teams).length > 1 || teams.some((team) => team.isMember === false);
}

/**
 * The team to enter without asking. A remembered team OUTRANKS the picker: the
 * user already made that choice on a previous launch, and re-asking every cold
 * start is the bug this ordering fixes.
 *
 * Checking `needsTeamPicker` first (as this did) made the remembered id dead
 * code — anyone with 2+ memberships, or with a single joinable public team in
 * their org (every org has an org-named public default team since #959), got
 * the picker on every launch with "Last used" as a badge and nothing more.
 *
 * The picker therefore only appears when there is no usable history: a genuine
 * first login, or a remembered team the user is no longer a member of.
 * Switching afterwards is Settings → General → switch team.
 */
function pickAutoRestoreTarget(
  teams: MembershipTeam[],
  lastUsedTeamId: string | null,
): MembershipTeam | undefined {
  const members = memberTeams(teams);
  const remembered = lastUsedTeamId
    ? members.find((team) => team.id === lastUsedTeamId)
    : undefined;
  if (remembered) return remembered;
  const choices = narrowToHomeOrg(teams);
  if (needsTeamPicker(choices)) return undefined;
  const choiceMembers = memberTeams(choices);
  return choiceMembers.length === 1 ? choiceMembers[0] : undefined;
}

export function AuthGate({ children }: AuthGateProps) {
  const { session, loading, authFlow, hydrate, signOut } = useAuthStore(
    useShallow((s) => ({ session: s.session, loading: s.loading, authFlow: s.authFlow, hydrate: s.hydrate, signOut: s.signOut })),
  );
  // Several identities (one per org) behind this sign-in: pick one first. The
  // choice swaps the session, so bootstrap waits for it.
  const { identityChoices, chooseIdentity, authError } = useAuthStore(
    useShallow((s) => ({ identityChoices: s.identityChoices, chooseIdentity: s.chooseIdentity, authError: s.errorMessage })),
  );
  const [bootstrap, setBootstrap] = useState<BootstrapState>("idle");
  const [creatingFirstTeam, setCreatingFirstTeam] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapNonce, setBootstrapNonce] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [checkingNoTeamInvites, setCheckingNoTeamInvites] = useState(false);
  const [authHydrated, setAuthHydrated] = useState(false);
  const bootstrappedUserId = useRef<string | null>(null);
  const savedTeamRestoreUserId = useRef<string | null>(null);

  // First-run onboarding: the language, asked once before sign-in. Installing
  // the runtime is the daemon wizard's job (#1250) — it runs after sign-in and
  // re-checks the daemon's doctor on every launch, so nothing is cached here.
  const onboardingLanguageAck = useOnboardingStore((s) => s.languageAck);
  const markOnboardingLanguageAck = useOnboardingStore((s) => s.markLanguageAck);
  // Resolved while the language step is up, so answering it does not wait on
  // another probe. A current runtime is `skip` and changes nothing below.
  const webview2Gate = useWebView2Gate();

  const daemonStatus = useDaemonOnboardingStore((s) => s.status);
  const daemonLoaded = useDaemonOnboardingStore((s) => s.loaded);
  // The one remaining question in onboarding: name a brand-new agent for this
  // machine. It must hold the gate, or the shell would render behind the prompt.
  const daemonAwaitingName = useDaemonOnboardingStore((s) => !!s.pendingName);
  const currentTeamId = useCurrentTeamStore((s) => s.team?.id ?? null);
  const installGateSkipped = useLocalAgentInstallStore(
    (s) => !!currentTeamId && s.gateSkippedTeamId === currentTeamId,
  );
  const [daemonOnboardingAck, setDaemonOnboardingAck] = useState(() => devSkipDaemonOnboarding());

  // Multi-team (cross-org) picker. Match iOS onboarding: restore the last team
  // the user entered when it is still a membership, activate it to mint an
  // org-scoped JWT, and only ask on a first multi-team login.
  const [myTeams, setMyTeams] = useState<MembershipTeam[] | null>(null);
  const [teamChosen, setTeamChosen] = useState(false);
  const [teamChoiceResolved, setTeamChoiceResolved] = useState(false);
  // The team this user last entered (persisted from a prior session). Captured
  // before team-bootstrap can overwrite the cache, so the picker can badge it
  // "Last used". Null on a genuinely-first login (no history).
  const [lastUsedTeamId, setLastUsedTeamId] = useState<string | null>(null);
  const [joinLinkNotice, setJoinLinkNotice] = useState<string | null>(null);
  // Team discovery must not race a link invite claim. The claim enters the
  // invited team and clears the token asynchronously; keeping the promise in
  // a ref lets the bootstrap effect await the exact in-flight operation even
  // when React re-runs effects in StrictMode.
  const inviteClaimPromise = useRef<Promise<AuthClaimResult | null> | null>(null);
  // Set when a join finishes bootstrap via enterTeam. Cleared on sign-out so
  // the next login still refreshes the daemon.
  const joinSkipsDaemonRefresh = useRef(false);

  // Re-evaluate the picker on every login: clear the pick flag + cached list
  // whenever the signed-in user changes.
  useEffect(() => {
    setTeamChosen(false);
    setTeamChoiceResolved(false);
    savedTeamRestoreUserId.current = null;
    setMyTeams(null);
    // Capture the genuine last-used team (persisted by a prior session) NOW,
    // before the team-bootstrap effect below adopts a team and overwrites the
    // cache. Guard on teamUserId so one user's cache never leaks into another's.
    const cached = readCachedCurrentTeam();
    setLastUsedTeamId(
      cached && cached.teamUserId === session?.user?.id ? cached.team?.id ?? null : null,
    );
  }, [session?.user?.id]);

  // After login + team-bootstrap ready, refresh the discoverable selection
  // source. Bootstrap normally supplies it already; this also catches an
  // invite claim that completed while the gate was resolving.
  useEffect(() => {
    if (!session || bootstrap !== "ready" || teamChosen) return;
    let cancelled = false;
    void (async () => {
      try {
        const teams = await getBackend().teams.listAllMyTeams();
        if (!cancelled) setMyTeams(teams);
      } catch (e) {
        console.warn("[AuthGate] listAllMyTeams failed", e);
        if (!cancelled) setMyTeams([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [session, bootstrap, teamChosen]);

  // iOS persists `activeTeamID` and explicitly activates it at the next
  // bootstrap. Do the same on every client (desktop + extension/web): the
  // refresh token returned by activate carries the selected org, so merely
  // restoring a local cache is not enough.
  useEffect(() => {
    if (!session || bootstrap !== "ready" || myTeams === null || teamChoiceResolved) {
      return;
    }

    const target = pickAutoRestoreTarget(myTeams, lastUsedTeamId);
    if (!target) {
      setTeamChoiceResolved(true);
      return;
    }
    if (savedTeamRestoreUserId.current === session.user.id) return;
    savedTeamRestoreUserId.current = session.user.id;

    const userId = session.user.id;
    void (async () => {
      const pendingJoin = currentJoinLinkRedeem();
      if (pendingJoin) {
        try {
          await pendingJoin;
        } catch {
          // A failed join still restores the membership this user already had.
        }
      }
      if (successfulJoinLinkRedeem()) {
        if (useAuthStore.getState().session?.user.id === userId) {
          setTeamChosen(true);
          setTeamChoiceResolved(true);
        }
        return;
      }
      try {
        await useCurrentTeamStore.getState().switchToTeam(target.id);
        if (useAuthStore.getState().session?.user.id === userId) setTeamChosen(true);
      } catch (error) {
        // Keep the picker available if the remembered team was removed or the
        // activation request failed; this matches iOS falling back to selection.
        console.warn("[AuthGate] saved-team activation failed", error);
      } finally {
        if (useAuthStore.getState().session?.user.id === userId) setTeamChoiceResolved(true);
      }
    })();
  }, [session, bootstrap, myTeams, lastUsedTeamId, teamChoiceResolved]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve(hydrate()).finally(() => {
      if (!cancelled) setAuthHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, [hydrate]);

  useEffect(() => {
    markStartup("authgate:mount");
  }, []);

  // Keyed on the signed-in user, not the session object: auth-store replaces
  // `session` on every auth event (initial events, hourly token refresh), and
  // each re-run was a full daemon refresh plus a default-workspace
  // re-registration — 3 back-to-back at cold start in a field diag. Sign-in
  // and account switches still change the id and re-run this.
  const sessionUserId = session?.user?.id ?? null;
  useEffect(() => {
    // A join already called enterTeam. Refresh here rebinds the daemon, which
    // is the switchToTeam side effect this path must not repeat.
    if (joinSkipsDaemonRefresh.current) return;
    if (!(isTauri() && sessionUserId && bootstrap === "ready")) return;
    const teamId = useCurrentTeamStore.getState().team?.id;
    if (teamId) markLocalAgentInstallPending(teamId);
    void import("@/lib/daemon/local-agent-install").then((m) =>
      m.refreshDaemonUnlessSkipped(),
    );
  }, [sessionUserId, bootstrap]);

  // Claim a stashed invite once the user signs in with a REAL (non-anonymous)
  // account. Member invites can't be claimed anonymously (enforced server-side
  // in claim_team_invite), so the onboarding stashes the token and routes the
  // user through sign-in; this completes the join afterward.
  const pendingInviteToken = useAuthStore((s) => s.pendingInviteToken);
  // SEC-3: the token the user accepted in the confirmation dialog this run.
  // A stashed token that does not match is asked about, never claimed — that
  // covers a link opened while signed out (stashed by the deep-link handler)
  // and a token left over in localStorage by a previous run alike.
  const confirmedInviteToken = useInviteLinkConfirmation((s) => s.confirmedToken);
  const inviteConfirmed = !!pendingInviteToken && confirmedInviteToken === pendingInviteToken;
  // Which token this mount has already run a claim for. Team bootstrap defers
  // to a pending claim (below), so without this a claim that fails and leaves
  // the token in place would block bootstrap forever and the gate would render
  // nothing. Attempted-once is the condition to stop waiting on — not
  // claimed-successfully.
  const inviteClaimAttempted = useRef<string | null>(null);
  const confirmedJoin = useJoinLinkConfirmation((s) => s.confirmed);
  const joinAttempted = useRef<string | null>(null);
  const joinRedeemPromise = useRef<Promise<unknown> | null>(null);
  const completeJoinBootstrap = () => {
    joinSkipsDaemonRefresh.current = true;
    // Open the Tauri gate without refresh: refresh would rebind this machine's
    // agent onto the joined team. Classification is a read of for-device, so
    // the install card still learns whether this machine has an agent here.
    useDaemonOnboardingStore.setState({ loaded: true });
    setMyTeams([]);
    setTeamChosen(true);
    setTeamChoiceResolved(true);
    setBootstrapError(null);
    setRetrying(false);
    markStartup("team-bootstrap:end");
    setBootstrap("ready");
    const teamId = successfulJoinLinkRedeem()?.teamId?.trim()
      || useCurrentTeamStore.getState().team?.id?.trim()
      || "";
    if (teamId && isTauri()) {
      void import("@/lib/daemon/local-agent-install").then((m) => {
        void m.resolveLocalAgentInstall(teamId);
      });
    }
  };
  const finishIfJoinSucceeded = async (): Promise<boolean> => {
    const pending = currentJoinLinkRedeem();
    if (pending) {
      try {
        await pending;
      } catch {
        // The join effect surfaces revoked, expired, and exhausted links.
      }
    }
    if (!useAuthStore.getState().session) return false;
    if (!successfulJoinLinkRedeem()) return false;
    completeJoinBootstrap();
    return true;
  };
  useEffect(() => {
    if (!session) return;
    if (!confirmedJoin) return;
    if (joinAttempted.current === confirmedJoin.token) return;
    joinAttempted.current = confirmedJoin.token;
    // Register before getFreshAccessToken resolves and before the POST.
    const redeemPromise = redeemAcceptedJoinLinkOnce(confirmedJoin, getFreshAccessToken());
    joinRedeemPromise.current = redeemPromise;
    void redeemPromise
      .then((result) => {
        if (result && useAuthStore.getState().session) completeJoinBootstrap();
      })
      .catch((error) => {
        console.warn("[AuthGate] join link redeem failed", error);
        const code = error instanceof JoinLinkHttpError ? error.code : null;
        const message = joinLinkGoneMessage(code);
        if (!message) return;
        toast(message);
        setJoinLinkNotice(message);
      })
      .finally(() => {
        if (joinRedeemPromise.current === redeemPromise) joinRedeemPromise.current = null;
      });
  }, [session, confirmedJoin]);

  useEffect(() => {
    if (!session) return;
    if (!pendingInviteToken) return;
    if (!inviteConfirmed) {
      useInviteLinkConfirmation.getState().request(pendingInviteToken);
      return;
    }
    if (inviteClaimAttempted.current === pendingInviteToken) return;
    inviteClaimAttempted.current = pendingInviteToken;
    const claimPromise = useAuthStore.getState().claimPendingInvite();
    inviteClaimPromise.current = claimPromise;
    void claimPromise
      .then((result) => {
        // A claimed invite is an explicit team choice; don't immediately reopen
        // the general picker after its active-team switch completes.
        if (result) setTeamChosen(true);
      })
      .catch((error) => {
        console.warn("[AuthGate] pending invite claim failed", error);
      })
      .finally(() => {
        if (inviteClaimPromise.current === claimPromise) inviteClaimPromise.current = null;
      });
  }, [session, pendingInviteToken, inviteConfirmed]);

  // Separate from the token replay above: these invites were addressed to the
  // user's verified email/phone and matched server-side, so the user never had
  // a link. Skipped while a token claim is queued — that invite is the one the
  // user actually acted on, and joining it may satisfy the pending list anyway.
  useEffect(() => {
    if (!session) return;
    if (pendingInviteToken) return;
    // A caller with no team blocks on the server's answer first (403 →
    // "no_team"), and the no-team screen runs this lookup itself. Existing-team
    // users refresh once bootstrap reaches ready so the in-app dialog works.
    void useAuthStore.getState().refreshPendingInvites();
  }, [session, pendingInviteToken]);

  // After auth, resolve the full team chooser before entering a team. Only an
  // empty result may create a team; it uses the dedicated atomic bootstrap RPC.
  //
  // The ref guard (instead of a cleanup-driven `cancelled` flag) is
  // deliberate: under React strict mode the effect runs twice, and a
  // cancelled-flag pattern would mark the in-flight request as discarded
  // and leave bootstrap pinned at "checking" forever.
  useEffect(() => {
    if (loading) return;
    if (!session) {
      bootstrappedUserId.current = null;
      joinSkipsDaemonRefresh.current = false;
      clearSuccessfulJoinLinkRedeem();
      setJoinLinkNotice(null);
      setBootstrap("idle");
      setBootstrapError(null);
      setRetrying(false);
      return;
    }
    // An invite claim has precedence over normal discovery. claimPendingInvite
    // enters the invited team and clears this token on success. Only wait while
    // the claim is still unattempted: a failed claim keeps its token for a
    // later retry, and waiting on that pinned `bootstrap` at "idle" — every
    // gate below then rendered null, i.e. a white screen with no way out.
    //
    // Only a CONFIRMED token holds bootstrap. An unconfirmed one is being asked
    // about in a dialog; the user keeps their current team behind it, and an
    // accepted claim switches teams afterwards (same as a claim that finishes
    // while the gate is resolving).
    if (inviteConfirmed && inviteClaimAttempted.current !== pendingInviteToken) return;
    if (confirmedJoin && joinAttempted.current !== confirmedJoin.token) return;
    if (identityChoices) return;
    // Browser runtime (Chrome extension / web build) is a real cloud client:
    // it still needs a current team for MQTT + team-scoped reads, so it must
    // run the same team-bootstrap as desktop. The bootstrap path below is
    // browser-safe (Cloud API + try/catch-guarded local cache). Only the
    // desktop-specific setup/daemon gates remain isTauri()-fenced (below).
    if (bootstrappedUserId.current === session.user.id) return;
    bootstrappedUserId.current = session.user.id;
    markStartup("team-bootstrap:start");

    setBootstrap("checking");

    void (async () => {
      let teamSet = false;
      let bootErr: unknown = null;
      try {
        const pendingClaim = pendingInviteToken ? inviteClaimPromise.current : null;
        if (pendingClaim) {
          const claimed = await pendingClaim;
          if (claimed) {
            // The claim already entered the invited team. Mark bootstrap ready
            // explicitly so a concurrently started team-list request cannot
            // overwrite the successful onboarding with `no_team`.
            setMyTeams([]);
            setTeamChosen(true);
            setBootstrapError(null);
            setRetrying(false);
            markStartup("team-bootstrap:end");
            setBootstrap("ready");
            return;
          }
        }
        // A join accepted while this bootstrap is already running must finish
        // first. enterTeam is the only team switch; do not fall through to
        // "Name your team" or switchToTeam.
        if (await finishIfJoinSucceeded()) return;
        const allTeams = await getBackend().teams.listAllMyTeams();
        markStartup("team-list:end");
        if (await finishIfJoinSucceeded()) return;
        if (allTeams.length > 0) {
          // Do not auto-select the first row: the chooser makes the org then
          // team decision explicit, including public teams that need joining.
          setMyTeams(allTeams);
          teamSet = true;
        } else {
          if (!isExtensionAutoCreateTeamEnabled()) {
            setMyTeams([]);
            await useAuthStore.getState().refreshPendingInvites();
            markStartup("team-bootstrap:end");
            setRetrying(false);
            setBootstrapError(null);
            if (await finishIfJoinSucceeded()) return;
            setBootstrap("no_team");
            return;
          }
          // Login onboarding: a new tenant. The name is required (no
          // prefill) — it names the org and its team, and this person becomes
          // its super admin. `createFirstTeam` below does the bootstrap.
          setBootstrapError(null);
          setRetrying(false);
          markStartup("team-bootstrap:end");
          setBootstrap("need_team_name");
          return;
        }
      } catch (err) {
        // The deployment has self-registration off and this caller has no org
        // to fall back on. Not an error state: it is the waiting-for-invite
        // state, and the screen below offers exactly the two ways out (accept a
        // pending invite, or sign in as someone else).
        if (err instanceof CloudApiError && err.status === 403) {
          setMyTeams([]);
          await useAuthStore.getState().refreshPendingInvites();
          markStartup("team-bootstrap:end");
          setRetrying(false);
          setBootstrapError(null);
          if (await finishIfJoinSucceeded()) return;
          setBootstrap("no_team");
          return;
        }
        if (err instanceof CloudApiError && err.status === 401) {
          try {
            await refreshSession();
            bootstrappedUserId.current = null;
            setBootstrapNonce((n) => n + 1);
            setRetrying(false);
            return;
          } catch (refreshErr) {
            console.warn("[AuthGate] auth rejected, signing out", refreshErr);
            await signOut(
              "team_bootstrap_auth_rejected",
              `${err.status} ${err.code}: ${err.message}; refresh: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`,
            );
            return;
          }
        }
        bootErr = err;
        console.warn("[AuthGate] team bootstrap failed", err);
      }
      if (await finishIfJoinSucceeded()) return;
      markStartup("team-bootstrap:end");
      setRetrying(false);
      if (teamSet) {
        setBootstrapError(null);
        setBootstrap("ready");
      } else {
        // No current team means the app can't continue — daemon onboarding,
        // sessions and the actor directory are all team-scoped. Surface the
        // failure with a retry instead of silently dropping into an empty,
        // half-broken shell (the previous behavior swallowed this error).
        setBootstrapError(humanizeFcError(bootErr));
        setBootstrap("error");
      }
    })();
  }, [loading, session, bootstrapNonce, pendingInviteToken, inviteConfirmed, confirmedJoin, signOut, identityChoices]);

  const retryBootstrap = () => {
    // Re-arm the per-user ref guard and bump the nonce so the bootstrap effect
    // runs again. `retrying` keeps the error screen up (with a spinner) instead
    // of flashing back to the skeleton while the retry is in flight.
    bootstrappedUserId.current = null;
    setRetrying(true);
    setBootstrapNonce((n) => n + 1);
  };

  /**
   * Finish onboarding with the name the first-run screen collected.
   *
   * Split out of the bootstrap effect so the name can be retyped after a
   * failure without re-running the whole team-list probe. `displayName` still
   * seeds the OWNER ACTOR only — it prefers the OS account name, which on a
   * fleet-imaged machine is the IT admin, so it must never name the team.
   */
  const createFirstTeam = (teamName: string) => {
    if (creatingFirstTeam) return;
    setCreatingFirstTeam(true);
    setBootstrapError(null);
    void (async () => {
      try {
        const displayName = await resolveDefaultDisplayName(session?.user?.email);
        const created = await getBackend().teams.bootstrapTeam({ displayName, teamName });
        if (!created?.id) throw new Error("bootstrap returned no team id");
        // enterTeam, not setActiveTeam: bootstrap can MOVE the caller's org —
        // a shared-tenant identity that is not an employee of that tenant gets
        // its own org minted — and amux.current_org_id() reads the JWT claim
        // before public.users.org_id. Without the activate + adoptSession round
        // trip the session still authenticates as the old org and
        // teams_org_guard hides the team that was just created.
        await useCurrentTeamStore.getState().enterTeam(created.id);
        await useCurrentTeamStore.getState().setActiveTeam({
          id: created.id,
          name: created.name,
          slug: created.slug ?? "",
        });
        // The bootstrap response is the only possible team by definition, so it
        // is already an explicit onboarding outcome.
        setTeamChosen(true);
        setBootstrap("ready");
      } catch (err) {
        // Same 403 meaning as the bootstrap effect: self-registration is off
        // and this caller has no org, so the way out is an invite, not a retry.
        if (err instanceof CloudApiError && err.status === 403) {
          setMyTeams([]);
          await useAuthStore.getState().refreshPendingInvites();
          setBootstrap("no_team");
          return;
        }
        console.warn("[AuthGate] first team creation failed", err);
        setBootstrapError(humanizeFcError(err));
      } finally {
        setCreatingFirstTeam(false);
      }
    })();
  };

  const retryNoTeamInvites = () => {
    if (checkingNoTeamInvites) return;
    setCheckingNoTeamInvites(true);
    void useAuthStore.getState().refreshPendingInvites().finally(() => {
      setCheckingNoTeamInvites(false);
    });
  };

  const finishPendingInvite = () => {
    setTeamChosen(true);
    setTeamChoiceResolved(true);
    setBootstrapError(null);
    setBootstrap("ready");
  };

  // Each gate below either (a) is a pure-loading state — render <GateHold />,
  // which stays mounted under the static #skeleton (z-9999, mirrors the real
  // shell) so the 20s backstop in main.tsx reveals that hold instead of a
  // blank window, and is the visible progress screen once the skeleton is
  // already gone (after a sign-out); or (b) renders real/interactive UI —
  // tear the skeleton down first so the screen is visible and clickable.
  //
  // Desktop happy path: children deliberately do NOT remove the skeleton —
  // App removes it once the workspace resolves (skeleton → real UI).
  // Extension/web: there is no workspace gate, so AuthGate removes the
  // skeleton when rendering children. If App tore it down earlier, #root
  // would stay empty through auth hydrate / team bootstrap / myTeams and
  // the side panel would flash white for seconds.

  // Language first, alone, ahead of auth: everything after it is written in
  // whichever language this answers. Skipped outright on single-locale builds,
  // where there is nothing to ask.
  if (shouldAskLanguageOnThisSurface() && !onboardingLanguageAck && canChooseLanguage) {
    // LanguageStep owns tearing the cover down. Doing it here during render
    // races React StrictMode's remount and flashes a blank frame after the
    // language page has already painted.
    return <LanguageStep onDone={markOnboardingLanguageAck} />;
  }

  // After language, before every step that talks to the network through the
  // webview. Invite, the server probe, and login all use `fetch`; an old
  // WebView2 fails that call before it leaves the machine. macOS never
  // enters this branch. A probe that itself fails does not hold the gate.
  if (webview2Gate.phase === "checking") {
    return <GateHold />;
  }
  if (webview2Gate.phase === "required") {
    removeStartupSkeleton();
    return <WebView2UpdateScreen onPassed={webview2Gate.pass} />;
  }

  if (isTauri() && loading && authFlow === "invite") {
    removeStartupSkeleton();
    return <DesktopOnboarding />;
  }

  // Decide nothing until the initial session restore has settled. This is
  // deliberately `authHydrated` alone, NOT `authHydrated && loading` and not
  // `loading` on its own:
  //
  //  - as a conjunction it stopped guarding as soon as EITHER signal cleared,
  //    so a hydrate that resolved without applying a session fell straight
  //    through to the login branch below (cold-start login flash);
  //  - `loading` cannot be used here because every auth action shares it
  //    (sendOtp, verifyOtp, OAuth, WebSSO, invite…). Gating on it would blank
  //    the login screen the moment a signed-out user submits their code.
  //
  // `hydrate` now catches its own failures and always resolves to a defined
  // state, so this flag means exactly "startup auth is settled" — whether it
  // settled on a session or on none. It is still set from `.finally()` on
  // purpose: an unblocked gate showing the login screen beats a gate that never
  // unblocks and leaves the startup skeleton up forever.
  if (!authHydrated) {
    return <GateHold />;
  }

  if (!session) {
    removeStartupSkeleton();
    return isTauri() ? <DesktopOnboarding /> : <LoginScreen />;
  }

  if (identityChoices) {
    removeStartupSkeleton();
    return (
      <IdentityPickerScreen
        identities={identityChoices}
        busy={loading}
        error={authError}
        onPick={(userId) => void chooseIdentity(userId)}
        onSignOut={() => void signOut("identity_picker")}
      />
    );
  }

  if (loading) {
    return <GateHold />;
  }

  // Team bootstrap failed (e.g. createTeam rejected by a drifted backend).
  // Surface it with a retry; `retrying` keeps this up while a retry re-resolves.
  // Applies on extension/web too — team-scoped UI cannot run without a team.
  if (bootstrap === "error" || retrying) {
    removeStartupSkeleton();
    return (
      <>
        {joinLinkNotice ? <p role="alert">{joinLinkNotice}</p> : null}
        <TeamBootstrapErrorScreen
          error={bootstrapError}
          busy={retrying}
          onRetry={retryBootstrap}
          onSignOut={() => void signOut("bootstrap_error_screen")}
        />
      </>
    );
  }

  if (bootstrap === "need_team_name") {
    removeStartupSkeleton();
    return (
      <>
        <NameYourTeamScreen
          busy={creatingFirstTeam}
          error={bootstrapError ?? joinLinkNotice}
          onSubmit={createFirstTeam}
          onSignOut={() => void signOut("name_team_screen")}
        />
        <PendingInvitesDialog onAccepted={finishPendingInvite} />
      </>
    );
  }

  if (bootstrap === "no_team") {
    removeStartupSkeleton();
    return (
      <>
        {joinLinkNotice ? <p role="alert">{joinLinkNotice}</p> : null}
        <NoTeamScreen
          messages={extensionTeamOnboarding.noTeamMessage}
          checking={checkingNoTeamInvites}
          onRetry={retryNoTeamInvites}
          onSignOut={() => void signOut("no_team_screen")}
        />
        <PendingInvitesDialog onAccepted={finishPendingInvite} />
      </>
    );
  }

  // Hold the skeleton through team bootstrap on every platform. Extension/web
  // used to fall through here and paint children, then bounce back to null
  // while myTeams loaded — a white flash once the skeleton was already gone.
  if (bootstrap !== "ready") {
    return joinLinkNotice ? <p role="alert">{joinLinkNotice}</p> : <GateHold />;
  }

  // Wait for the saved-team restoration decision before rendering the picker
  // or shell (desktop and extension/web alike).
  if (!teamChosen && !teamChoiceResolved) {
    return <GateHold />;
  }

  // Multi-team picker gate: after team-bootstrap, before the daemon gate. If the
  // user belongs to 2+ teams (possibly across orgs) and hasn't picked this
  // session yet, choose a team first. Selecting calls switchToTeam (activates
  // the team server-side, adopts the org-switched JWT, switches current team,
  // and refreshes the daemon) — so the daemon gate below then evaluates against
  // the chosen team and triggers re-onboard on mismatch.
  if (session && !teamChosen) {
    if (myTeams === null) {
      return <GateHold />; // Still loading the team list.
    }
    const teamChoices = narrowToHomeOrg(myTeams);
    if (needsTeamPicker(teamChoices)) {
      removeStartupSkeleton();
      return (
        <>
          {joinLinkNotice ? <p role="alert">{joinLinkNotice}</p> : null}
          <TeamPicker
            teams={teamChoices}
            lastUsedTeamId={lastUsedTeamId}
            onDone={() => setTeamChosen(true)}
          />
        </>
      );
    }
  }

  // Daemon readiness gate: after login + workspace bootstrap, ensure the local
  // daemon is bound to this machine's agent in the current team AND running with a
  // valid token. None of these states prompt for input any more — needs-onboard
  // and mismatch are resolved by binding (team, device id) server-side, and the
  // screen below is progress plus a retry on failure. 'ready'/'unknown' fall
  // through.
  if (isTauri() && !daemonOnboardingAck && !installGateSkipped) {
    if (!daemonLoaded) {
      return <GateHold />;
    }
    if (
      daemonAwaitingName ||
      daemonStatus === 'needs-onboard' ||
      daemonStatus === 'mismatch' ||
      daemonStatus === 'starting' ||
      daemonStatus === 'error'
    ) {
      removeStartupSkeleton();
      return (
        <>
          {joinLinkNotice ? <p role="alert">{joinLinkNotice}</p> : null}
          <DaemonOnboardingWizard
            onDone={() => {
              setDaemonOnboardingAck(true);
              const id = useCurrentTeamStore.getState().team?.id?.trim();
              if (!id) return;
              void import("@/lib/daemon/local-agent-install").then((m) => {
                void m.refreshAfterLocalAgentInstall(id);
              });
            }}
          />
        </>
      );
    }
  }

  markStartup("authgate:children");
  if (!isTauri()) {
    removeStartupSkeleton();
  }
  // Rendered alongside the app rather than as a gate: an unaccepted invite is
  // not a reason to withhold the workspace the user already has.
  return (
    <>
      {joinLinkNotice ? <p role="alert">{joinLinkNotice}</p> : null}
      {children}
      <PendingInvitesDialog />
    </>
  );
}
