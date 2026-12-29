import Foundation
import Observation
import SwiftData
#if canImport(UIKit)
import UIKit
#endif

public struct TeamSummary: Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let slug: String
    public let role: String
    public let orgID: String?

    public init(id: String, name: String, slug: String, role: String, orgID: String? = nil) {
        self.id = id
        self.name = name
        self.slug = slug
        self.role = role
        self.orgID = orgID
    }
}

public struct AppBootstrap: Equatable, Sendable {
    public let memberActorID: String?
    public let teams: [TeamSummary]
    /// Map of team id → the user's member-actor id within that team. A user
    /// has a distinct actor row per team they belong to, so this lets the
    /// coordinator switch the active context to a specific team (e.g. the
    /// one a freshly-claimed invite landed in) without re-querying the
    /// backend.
    public let memberActorIDByTeam: [String: String]
    /// Org of the signed-in identity (`homeOrgId` on `GET /v1/teams?scope=all`).
    /// `teams` spans every identity sharing the caller's phone, so the login
    /// chooser narrows to this org to honour the account the user picked. Nil
    /// when the server could not say, or the org is the shared tenant.
    public let homeOrgID: String?

    public init(memberActorID: String?,
                teams: [TeamSummary],
                memberActorIDByTeam: [String: String] = [:],
                homeOrgID: String? = nil) {
        self.memberActorID = memberActorID
        self.teams = teams
        self.memberActorIDByTeam = memberActorIDByTeam
        self.homeOrgID = homeOrgID
    }
}

public struct CreatedTeam: Equatable, Sendable {
    public let team: TeamSummary
    public let memberActorID: String
    public let workspaceID: String
    public let workspaceName: String

    public init(team: TeamSummary, memberActorID: String, workspaceID: String, workspaceName: String) {
        self.team = team
        self.memberActorID = memberActorID
        self.workspaceID = workspaceID
        self.workspaceName = workspaceName
    }
}

/// A team the user belongs to, with its org — used by the org→team login picker
/// (GET /v1/teams?scope=all). See
/// docs/specs/2026-06-17-teamclu-phone-login-and-tenancy.md §6.
public struct MembershipTeam: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let slug: String
    public let orgID: String?
    public let orgName: String?
    public init(id: String, name: String, slug: String, orgID: String?, orgName: String?) {
        self.id = id; self.name = name; self.slug = slug; self.orgID = orgID; self.orgName = orgName
    }
}

/// Result of switching the active team (mints a fresh session for the team's org).
public struct TeamSwitchResult: Equatable, Sendable {
    public let actorID: String?
    public let teamID: String
    public let refreshToken: String
    public init(actorID: String?, teamID: String, refreshToken: String) {
        self.actorID = actorID; self.teamID = teamID; self.refreshToken = refreshToken
    }
}

public struct AppContext: Codable, Equatable, Sendable {
    public let team: TeamSummary
    public let memberActorID: String

    public init(team: TeamSummary, memberActorID: String) {
        self.team = team
        self.memberActorID = memberActorID
    }
}

public enum AuthRequired: Error {
    case notAuthenticated
}

public enum AppOnboardingRoute: Equatable, Sendable {
    case loading
    case needsAuth
    case createTeam
    /// The user belongs to >1 team (across orgs) and hasn't a remembered choice
    /// — show the org→team picker (`teamChoices`). See
    /// docs/specs/2026-06-17-teamclu-phone-login-and-tenancy.md §6.
    case selectTeam
    /// The sign-in named a person with identities in more than one org (an
    /// email user's later identities sit on accounts nobody signs in to
    /// directly) — pick which org to enter (`identityChoices`). See
    /// docs/plans/2026-10-08-staff-only-identity-model.md.
    case selectIdentity
    /// Signed in, no team, and the user said at onboarding that they are
    /// joining an existing team — so no team is auto-created for them. The UI
    /// offers pending invites, pasting an invite, switching account, or
    /// creating a team after all.
    case noTeam
    case ready
    case failed
}

/// What the user said they are here to do on the pre-login choice screen.
/// Decides whether a signed-in user with no team gets one auto-created
/// (`create`) or is shown the no-team screen (`join`). Absent for users who
/// never saw that screen (installs before it shipped), who keep the old
/// auto-create behaviour.
public enum OnboardingIntent: String, Sendable {
    case join
    case create
}

public protocol AppOnboardingStore: Sendable {
    func ensureSession() async throws
    func loadBootstrap() async throws -> AppBootstrap
    func createTeam(named name: String) async throws -> CreatedTeam
    /// Login onboarding via `POST /v1/teams/bootstrap`. The server resolves
    /// the caller's org — minting one named after them when they have none —
    /// and returns that org's public default team, creating it on first use.
    func bootstrapTeam() async throws -> CreatedTeam
    /// All teams the caller belongs to, across orgs (GET /v1/teams?scope=all).
    /// Backs the org→team login picker.
    func listAllMyTeams() async throws -> [MembershipTeam]
    /// Switch the active team, minting a fresh session for that team's org.
    func switchActiveTeam(teamID: String) async throws -> TeamSwitchResult
    /// Direct invite-claim entry used by bootstrap so an invitee joins the
    /// inviter's team before the auto-create-team branch fires (otherwise they
    /// end up with an orphan team alongside the one they wanted to join).
    func claimInvite(token: String) async throws -> ClaimResult
    /// Redeem a team join link. Defaulted so test fakes compile.
    func joinByLink(token: String, cloudAPIURL: URL?) async throws -> JoinByLinkResult
    /// Read-only preview of a partner login handoff link (does not consume code).
    func previewLoginHandoff(code: String, cloudAPIURL: URL?) async throws -> LoginHandoffPreview
    /// Atomically redeem a partner login handoff code and install its session.
    func redeemLoginHandoff(code: String, cloudAPIURL: URL?) async throws
    /// Invites addressed to the caller's verified email/phone
    /// (`GET /v1/invites/pending`). Defaulted so non-cloud stores and test
    /// fakes report none.
    func listPendingInvites() async throws -> [PendingInvite]
    /// Joins the invite's team (`POST /v1/invites/:id/accept`) — equivalent
    /// to claiming its token.
    func acceptPendingInvite(inviteID: String) async throws -> ClaimResult
    /// Marks the invite declined (`POST /v1/invites/:id/decline`).
    func declinePendingInvite(inviteID: String) async throws
    /// The signed-in person's identities, one per org. Defaulted to none.
    func listMyIdentities() async throws -> [MyIdentity]
    /// Become one of the caller's own identities (mints and installs its session).
    func switchIdentity(userID: String) async throws

    // Auth sign-in methods
    func signIn(email: String, password: String) async throws
    func signUp(email: String, password: String) async throws
    func sendEmailOTP(email: String) async throws
    func verifyOTP(email: String, token: String) async throws
    func sendPhoneOTP(phone: String) async throws
    func verifyPhoneOTP(phone: String, token: String) async throws
    func signInWithAppleCredential(idToken: String, nonce: String) async throws
    func signInWithGoogle() async throws
    func handleAuthCallback(url: URL) async throws
    func accessToken() async throws -> String
    func signOut() async throws

    /// Establish a Supabase session from a refresh_token (e.g. one returned
    /// by `claim_team_invite` for an agent claim or member-reinvite claim).
    /// Used by `claimInviteSmart` to land on the target's existing user_id.
    func setSession(refreshToken: String) async throws

