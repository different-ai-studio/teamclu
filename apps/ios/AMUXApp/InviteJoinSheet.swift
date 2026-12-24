import SwiftUI
import AMUXCore
import AMUXSharedUI

// MARK: - InviteJoinSheet

/// Lets the user paste a `teamclu://invite?token=…` link (or a bare token)
/// before they have a session. Two paths: "Continue" joins anonymously (then
/// RootView replays the token through the usual claim pipeline), or "I
/// already have an account" routes to sign-in with the token stashed so an
/// existing user joins the team under their real identity.
///
/// With `onJoinSignedIn` set (the no-team screen, already signed in) there is
/// one path: claim as the current account. `claimInviteSmart` must not be used
/// there — it signs out first.
struct InviteJoinSheet: View {
    @Bindable var coordinator: AppOnboardingCoordinator
    @Environment(\.dismiss) private var dismiss
    @State private var raw: String = ""
    @State private var localError: String?

    /// Claims the parsed token as the signed-in user. When set, replaces the
    /// signed-out paths below.
    var onJoinSignedIn: ((String) async -> Void)? = nil

    /// Called with the parsed token when the user chooses to sign in to an
    /// existing account instead of joining anonymously.
    var onUseExistingAccount: ((String) -> Void)? = nil

    /// Signed-out only: a join link (`https://host/join/<token>`) can't be
    /// redeemed without an account, so it is handed back — with the server
    /// the link names — for the caller to route through sign-in.
    var onJoinLinkNeedsSignIn: ((_ token: String, _ cloudAPIURL: URL?) -> Void)? = nil

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Join with invite link")
                        .font(.title2.bold())
                    Text(onJoinSignedIn == nil
                         ? "Paste the link your teammate shared. Continue as a guest, or sign in to an account you already have."
                         : "Paste the link your teammate shared to join their team with this account.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }

                TextField("teamclu://invite?token=… or just the token",
                          text: $raw,
                          axis: .vertical)
                    .lineLimit(2...4)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(Color.amux.pebble)
                    )
                    .onChange(of: raw) { _, _ in
                        // Clear stale errors as soon as the user edits the
                        // field so a retry doesn't show last attempt's copy.
                        if localError != nil { localError = nil }
                        if coordinator.errorMessage != nil { coordinator.errorMessage = nil }
                    }

                if let inlineError {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(Color.amux.cinnabar)
                        Text(inlineError)
                            .font(.footnote)
                            .foregroundStyle(Color.amux.onyx)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(Color.amux.cinnabar.opacity(0.10))
                    )
                }

                Button {
                    submit()
                } label: {
                    Text(coordinator.isBusy ? "Joining…" : "Continue")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                }
                .glassProminentButtonStyle()
                .controlSize(.large)
                .disabled(coordinator.isBusy ||
                          raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if onJoinSignedIn == nil {
                    Button {
                        useExistingAccount()
                    } label: {
                        Text("I already have an account")
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Color.amux.cinnabar)
                    .disabled(coordinator.isBusy ||
                              raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("invite.useExistingAccountButton")
                }

                Spacer(minLength: 0)
            }
            .padding(20)
            .navigationTitle("Invite")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    ToolbarIconButton(.close, "Cancel") { dismiss() }
                }
            }
        }
    }

    private var inlineError: String? {
        if let local = localError, !local.isEmpty { return local }
        if let remote = coordinator.errorMessage, !remote.isEmpty { return remote }
        return nil
    }

    private func submit() {
        if let login = InviteURL.parseLoginLink(raw) {
            localError = nil
            coordinator.errorMessage = nil
            if let cloudAPIURL = login.cloudAPIURL {
                _ = CloudAPIConfigurationStore.adoptServer(cloudAPIURL)
            }
            Task {
                let ok = await coordinator.redeemLoginHandoff(code: login.code, cloudAPIURL: login.cloudAPIURL)
                await MainActor.run {
                    if ok {
                        dismiss()
                    }
                }
            }
            return
        }
        if let join = parseJoinToken(raw) {
            if routeJoinLinkToSignIn(join) { return }
            localError = nil
            coordinator.errorMessage = nil
            Task {
                await coordinator.joinByLink(token: join.token, cloudAPIURL: join.cloudAPIURL)
                await MainActor.run {
                    if coordinator.route == .ready {
                        dismiss()
                    }
                }
            }
            return
        }
        guard let token = parseToken(raw) else {
            localError = String(localized: "Couldn't read a token from that link.")
            return
        }
        localError = nil
        coordinator.errorMessage = nil
        Task {
            if let onJoinSignedIn {
                await onJoinSignedIn(token)
            } else {
                await coordinator.claimInviteSmart(token: token)
            }
            await MainActor.run {
                // Only dismiss on success — on failure the sheet stays open
                // with the error inline so the user can paste a new token
                // without navigating back through Welcome → ChooseAuth.
                if coordinator.route == .ready {
                    dismiss()
                }
            }
        }
    }

    private func useExistingAccount() {
        if let join = parseJoinToken(raw), routeJoinLinkToSignIn(join) { return }
        guard let token = parseToken(raw) else {
            localError = String(localized: "Couldn't read a token from that link.")
            return
        }
        localError = nil
        coordinator.errorMessage = nil
        dismiss()
        onUseExistingAccount?(token)
    }

    /// Signed out, a join link goes through sign-in first (redeeming needs an
    /// account). Returns false when signed in — then it is redeemed in place.
    private func routeJoinLinkToSignIn(_ join: (token: String, cloudAPIURL: URL?)) -> Bool {
        guard onJoinSignedIn == nil, let onJoinLinkNeedsSignIn else { return false }
        localError = nil
        coordinator.errorMessage = nil
        dismiss()
        onJoinLinkNeedsSignIn(join.token, join.cloudAPIURL)
        return true
    }

    /// Named invites only. A join link must not go through the claim callback.
    private func parseToken(_ raw: String) -> String? {
        InviteURL.parseInviteToken(raw)
    }

    private func parseJoinToken(_ raw: String) -> (token: String, cloudAPIURL: URL?)? {
        InviteURL.parseJoinLink(raw)
    }
}