    /// True iff the current session belongs to an anonymous user
    /// (`auth.users.is_anonymous`). Returns false when no session exists.
    ///
    /// Anonymous sign-in has been removed from the product, so on a current
    /// deployment this is always false. It is kept as a read-only predicate:
    /// accounts created before the removal still exist, and the branches that
    /// consult it are the ones that must not treat such a session as a normal
    /// account.
    func isAnonymous() async -> Bool

    /// Email address for the currently authenticated user, or nil for Apple
    /// Sign-In accounts without one.
    func currentUserEmail() async -> String?

    /// Emits each time the underlying auth provider rotates the access
    /// token. Consumers (notably the MQTT layer) must rebuild any
    /// long-lived connection whose password was set to a prior JWT;
    /// otherwise the broker silently rejects publishes once the token
    /// hits its expiry (~1h on Supabase default config) and the user is
    /// left with a dead-looking app that needs a relogin to recover.
    nonisolated func tokenRefreshes() -> AsyncStream<Void>

    /// Emits when the auth provider drops the session because the server
    /// refused its refresh token — the session was ended elsewhere. After
    /// this every authenticated call fails, so the app must return to
    /// sign-in. Defaulted to a stream that never emits.
    nonisolated func sessionRevocations() -> AsyncStream<Void>

    /// A stored session that will stay valid for a while yet — enough to
    /// open the app on the cached team and check memberships behind it.
    /// Defaulted to false, which keeps the full bootstrap.
    func hasFreshSession() async -> Bool
}

public extension AppOnboardingStore {
    func sessionRevocations() -> AsyncStream<Void> {
        AsyncStream { $0.finish() }
    }

    func hasFreshSession() async -> Bool { false }
}

/// One identity of the signed-in person — one per org (`GET /v1/auth/identities`).
public struct MyIdentity: Identifiable, Equatable, Sendable, Decodable {
    public let userID: String
    public let orgID: String?
    public let orgName: String?
    public let orgLogo: String?
    public let adminType: Int
    /// The identity the current session belongs to.
    public let isCurrent: Bool
    public var id: String { userID }

    public init(userID: String, orgID: String?, orgName: String?, orgLogo: String?, adminType: Int, isCurrent: Bool) {
        self.userID = userID
        self.orgID = orgID
        self.orgName = orgName
        self.orgLogo = orgLogo
        self.adminType = adminType
        self.isCurrent = isCurrent
    }

    enum CodingKeys: String, CodingKey {
        case userID = "userId"
        case orgID = "orgId"
        case orgName, orgLogo, adminType, isCurrent
    }
}

/// Defaults so non-cloud stores and test fakes have a single identity and no
/// switch.
public extension AppOnboardingStore {
    func listMyIdentities() async throws -> [MyIdentity] { [] }
    func switchIdentity(userID: String) async throws {
        throw NSError(
            domain: "AppOnboardingStore", code: 0,
            userInfo: [NSLocalizedDescriptionKey: String(localized: "Switching identities is not supported by this backend.")]
        )
    }
}

/// An invite addressed to the caller's verified email/phone, still pending.
public struct PendingInvite: Identifiable, Equatable, Sendable {
    /// inviteId — the accept/decline routing key.
    public let id: String
    public let teamID: String
    public let teamName: String?
    public let teamRole: String?
    public let invitedByDisplayName: String?

    public init(id: String, teamID: String, teamName: String?,
                teamRole: String?, invitedByDisplayName: String?) {
        self.id = id
        self.teamID = teamID
        self.teamName = teamName
        self.teamRole = teamRole
        self.invitedByDisplayName = invitedByDisplayName
    }
}

public struct LoginHandoffPreview: Decodable, Sendable, Equatable {
    public let provider: String
    public let orgName: String
    public let displayName: String
    public let role: String
    public let willProvisionOrg: Bool
    public let expiresAt: String

    public init(
        provider: String,
        orgName: String,
        displayName: String,
        role: String,
        willProvisionOrg: Bool,
        expiresAt: String
    ) {
        self.provider = provider
        self.orgName = orgName
        self.displayName = displayName
        self.role = role
        self.willProvisionOrg = willProvisionOrg
        self.expiresAt = expiresAt
    }
}

/// Defaults so non-cloud stores (previews, failing store, test fakes) don't
/// have to know about pending invites: they report none, and accept/decline
/// fail loudly rather than pretending to succeed.
public extension AppOnboardingStore {
    func joinByLink(token: String, cloudAPIURL: URL?) async throws -> JoinByLinkResult {
        throw NSError(
            domain: "AppOnboardingStore", code: 0,
            userInfo: [NSLocalizedDescriptionKey: String(localized: "Join links are not supported by this backend.")]
        )
    }
    func previewLoginHandoff(code: String, cloudAPIURL: URL?) async throws -> LoginHandoffPreview {
        throw NSError(
            domain: "AppOnboardingStore", code: 0,
            userInfo: [NSLocalizedDescriptionKey: String(localized: "Login links are not supported by this backend.")]
        )
    }
    func redeemLoginHandoff(code: String, cloudAPIURL: URL?) async throws {
        throw NSError(
            domain: "AppOnboardingStore", code: 0,
            userInfo: [NSLocalizedDescriptionKey: String(localized: "Login links are not supported by this backend.")]
        )
    }
    func listPendingInvites() async throws -> [PendingInvite] { [] }
    func acceptPendingInvite(inviteID: String) async throws -> ClaimResult {
        throw NSError(
            domain: "AppOnboardingStore", code: 0,
            userInfo: [NSLocalizedDescriptionKey: String(localized: "Pending invites are not supported by this backend.")]
        )
    }
    func declinePendingInvite(inviteID: String) async throws {
        throw NSError(
            domain: "AppOnboardingStore", code: 0,
            userInfo: [NSLocalizedDescriptionKey: String(localized: "Pending invites are not supported by this backend.")]
        )
    }
}

@Observable
@MainActor
public final class AppOnboardingCoordinator {
    public var route: AppOnboardingRoute = .loading
    /// Teams shown by the org→team picker when `route == .selectTeam`.
    public var teamChoices: [MembershipTeam] = []
    /// Identities shown by the org picker when `route == .selectIdentity`.
    public var identityChoices: [MyIdentity] = []
    public var currentContext: AppContext?
    public var pendingCreatedTeam: CreatedTeam?
    public var errorMessage: String?
    public var pendingEmailOTPEmail: String?
    /// E.164 phone awaiting an SMS code. Mirrors `pendingEmailOTPEmail`; the
    /// login UI shows the code step when either is non-nil.
    public var pendingPhoneOTPPhone: String?
    public var isBusy = false
    /// True iff the current session is an anonymous Supabase user. UI uses
    /// this to surface the "upgrade your account" affordance.
    public var isAnonymous: Bool = false
    /// True when bootstrap entered the app on the last team this device was
    /// in (`lastContextKey`) without checking memberships first — because
    /// the server could not be reached, or, on an ordinary relaunch, so the
    /// first screen does not wait on two round trips.
    /// `revalidateAfterOfflineLaunch` does the check.
    public private(set) var isOfflineLaunch = false
    /// Invite token captured pre-auth (e.g. user pasted a link on the
    /// onboarding screen). Stashed here so it can replay through the
    /// existing `amuxInviteTokenReceived` pipeline after sign-in.
    public var pendingInviteToken: String?

    /// Users returned by a multi-account phone login. Non-empty triggers the
    /// account-picker sheet in the login UI.
    public var phoneMultipleUsers: [PhoneUser] = []
    /// The OTP token stashed while the multi-user picker is shown, so
    /// `selectPhoneUser` can complete the login without re-prompting.
    public var pendingPhoneOTPTokenForMultiUser: String = ""

    /// Set when an anonymous-account upgrade collided with an identifier that
    /// already belongs to another account. The upgrade UI reads this to offer a
    /// "sign in to that account instead" path rather than showing GoTrue's raw
    /// error. Cleared at the start of each upgrade attempt.
    public var upgradeCollision: UpgradeOutcome?

    /// Email address of the current auth user. Nil for anonymous sessions
    /// and Apple accounts without an email address. Set during bootstrap.
    public var currentUserEmail: String?

    /// Active team-scoped runtime state. Built by `prepareTeamRuntime` once
    /// the user has a `currentContext`, replaced atomically when the active
    /// team changes, nilled on sign-out. Views read team-scoped repositories
    /// and observable stores from here instead of constructing their own.
    public private(set) var teamRuntimeContext: TeamRuntimeContext?

    public let store: AppOnboardingStore
    private let defaults: UserDefaults
    private let injectedDeviceID: String?

    /// `deviceID` overrides the system identifier; tests inject a known value.
    public init(store: AppOnboardingStore,
                defaults: UserDefaults = .standard,
                deviceID: String? = nil) {
        self.store = store
        self.defaults = defaults
        self.injectedDeviceID = deviceID
    }

    /// Stable per-install identifier, or nil when the system has none
    /// (`identifierForVendor` is briefly nil before first device unlock).
    ///
    /// Nil rather than a placeholder string on purpose: this value is the key
    /// the server reuses guest teams by, so a shared constant like
    /// "ios-unknown" would hand every device that hit the nil window the *same*
    /// guest team. Nil just means "no reuse" — a fresh team, which is the
    /// behaviour we already had.
    private var deviceID: String? {
        if let injectedDeviceID { return injectedDeviceID }
        #if canImport(UIKit)
        return UIDevice.current.identifierForVendor?.uuidString
        #else
        return nil
        #endif
    }

    // MARK: - Active team persistence

    /// Last team the user actively viewed. Persisted so a multi-team user lands
    /// back on the same team across launches instead of an arbitrary
    /// `teams.first`. Only a hint — bootstrap validates it against the user's
    /// current memberships before honoring it.
    private static let activeTeamIDKey = "teamclu.activeTeamID"

    private var persistedActiveTeamID: String? {
        defaults.string(forKey: Self.activeTeamIDKey)
    }

    private func persistActiveTeam(_ teamID: String?) {
        if let teamID {
            defaults.set(teamID, forKey: Self.activeTeamIDKey)
        } else {
            defaults.removeObject(forKey: Self.activeTeamIDKey)
            // Every path that forgets the team (sign-out, dead session) must
            // also forget the offline fallback built on it.
            defaults.removeObject(forKey: Self.lastContextKey)
        }
    }

    /// The whole context of the last team this device entered, so a launch
    /// without network can still open the app on it. Unlike `activeTeamIDKey`
    /// this is not a hint for picking among memberships: it is used only when
    /// memberships cannot be loaded at all.
    private static let lastContextKey = "teamclu.lastAppContext"

    private var lastContext: AppContext? {
        guard let data = defaults.data(forKey: Self.lastContextKey) else { return nil }
        return try? JSONDecoder().decode(AppContext.self, from: data)
    }

    private func persistLastContext(_ context: AppContext) {
        guard let data = try? JSONEncoder().encode(context) else { return }
        defaults.set(data, forKey: Self.lastContextKey)
    }

    /// Set the active context and remember the team for next launch. A nil
    /// context only clears in-memory state; the persisted preference survives a
    /// transient bootstrap failure (cleared explicitly on sign-out).
    private func setCurrentContext(_ context: AppContext?) {
        currentContext = context
        if let context {
            persistLastContext(context)
        }
        if let teamID = context?.team.id {
            persistActiveTeam(teamID)
            // In a team now: the onboarding choice has done its job.
            onboardingIntent = nil
        }
    }

    // MARK: - Onboarding intent

    private static let onboardingIntentKey = "teamclu.onboardingIntent"

    /// Persisted until the user lands in a team, so a joiner who relaunches
    /// before their invite arrives still isn't handed a fresh team.
    public var onboardingIntent: OnboardingIntent? {
        get { defaults.string(forKey: Self.onboardingIntentKey).flatMap(OnboardingIntent.init(rawValue:)) }
        set {
            if let newValue {
                defaults.set(newValue.rawValue, forKey: Self.onboardingIntentKey)
            } else {
                defaults.removeObject(forKey: Self.onboardingIntentKey)
            }
        }
    }

    /// No-team screen → "create a team instead": switch the intent and let
    /// bootstrap auto-create, exactly as for a user who chose create up front.
    public func createTeamFromNoTeam() async {
        onboardingIntent = .create
        await bootstrap()
    }

    /// No-team screen → paste an invite. Claims as the signed-in user; unlike
    /// `claimInviteSmart` it must not sign out first. Bootstrap's claim path
    /// already adopts a returned session and lands on the claimed team; on
    /// failure it leaves the user on `.noTeam` with the error.
    public func joinWithInvite(token: String) async {
        pendingInviteToken = token
        await bootstrap()
    }

    /// Signed-out join link: redeeming needs an account, so keep the token
    /// until sign-in. The bootstrap that follows sign-in redeems it and lands
    /// on the joined team.
    public func stashJoinLinkForSignIn(token: String) {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        errorMessage = nil
        onboardingIntent = .join
        defaults.set(trimmed, forKey: InviteDeepLink.pendingJoinLinkTokenDefaultsKey)
    }

    /// Redeem a join link, then switch to the returned team. Does not claim
    /// a named invite and does not start daemon onboarding.
    public func joinByLink(token: String, cloudAPIURL: URL?) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        do {
            let result = try await store.joinByLink(token: token, cloudAPIURL: cloudAPIURL)
            isBusy = false
            await selectTeam(teamID: result.teamID)
        } catch {
            errorMessage = error.localizedDescription
            isBusy = false
        }
    }

    /// Read-only preview of a partner login handoff link (never consumes the code).
    public func previewLoginHandoff(code: String, cloudAPIURL: URL?) async throws -> LoginHandoffPreview {
        try await store.previewLoginHandoff(code: code, cloudAPIURL: cloudAPIURL)
    }

    /// Redeem a partner login handoff link, replacing any existing session if
    /// already signed in, then run bootstrap so the user lands in their team.
    @discardableResult
    public func redeemLoginHandoff(code: String, cloudAPIURL: URL?) async -> Bool {
        guard !isBusy else { return false }
        isBusy = true
        errorMessage = nil
        do {
            if route == .ready || route == .selectTeam || route == .noTeam || route == .createTeam {
                try? await store.signOut()
            }
            try await store.redeemLoginHandoff(code: code, cloudAPIURL: cloudAPIURL)
            isBusy = false
            await bootstrap()
            return route == .ready || route == .selectTeam || route == .createTeam || route == .noTeam
        } catch {
            errorMessage = error.localizedDescription
            isBusy = false
            return false
        }
    }

    /// No-team screen refresh (button, return to foreground). Checks quietly
    /// first so the screen doesn't flash through `.loading` (the splash) on
    /// every foreground; only a newly-present team runs the full bootstrap.
    public func refreshNoTeam() async {
        await refreshPendingInvites()
        guard let bootstrap = try? await store.loadBootstrap(), !bootstrap.teams.isEmpty else { return }
        await self.bootstrap()
    }

    /// Commit the org→team picker choice: switch the active team (mints a fresh
    /// session for that team's org), then land on it. Remembered for next launch.
    public func selectTeam(teamID: String) async {
        route = .loading
        errorMessage = nil
        do {
            let result = try await store.switchActiveTeam(teamID: teamID)
            try await store.setSession(refreshToken: result.refreshToken)
            let bootstrap = try await store.loadBootstrap()
            guard let team = bootstrap.teams.first(where: { $0.id == teamID }) else {
                throw AuthRequired.notAuthenticated
            }
            let actorID = result.actorID
                ?? bootstrap.memberActorIDByTeam[teamID]
                ?? bootstrap.memberActorID
                ?? ""
            teamChoices = []
            setCurrentContext(AppContext(team: team, memberActorID: actorID))
            route = .ready
        } catch {
            errorMessage = error.localizedDescription
            // Stay on the picker so the user can retry / pick another team.
            route = .selectTeam
        }
    }

    /// Settings' team-switch sheet: the full membership list, without leaving
    /// `.ready` (the sheet sits on top of the live shell).
    public func loadSwitchableTeams() async throws -> [MembershipTeam] {
        try await store.listAllMyTeams()
    }

    /// Commit a pick made in Settings' team-switch sheet. Seeds `teamChoices`
    /// first so a failed switch lands on the full-screen picker with the same
    /// list (and its Cancel button) instead of an empty one.
    public func switchTeam(to teamID: String, choices: [MembershipTeam]) async {
        guard currentContext != nil, teamID != currentContext?.team.id else { return }
        teamChoices = choices
        await selectTeam(teamID: teamID)
    }

    /// A tapped notification for a session in another team: make that team
    /// current first, so the session opens with its own team's runtime.
    /// Only a team the user belongs to (per the membership list) is switched
    /// to; a failed switch returns to the team they were on rather than
    /// leaving them on the picker. Returns whether `teamID` is now current.
    public func switchTeamForNotification(_ teamID: String) async -> Bool {
        guard let current = currentContext, route == .ready else { return false }
        if current.team.id == teamID { return true }
        guard let teams = try? await store.listAllMyTeams(),
              teams.contains(where: { $0.id == teamID })
        else { return false }
        await switchTeam(to: teamID, choices: teams)
        if currentContext?.team.id == teamID, route == .ready { return true }
        cancelTeamSwitch()
        return false
    }

    /// Backs the picker's Cancel button when it was reached from a failed
    /// Settings switch rather than login: the previous team context is still intact, so
    /// returning to `.ready` is a pure route flip.
    public func cancelTeamSwitch() {
        guard currentContext != nil else { return }
        teamChoices = []
        errorMessage = nil
        route = .ready
    }

    // MARK: - Pending invites

    /// Invites addressed to the signed-in user's verified contact,
    /// refreshed on demand (Settings → Team). Empty when none, or when the
    /// backend can't answer.
    public private(set) var pendingInvites: [PendingInvite] = []

    public func refreshPendingInvites() async {
        pendingInvites = (try? await store.listPendingInvites()) ?? []
    }

    /// Accepts a pending invite: joins its team (adopting the returned
    /// session when the server mints one) and lands on it.
    public func acceptPendingInvite(_ invite: PendingInvite) async -> Bool {
        do {
            let result = try await store.acceptPendingInvite(inviteID: invite.id)
            pendingInvites.removeAll { $0.id == invite.id }
            if let rt = result.refreshToken {
                try await store.setSession(refreshToken: rt)
            }
            await bootstrap(preferringTeamID: result.teamID)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func declinePendingInvite(_ invite: PendingInvite) async -> Bool {
        do {
            try await store.declinePendingInvite(inviteID: invite.id)
            pendingInvites.removeAll { $0.id == invite.id }
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Team-scoped runtime lifecycle

    /// Build (or reuse) the team-scoped repository + store bundle for the
    /// active context. Idempotent: returns immediately when the existing
    /// context already covers `currentContext.team`. Nils the runtime when
    /// `currentContext` is absent (e.g. sign-out, no team yet).
    ///
    /// Repository construction reads from `Info.plist` via
    /// `SupabaseProjectConfiguration.fromMainBundle()`; if the actor or
    /// access repo can't be built, `teamRuntimeContext` stays nil and
    /// callers should surface the configuration error elsewhere.
    public func prepareTeamRuntime(modelContext: ModelContext) async {
        guard let ctx = currentContext else {
            teamRuntimeContext = nil
            return
        }
        if let existing = teamRuntimeContext, existing.team.id == ctx.team.id {
            return
        }

        guard let agentAccessConfig = CloudAPIConfigurationStore.configuration() else {
            teamRuntimeContext = nil
            return
        }
        let actorRepo = CloudAPIRepositoryFactory.actorRepository(
            configuration: agentAccessConfig
        ) { [store] in try await store.accessToken() }
        let agentAccessRepo = CloudAPIRepositoryFactory.agentAccessRepository(
            configuration: agentAccessConfig,
            memberActorID: ctx.memberActorID
        ) { [store] in try await store.accessToken() }
        let teamResourceRepo = CloudAPIRepositoryFactory.teamResourceRepository(
            configuration: agentAccessConfig
        ) { [store] in try await store.accessToken() }
        let teamDocumentRepo = CloudAPIRepositoryFactory.teamDocumentRepository(
            configuration: agentAccessConfig
        ) { [store] in try await store.accessToken() }

        let actorStore = ActorStore(teamID: ctx.team.id,
                                    repository: actorRepo,
                                    modelContext: modelContext)
        let connectedAgentsStore = ConnectedAgentsStore(teamID: ctx.team.id,
                                                       repository: agentAccessRepo)
        // Eager reload so first-frame consumers (member pickers, session
        // composer @-suggestions) have rows without bouncing through an
        // empty state.
        await actorStore.reload()
        await connectedAgentsStore.reload()

        let shortcutsStore: ShortcutsStore? = {
            guard let config = CloudAPIConfigurationStore.configuration() else { return nil }
            let repo = CloudAPIRepositoryFactory.shortcutsRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
            let scStore = ShortcutsStore(
                teamID: ctx.team.id,
                repository: repo,
                modelContext: modelContext
            )
            scStore.hydrateFromCache()
            return scStore
        }()
        if let shortcutsStore { Task { await shortcutsStore.reload() } }

        // Notification prefs + per-session mutes are user-scoped, not
        // team-scoped — rebuilding on team switch just re-fetches the same
        // row, which keeps the store's lifecycle identical to its siblings.
        let notificationPrefsStore: NotificationPrefsStore? = {
            guard let config = CloudAPIConfigurationStore.configuration() else { return nil }
            let repo = CloudAPIRepositoryFactory.notificationsRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
            return NotificationPrefsStore(repository: repo)
        }()
        if let notificationPrefsStore { Task { await notificationPrefsStore.reload() } }

        let cloudAPIConfig = CloudAPIConfigurationStore.configuration()
        let cloudAPISessionsRepo: (any SessionsRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.sessionsRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPIMessagesRepo: (any MessagesRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.messagesRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPISessionIDsRepo: (any SessionIDsRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.sessionIDsRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPIWorkspacesRepo: (any WorkspaceRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.workspacesRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPITeamRepo: (any TeamRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.teamRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPISessionRepo: (any SessionRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.sessionRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPIIdeasRepo: (any IdeaRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.ideasRepository(configuration: config, memberActorID: ctx.memberActorID) { [store] in
                try await store.accessToken()
            }
        }
        let cloudAPITeamAppsRepo: (any TeamAppRepository)? = cloudAPIConfig.map { config in
            CloudAPIRepositoryFactory.teamAppsRepository(configuration: config) { [store] in
                try await store.accessToken()
            }
        }
        // Built here so the list is warm when the drawer first draws its
        // entry, which needs the count. Not eagerly reloaded: the drawer's
        // own `.task` does that, and most launches never open it.
        let teamAppsStore = cloudAPITeamAppsRepo.map {
            TeamAppsStore(teamID: ctx.team.id, repository: $0)
        }

        // Report ios client version + build (telemetry; fire-and-forget)
        if let versionConfig = cloudAPIConfig {
            let versionClient = CloudAPIRepositoryFactory.client(
                configuration: versionConfig
            ) { [store] in try await store.accessToken() }
            let versionRepo = CloudAPIRepositoryFactory.clientVersion(client: versionClient)
            let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
            let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String
            // Telemetry wants a value in every row, so an unidentifiable device
            // is bucketed rather than dropped. Safe here precisely because
            // nothing is keyed off it — unlike the guest-team reuse above.
            let reportedDeviceID = deviceID ?? "ios-unknown"
            Task { await versionRepo.report(teamID: ctx.team.id, version: version, build: build, deviceID: reportedDeviceID) }
        }

        teamRuntimeContext = TeamRuntimeContext(
            team: ctx.team,
            memberActorID: ctx.memberActorID,
            actorStore: actorStore,
            connectedAgentsStore: connectedAgentsStore,
            shortcutsStore: shortcutsStore,
            notificationPrefsStore: notificationPrefsStore,
            sessionIDsRepo: cloudAPISessionIDsRepo,
            sessionsRepo: cloudAPISessionsRepo,
            messagesRepo: cloudAPIMessagesRepo,
            workspacesRepo: cloudAPIWorkspacesRepo,
            agentAccessRepo: agentAccessRepo,
            teamResourceRepo: teamResourceRepo,
            teamDocumentRepo: teamDocumentRepo,
            teamRepo: cloudAPITeamRepo,
            sessionRepo: cloudAPISessionRepo,
            ideasRepo: cloudAPIIdeasRepo,
            teamAppsRepo: cloudAPITeamAppsRepo,
            teamAppsStore: teamAppsStore,
            actorRepo: actorRepo
        )
    }

    /// Drop the current team runtime. Used on sign-out and on team switches
    /// before rebuilding for the next team.
    public func clearTeamRuntime() {
        teamRuntimeContext = nil
    }

    /// Wipe every SwiftData row owned by the signed-in user, then sign out.
    ///
    /// Every model in the container is a snapshot of remote state for the
    /// current user; leaving rows around lets the next signed-in user (or
    /// the same user after switching teams via invite) see stale actors,
    /// sessions, and workspaces until a per-team reload overwrites them.
    /// The ones we don't actively reload (other-team rows) never get cleared
    /// otherwise.
    public func signOutAndWipeCache(modelContext: ModelContext) async {
        await wipeLocalCache(modelContext: modelContext)
        await signOut()
    }

    /// Delete every cached row and downloaded trace that belongs to the
    /// signed-in account. See `signOutAndWipeCache`.
    public func wipeLocalCache(modelContext: ModelContext) async {
        SessionDraftStore.shared.removeAll()
        NotificationReply.forgetActors()
        SessionReadPositionStore.shared.removeAll()
        do {
            try modelContext.delete(model: AgentAttachment.self)
            try modelContext.delete(model: AgentEvent.self)
            try modelContext.delete(model: CachedActor.self)
            try modelContext.delete(model: Workspace.self)
            try modelContext.delete(model: Session.self)
            try modelContext.delete(model: SessionMessage.self)
            try modelContext.delete(model: SessionIdea.self)
            try modelContext.delete(model: CachedShortcut.self)
            // Unsent messages and their uploads were composed by this
            // account; the next one must not send them in its name.
            try modelContext.delete(model: OutboxMessage.self)
            try modelContext.delete(model: AttachmentUpload.self)
            try modelContext.save()
        } catch {
            // Sign-out path; surface only via errorMessage on the
            // signOut() flow itself.
        }
        // Downloaded turn traces are this account's session content too.
        await TurnTraceCache.shared.removeAll()
        // Its notifications and badge too.
        await AppIconBadge.reset()
    }

    public func bootstrap(preferringTeamID: String? = nil) async {
        await bootstrap(preferringTeamID: preferringTeamID, allowCachedEntry: true)
    }

    /// `allowCachedEntry` is false when the memberships check behind a
    /// cached entry found the team gone: entering from the cache again
    /// would land on that same team and start the check over, forever.
    private func bootstrap(preferringTeamID: String?, allowCachedEntry: Bool) async {
        guard !isBusy else { return }
        isBusy = true
        route = .loading
        errorMessage = nil
        isOfflineLaunch = false
        defer { isBusy = false }

        let bootStart = Date()
        let bootInterval = onboardingSignposter.beginInterval("bootstrap")
        defer {
            onboardingSignposter.endInterval("bootstrap", bootInterval)
            let ms = Int(Date().timeIntervalSince(bootStart) * 1000)
            onboardingLogger.info("bootstrap total: \(ms) ms")
        }

        if allowCachedEntry, await canEnterFromCache(preferring: preferringTeamID), let cached = lastContext {
            // The common relaunch: same team as last time, a session that is
            // still good. Show it now; the memberships check runs behind it
            // and only moves the user if the team is gone.
            isAnonymous = await store.isAnonymous()
            currentUserEmail = await store.currentUserEmail()
            setCurrentContext(cached)
            isOfflineLaunch = true
            route = .ready
            onboardingLogger.info("bootstrap from cache; checking memberships in the background")
            Task { [weak self] in await self?.revalidateAfterOfflineLaunch() }
            return
        }

        do {
            try await measureOnboarding("ensureSession") { try await store.ensureSession() }
            isAnonymous = await measureOnboarding("isAnonymous") { await store.isAnonymous() }
            currentUserEmail = await store.currentUserEmail()
            var bootstrap = try await measureOnboarding("loadBootstrap") { try await store.loadBootstrap() }
            pendingCreatedTeam = nil
            var preferred = preferringTeamID

            // Hydrate a cold-launch invite deeplink token. AMUXApp.handle(url)
            // stashes it in UserDefaults because at cold launch the
            // NotificationCenter listener isn't mounted yet (route is still
            // .loading). Pull it into pendingInviteToken so the claim block below
            // runs BEFORE the auto-create branch — otherwise we'd strand the user
            // in a throwaway team next to the one the invite actually targets.
            // Read-and-remove so it is consumed exactly once.
            if let stashed = defaults.string(forKey: InviteDeepLink.pendingTokenDefaultsKey) {
                defaults.removeObject(forKey: InviteDeepLink.pendingTokenDefaultsKey)
                if (pendingInviteToken?.isEmpty ?? true) && !stashed.isEmpty {
                    pendingInviteToken = stashed
                }
            }

            // If a pending invite token is sitting on the coordinator (the
            // user pasted it in ChooseAuthView before sign-in), claim it
            // now — BEFORE the anonymous auto-create branch — so we never
            // strand the user with an orphan workspace alongside the team
            // they actually wanted to join. After claim, re-load bootstrap
            // and prefer the claimed team for the active context.
            if let token = pendingInviteToken, !token.isEmpty {
                do {
                    let result = try await measureOnboarding("claimInvite") {
                        try await store.claimInvite(token: token)
                    }
                    pendingInviteToken = nil
                    // Agent and member re-invites (target_actor_id set) rotate
                    // credentials onto an EXISTING actor and return a refresh
                    // token bound to that actor's user. We must adopt that
                    // session before reloading — otherwise we stay signed in as
                    // the throwaway anonymous user that opened the link, find it
                    // has no team, and auto-create a junk team instead of joining
                    // the invited one. Mirrors RootView.claimAndSwitch.
                    if let rt = result.refreshToken, !rt.isEmpty {
                        try await store.setSession(refreshToken: rt)
                        isAnonymous = await store.isAnonymous()
                        currentUserEmail = await store.currentUserEmail()
                    }
                    preferred = preferred ?? result.teamID
                    bootstrap = try await measureOnboarding("loadBootstrap.afterClaim") {
                        try await store.loadBootstrap()
                    }
                } catch {
                    pendingInviteToken = nil
                    if isAnonymous {
                        // The session is a throwaway anonymous user created just
                        // to join via this invite. Falling through to the
                        // auto-create branch would strand them in a fresh orphan
                        // team. Roll back and bounce to needsAuth so they can
                        // paste a fresh token (expired/consumed/network blip).
                        errorMessage = error.localizedDescription
                        try? await store.signOut()
                        persistActiveTeam(nil)
                        currentContext = nil
                        isAnonymous = false
                        route = .needsAuth
                        return
                    }
                    // A real signed-in user (the sign-in-then-join path) tried to
                    // claim into the team. Never sign them out over a failed
                    // claim — they have a legitimate account and (possibly other)
                    // teams. "Already a member" is benign; surface other failures
                    // as a note but still land them on their existing teams.
                    if !AuthErrorClassifier.isAlreadyTeamMember(error) {
                        errorMessage = error.localizedDescription
                    }
                    // fall through to the normal team pick below.
                }
            }

            // A join link pasted before sign-in (see `stashJoinLinkForSignIn`).
            // Redeemed here, before the team pick, so the user lands on the
            // team the link is for. Read-and-remove: consumed exactly once.
            // A failure never signs the user out — they signed in for real.
            if let joinToken = defaults.string(forKey: InviteDeepLink.pendingJoinLinkTokenDefaultsKey) {
                defaults.removeObject(forKey: InviteDeepLink.pendingJoinLinkTokenDefaultsKey)
                if !joinToken.isEmpty {
                    do {
                        let result = try await measureOnboarding("joinByLink") {
                            try await store.joinByLink(token: joinToken, cloudAPIURL: nil)
                        }
                        preferred = preferred ?? result.teamID
                        bootstrap = try await measureOnboarding("loadBootstrap.afterJoinLink") {
                            try await store.loadBootstrap()
                        }
                    } catch {
                        if !AuthErrorClassifier.isAlreadyTeamMember(error) {
                            errorMessage = error.localizedDescription
                        }
                    }
                }
            }

            // Pick the active team: prefer (1) an explicit request, (2) the team
            // just claimed via invite, then (3) the last team this user viewed —
            // so a multi-team user lands where they expect instead of an
            // arbitrary first team. Validate against current memberships; if the
            // remembered team is gone, fall back to the first team.
            preferred = preferred ?? persistedActiveTeamID
            // A remembered / explicitly-requested team always wins — skip the picker.
            if let preferred,
               let team = bootstrap.teams.first(where: { $0.id == preferred }) {
                let result = try await store.switchActiveTeam(teamID: team.id)
                if !result.refreshToken.isEmpty {
                    try await store.setSession(refreshToken: result.refreshToken)
                }
                if let memberActorID = result.actorID ?? bootstrap.memberActorIDByTeam[team.id] ?? bootstrap.memberActorID {
                    setCurrentContext(AppContext(team: team, memberActorID: memberActorID))
                    route = .ready
                    return
                }
            }

            // Without a remembered team, only the signed-in account's home org
            // is on offer: membership comes back phone-wide, so otherwise the
            // account picked at login (phone picker, admin console) would decide
            // nothing. The remembered team above is deliberately NOT narrowed —
            // sign-out clears it, so one that survives is a relaunch after a
            // cross-org switch the user made in Settings.
            let candidateTeams = Self.scoped(bootstrap.teams, toOrg: bootstrap.homeOrgID) { $0.orgID }

            // No remembered choice but the user belongs to >1 team — let them
            // pick (grouped by org). Load org info; fall back to bootstrap teams
            // (no org grouping) if the scope=all call fails.
            if candidateTeams.count > 1 {
                let choices = (try? await store.listAllMyTeams())
                    ?? candidateTeams.map {
                        MembershipTeam(id: $0.id, name: $0.name, slug: $0.slug, orgID: $0.orgID, orgName: nil)
                    }
                teamChoices = Self.scoped(choices, toOrg: bootstrap.homeOrgID) { $0.orgID }
                route = .selectTeam
                return
            }

            // Exactly one team — adopt it directly.
            if let team = candidateTeams.first {
                let result = try await store.switchActiveTeam(teamID: team.id)
                if !result.refreshToken.isEmpty {
                    try await store.setSession(refreshToken: result.refreshToken)
                }
                if let memberActorID = result.actorID ?? bootstrap.memberActorIDByTeam[team.id] ?? bootstrap.memberActorID {
                    setCurrentContext(AppContext(team: team, memberActorID: memberActorID))
                    route = .ready
                    return
                }
            }

            // No team, and the user said they are joining an existing one:
            // auto-creating would drop them into an empty team that looks
            // like the right place. Show the no-team screen instead.
            if onboardingIntent == .join {
                route = .noTeam
                return
            }

            // No team yet. Auto-create one after invite handling so newly
            // registered users who were not invited anywhere land directly
            // in the app instead of getting stuck on the manual team screen.
            //
            // Always the bootstrap endpoint now: the server owns the decision
            // (mint an org named after the caller when they have none, then
            // enter that org's public default team, creating it on first use).
            // The client used to pick a random name here, which is what put
            // every new user's team in the shared default org under a name
            // nobody recognised.
            let created = try await measureOnboarding("bootstrapTeam.auto") {
                try await store.bootstrapTeam()
            }
            pendingCreatedTeam = created
            setCurrentContext(AppContext(team: created.team, memberActorID: created.memberActorID))
            route = .ready
        } catch is AuthRequired {
            currentContext = nil
            isAnonymous = false
            route = .needsAuth
        } catch {
            // A session whose user no longer exists server-side (e.g. an
            // anonymous account that was deleted) keeps a locally-valid-looking
            // JWT, so it slips past ensureSession and only fails when an
            // authenticated call rejects it ("User from sub claim in JWT does
            // not exist"). Dead-ending on the Setup-Failed/Retry screen loops
            // forever because the stored token is permanently useless. Clear the
            // session and bounce to auth so a fresh (anonymous) session can be
            // minted instead.
            if AuthErrorClassifier.isInvalidSession(error) {
                try? await store.signOut()
                persistActiveTeam(nil)
                currentContext = nil
                isAnonymous = false
                route = .needsAuth
                return
            }
            // No network: open the app on the last team this device was in
            // rather than dead-ending on Setup Failed. The local session got
            // us past ensureSession, and the cache holds what the screens
            // show; memberships are rechecked when the network returns.
            if NetworkErrorClassifier.isUnreachable(error), let cached = lastContext {
                onboardingLogger.info("bootstrap offline; entering last team from cache")
                isAnonymous = await store.isAnonymous()
                setCurrentContext(cached)
                isOfflineLaunch = true
                route = .ready
                return
            }
            currentContext = nil
            isAnonymous = false
            route = .failed
            errorMessage = error.localizedDescription
        }
    }

    /// Whether this launch can open on the cached team. Not when anything
    /// asks for a specific place — a team switch, an invite to claim (it may
    /// target another team, and the claim must run before any team pick) —
    /// and not without a session that will outlive the check.
    private func canEnterFromCache(preferring preferredTeamID: String?) async -> Bool {
        guard preferredTeamID == nil,
              (pendingInviteToken ?? "").isEmpty,
              (defaults.string(forKey: InviteDeepLink.pendingTokenDefaultsKey) ?? "").isEmpty,
              (defaults.string(forKey: InviteDeepLink.pendingJoinLinkTokenDefaultsKey) ?? "").isEmpty,
              let cached = lastContext,
              cached.team.id == persistedActiveTeamID
        else { return false }
        return await store.hasFreshSession()
    }

    /// After an offline launch, check the team is still one of the user's
    /// memberships. Quiet: no splash, no route change while it still is. Gone
    /// (removed while offline) → a full bootstrap picks the right place.
    /// Still offline → stays flagged for the next attempt.
    public func revalidateAfterOfflineLaunch() async {
        guard isOfflineLaunch, !isBusy, let context = currentContext else { return }
        do {
            let bootstrap = try await store.loadBootstrap()
            isOfflineLaunch = false
            if !bootstrap.teams.contains(where: { $0.id == context.team.id }) {
                await self.bootstrap(preferringTeamID: nil, allowCachedEntry: false)
            }
        } catch is AuthRequired {
            isOfflineLaunch = false
            await self.bootstrap(preferringTeamID: nil, allowCachedEntry: false)
        } catch {
            if !NetworkErrorClassifier.isUnreachable(error) {
                onboardingLogger.error("offline revalidation failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    public func createTeam(named rawName: String) async {
        let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else {
            errorMessage = String(localized: "Team name is required.")
            route = .createTeam
            return
        }

        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }

        do {
            let created = try await store.createTeam(named: name)
            pendingCreatedTeam = created
            setCurrentContext(AppContext(team: created.team, memberActorID: created.memberActorID))
            route = .ready
        } catch {
            route = .createTeam
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Auth sign-in

    public func signIn(email: String, password: String) async {
        await performAuth { try await self.store.signIn(email: email, password: password) }
    }

    public func signUp(email: String, password: String) async {
        await performAuth { try await self.store.signUp(email: email, password: password) }
    }

    public func sendEmailOTP(email: String) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            try await store.sendEmailOTP(email: email)
            pendingEmailOTPEmail = email
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func verifyOTP(email: String, token: String) async {
        await performAuth { try await self.store.verifyOTP(email: email, token: token) }
    }

    public func resetPendingEmailOTP() {
        pendingEmailOTPEmail = nil
        errorMessage = nil
    }

    public func sendPhoneOTP(phone: String) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            try await store.sendPhoneOTP(phone: phone)
            pendingPhoneOTPPhone = phone
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func verifyPhoneOTP(phone: String, token: String) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        upgradeCollision = nil
        defer { isBusy = false }
        do {
            guard let cloudStore = store as? CloudAPIAppOnboardingStore else {
                // Fallback for non-cloud stores (e.g. mocks): protocol throws, no result.
                try await store.verifyPhoneOTP(phone: phone, token: token)
                await bootstrap()
                return
            }
            let result = try await cloudStore.verifyPhoneOTPResult(phone: phone, token: token)
            switch result {
            case .session:
                phoneMultipleUsers = []
                pendingPhoneOTPTokenForMultiUser = ""
                // Clear busy before bootstrap() — it guards on !isBusy and would
                // otherwise no-op, leaving the user stuck on the login screen.
                isBusy = false
                await bootstrap()
            case .multiUser(let users):
                phoneMultipleUsers = users
                pendingPhoneOTPTokenForMultiUser = token
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    /// Complete sign-in after the user picks one of the multi-account options.
    public func selectPhoneUser(_ user: PhoneUser) async {
        guard !isBusy else { return }
        guard let phone = pendingPhoneOTPPhone, !phone.isEmpty else { return }
        let token = pendingPhoneOTPTokenForMultiUser
        guard !token.isEmpty else { return }

        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            guard let cloudStore = store as? CloudAPIAppOnboardingStore else {
                return
            }
            try await cloudStore.loginWithPhoneUser(phone: phone, token: token, userId: user.id)
            phoneMultipleUsers = []
            pendingPhoneOTPTokenForMultiUser = ""
            // Clear busy before bootstrap() — it guards on !isBusy and would
            // otherwise no-op, leaving the user stuck on the picker.
            isBusy = false
            await bootstrap()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    public func resetPendingPhoneOTP() {
        pendingPhoneOTPPhone = nil
        errorMessage = nil
    }

    public func signInWithApple() async {
#if os(iOS)
        await performAuth {
            let (idToken, nonce) = try await AppleSignInHandler.shared.request()
            try await self.store.signInWithAppleCredential(idToken: idToken, nonce: nonce)
        }
#endif
    }

    public func signInWithGoogle() async {
        await performAuth { try await self.store.signInWithGoogle() }
    }

    /// Returns the FC OAuth authorize URL (with a fresh PKCE challenge already
    /// embedded) that the UI layer should open in ASWebAuthenticationSession.
    /// Returns nil if the underlying store does not support PKCE OAuth (e.g.
    /// the Supabase store — callers should guard accordingly).
    public func oauthAuthorizeURL() async -> URL? {
        await (store as? CloudAPIAppOnboardingStore)?.oauthAuthorizeURL()
    }

    /// Claim an invite without knowing in advance whether it's a fresh member
    /// invite or an agent / member re-invite (which returns a refresh_token we
    /// adopt directly). Tries the unauthenticated claim first; if the RPC says
    /// auth is required, the token is stashed and the user is sent to sign-in —
    /// `bootstrap()` claims it for them once a real account exists.
    ///
    /// That stash-then-sign-in shape replaced "sign in anonymously, then
    /// claim". A member invite cannot be claimed anonymously anyway
    /// (claim_team_invite refuses it server-side), so the old path only ever
    /// worked by minting a throwaway user first — which is exactly what this
    /// product no longer does.
    public func claimInviteSmart(token: String) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil

        // We're claiming this token explicitly now, so drop any cold-launch
        // deeplink stash for it — otherwise the bootstrap() call below would
        // re-claim the (now consumed) token, fail, and sign out the session we
        // just adopted.
        defaults.removeObject(forKey: InviteDeepLink.pendingTokenDefaultsKey)

        // Make sure no stale session lingers — re-invite should land us on
        // the target's user_id, not whoever was signed in before.
        try? await store.signOut()

        let result: ClaimResult
        do {
            result = try await store.claimInvite(token: token)
        } catch {
            // Most likely: 'member claim requires authentication' (42501).
            // The token is unconsumed — keep it and route to sign-in; the
            // bootstrap() after authentication picks the stash back up and
            // claims it.
            defaults.set(token, forKey: InviteDeepLink.pendingTokenDefaultsKey)
            errorMessage = nil
            isBusy = false
            route = .needsAuth
            return
        }

        if let rt = result.refreshToken {
            do {
                try await store.setSession(refreshToken: rt)
            } catch {
                // Claim succeeded (token consumed) but session adoption
                // failed — falling back would re-attempt with a spent
                // token and produce a misleading error. Surface the real
                // failure instead and require a fresh invite.
                errorMessage = String(localized: "Sign-in failed after redeeming the invite. Ask the team admin for a fresh link. (\(error.localizedDescription))")
                isBusy = false
                return
            }
            isBusy = false
            await bootstrap(preferringTeamID: result.teamID)
            return
        }

        // No refresh token: fresh-member invite that succeeded
        // unauthenticated (shouldn't normally happen, but bootstrap anyway).
        isBusy = false
        await bootstrap(preferringTeamID: result.teamID)
    }

    public func accessToken() async throws -> String {
        try await store.accessToken()
    }

    /// The authenticated user's id, as opposed to the member actor id in
    /// `currentContext`. The two are different UUIDs and are not
    /// interchangeable: FC addresses a user's inbox topic by this one.
    ///
    /// Read from the access token's `sub`, so it needs no extra round trip and
    /// is available wherever a token is.
    public func currentUserID() async -> String? {
        guard let token = try? await store.accessToken() else { return nil }
        return SessionStore.jwtSubject(token)
    }

    /// Narrow `items` to one org. Falls back to the whole list when `org` is nil
    /// or none of the items belong to it, so the scope can only focus the
    /// choice, never strand the user without a team.
    nonisolated static func scoped<T>(_ items: [T], toOrg org: String?, orgID: (T) -> String?) -> [T] {
        guard let org else { return items }
        let inOrg = items.filter { orgID($0) == org }
        return inOrg.isEmpty ? items : inOrg
    }

    public func signOut() async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        do {
            try await store.signOut()
        } catch {
            errorMessage = error.localizedDescription
        }
        currentContext = nil
        persistActiveTeam(nil)
        teamRuntimeContext = nil
        pendingCreatedTeam = nil
        pendingEmailOTPEmail = nil
        upgradeCollision = nil
        isAnonymous = false
        currentUserEmail = nil
        route = .needsAuth
        isBusy = false
    }

    /// The server ended this session (it refused the refresh token), so
    /// nothing signed-in can load any more. Unlike `signOut()` there is no
    /// remote session left to end, so the store is not called. The remembered
    /// team is kept: the same person is the likeliest to sign back in, and
    /// bootstrap re-checks membership before honoring it.
    ///
    /// Returns false when already on sign-in, where there is nothing to leave
    /// and an in-progress sign-in's own message must not be replaced.
    @discardableResult
    public func handleSessionRevoked() -> Bool {
        guard route != .needsAuth else { return false }
        currentContext = nil
        isOfflineLaunch = false
        defaults.removeObject(forKey: Self.lastContextKey)
        teamRuntimeContext = nil
        pendingCreatedTeam = nil
        pendingEmailOTPEmail = nil
        upgradeCollision = nil
        isAnonymous = false
        currentUserEmail = nil
        errorMessage = String(localized: "You were signed out. Sign in again to continue.")
        route = .needsAuth
        return true
    }

    public func handleAuthCallback(url: URL) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        do {
            try await store.handleAuthCallback(url: url)
            pendingEmailOTPEmail = nil
            isBusy = false
            await bootstrap()
        } catch {
            isBusy = false
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Private helpers

    /// After a sign-in that names a person (email, password, Apple, Google):
    /// several identities → show the org picker and return true; exactly one
    /// that is not this account → become it. Best effort — a failed lookup
    /// keeps the signed-in account.
    private func offerIdentityChoice() async -> Bool {
        do {
            let identities = try await store.listMyIdentities()
            if identities.count > 1 {
                identityChoices = identities
                route = .selectIdentity
                return true
            }
            if let only = identities.first, identities.count == 1, !only.isCurrent {
                try await store.switchIdentity(userID: only.userID)
            }
        } catch {
            onboardingLogger.error("identity lookup failed: \(error.localizedDescription, privacy: .public)")
        }
        return false
    }

    /// The org picker's choice: swap to that identity's session (unless it is
    /// the current one) and carry on with the normal team bootstrap.
    public func chooseIdentity(_ identity: MyIdentity) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        do {
            if !identity.isCurrent {
                try await store.switchIdentity(userID: identity.userID)
            }
            isBusy = false
            identityChoices = []
            await bootstrap()
        } catch {
            isBusy = false
            errorMessage = error.localizedDescription
        }
    }

    /// Device login (扫码登录): the signed-in desktop approved this phone and
    /// handed over a refresh token for its own account. Installed through the
    /// same `setSession(refreshToken:)` an identity switch uses, then the
    /// normal team bootstrap. No identity picker — the desktop already chose.
    public func adoptDeviceLoginSession(refreshToken: String) async throws {
        try await store.setSession(refreshToken: refreshToken)
        pendingEmailOTPEmail = nil
        pendingPhoneOTPPhone = nil
        upgradeCollision = nil
        errorMessage = nil
        // Runs in its own task: bootstrap() moves the route off .needsAuth,
        // which tears down the scan sheet, and the sheet's onDisappear cancels
        // the task that called us. Inheriting that cancellation would fail the
        // bootstrap's requests with URLError.cancelled and land on Setup Failed.
        await Task { await self.bootstrap() }.value
    }

    private func performAuth(_ action: @escaping () async throws -> Void) async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        upgradeCollision = nil
        do {
            try await action()
            isBusy = false
            if await offerIdentityChoice() { return }
            await bootstrap()
        } catch let outcome as UpgradeOutcome {
            // Anonymous upgrade hit an email/phone already owned by another
            // account. Surface it as a typed collision (not a raw error) so the
            // upgrade UI can offer the "sign in instead" path.
            isBusy = false
            upgradeCollision = outcome
        } catch {
            isBusy = false
            errorMessage = error.localizedDescription
        }
    }
}
