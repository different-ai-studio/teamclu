// apps/ios/AMUXApp/AgentTurnActivityController.swift
import ActivityKit
import Foundation
import AMUXCore

/// Drives one Live Activity per session whose agent is working, from the
/// snapshots the session view reports (`TurnActivitySink`).
///
/// Started only while the app is in front — ActivityKit refuses a request
/// from the background — and ended by whichever comes first: the open
/// session seeing the turn finish, the session list seeing it go quiet, or
/// the agent's reply arriving as a push while the app is in the background.
/// A turn that ends with the app killed is ended by the server: each activity
/// is requested with a push token, reported to FC (`tokenReporter`), and FC
/// sends ActivityKit an `end` when the turn's agent_reply is stored (#1706).
/// `staleDate` remains the fallback when no token was ever reported.
@MainActor
final class AgentTurnActivityController: TurnActivitySink {
    static let shared = AgentTurnActivityController()

    /// Live Activity budget: ActivityKit throttles frequent updates, and a
    /// line that changes ten times a second is unreadable anyway.
    private let minimumUpdateInterval: TimeInterval = 2
    /// Past this with no update the system greys the activity ("No recent
    /// updates"), which is the honest state when nothing will end it.
    private let staleAfter: TimeInterval = 15 * 60
    private var lastUpdate: [String: (state: AgentTurnAttributes.ContentState, at: Date)] = [:]
    /// Ends with no answer to show (the session list saw the turn go quiet),
    /// held back briefly: the same idle event usually also reaches an open
    /// session view, which ends it with the answer's opening instead.
    private var deferredEnds: [String: Task<Void, Never>] = [:]
    private let deferredEndDelay: Duration = .milliseconds(1500)
    /// Reports each activity's push token so the server can end it. Set by
    /// `PushBootstrap` once the Cloud API is configured; nil means activities
    /// are requested without a token, as before.
    var tokenReporter: (any LiveActivityTokenReporter)?
    /// One push-token watcher per session's live activity.
    private var tokenWatchers: [String: Task<Void, Never>] = [:]
    /// The token last reported for each session, retired when it ends.
    private var reportedTokens: [String: String] = [:]
    /// The agent each session's activity follows, sent with its token.
    private var agentBySession: [String: String] = [:]
    /// Token upload attempts before giving up on the server-side end.
    private let tokenReportAttempts = 3

    private func activity(for sessionID: String) -> Activity<AgentTurnAttributes>? {
        Self.live(sessionID)
    }

    nonisolated private static func live(_ sessionID: String) -> Activity<AgentTurnAttributes>? {
        Activity<AgentTurnAttributes>.activities.first {
            $0.attributes.sessionID == sessionID && $0.activityState == .active
        }
    }

    func update(_ snapshot: TurnActivitySnapshot) {
        // A new turn started before a deferred end fired: keep the activity.
        deferredEnds.removeValue(forKey: snapshot.sessionID)?.cancel()
        let state = AgentTurnAttributes.ContentState(
            phase: snapshot.phase == .waitingApproval ? .waitingApproval : .running,
            line: snapshot.latestLine ?? lastUpdate[snapshot.sessionID]?.state.line ?? "",
            updatedAt: .now
        )
        if let previous = lastUpdate[snapshot.sessionID] {
            let samePhase = previous.state.phase == state.phase
            if samePhase, previous.state.line == state.line { return }
            if samePhase, Date.now.timeIntervalSince(previous.at) < minimumUpdateInterval { return }
        }
        lastUpdate[snapshot.sessionID] = (state, .now)
        if let agent = snapshot.agentActorID { agentBySession[snapshot.sessionID] = agent }
        let content = ActivityContent(state: state, staleDate: .now.addingTimeInterval(staleAfter))

        if activity(for: snapshot.sessionID) != nil {
            let sessionID = snapshot.sessionID
            // Looked up again off the main actor: `Activity` isn't Sendable.
            Task.detached { await Self.live(sessionID)?.update(content) }
            return
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        do {
            _ = try Activity.request(
                attributes: AgentTurnAttributes(
                    sessionID: snapshot.sessionID,
                    sessionTitle: snapshot.sessionTitle,
                    agentName: snapshot.agentName
                ),
                content: content,
                pushType: tokenReporter == nil ? nil : .token
            )
            watchPushToken(sessionID: snapshot.sessionID)
        } catch {
            // Background, disabled by the user, or over the system cap:
            // nothing to show, nothing to retry.
            NSLog("[live-activity] request failed: \(error.localizedDescription)")
        }
    }

    func finish(sessionID: String, finalLine: String?) {
        guard finalLine != nil else {
            guard deferredEnds[sessionID] == nil, activity(for: sessionID) != nil else { return }
            deferredEnds[sessionID] = Task { [weak self, deferredEndDelay] in
                try? await Task.sleep(for: deferredEndDelay)
                guard let self, !Task.isCancelled else { return }
                self.deferredEnds[sessionID] = nil
                self.end(sessionID: sessionID, finalLine: nil)
            }
            return
        }
        deferredEnds.removeValue(forKey: sessionID)?.cancel()
        end(sessionID: sessionID, finalLine: finalLine)
    }

    /// Reports the activity's push token, and its replacements: ActivityKit
    /// may rotate it while the activity lives. Looked up off the main actor,
    /// like every other `Activity` use here, because `Activity` isn't Sendable.
    private func watchPushToken(sessionID: String) {
        guard let reporter = tokenReporter else { return }
        tokenWatchers.removeValue(forKey: sessionID)?.cancel()
        let agentActorID = agentBySession[sessionID]
        let attempts = tokenReportAttempts
        tokenWatchers[sessionID] = Task.detached { [weak self] in
            guard let activity = Self.live(sessionID) else { return }
            for await data in activity.pushTokenUpdates {
                if Task.isCancelled { return }
                let token = apnsTokenHex(data)
                // A few tries, backing off: without the token the server
                // cannot end the activity once the app is gone.
                for attempt in 1...attempts {
                    do {
                        try await reporter.register(sessionID: sessionID, token: token, agentActorID: agentActorID)
                        await self?.noteReported(token, sessionID: sessionID)
                        break
                    } catch {
                        NSLog("[live-activity] token report failed (try \(attempt)): \(error.localizedDescription)")
                        guard attempt < attempts else { break }
                        try? await Task.sleep(for: .seconds(Double(1 << attempt)))
                        if Task.isCancelled { return }
                    }
                }
            }
        }
    }

    /// Launch and every return to the foreground: end activities that have
    /// gone stale — no update for `staleAfter`. While the app is in front
    /// an active turn updates its activity far more often than that, so one
    /// this quiet was left behind: its turn ended (or its approval was
    /// answered) while the app was away and the server's `end` never came —
    /// no push token, or no APNs on that deployment. Left up, it kept
    /// claiming "Needs your approval" for hours. A turn that is in fact
    /// still running gets a fresh activity on its next update.
    func endStaleActivities() {
        let cutoff = Date.now.addingTimeInterval(-staleAfter)
        for activity in Activity<AgentTurnAttributes>.activities where activity.activityState == .active {
            let state = activity.content.state
            guard state.phase == .done || state.updatedAt < cutoff else { continue }
            let sessionID = activity.attributes.sessionID
            deferredEnds.removeValue(forKey: sessionID)?.cancel()
            forget(sessionID: sessionID)
            Task.detached {
                await Self.live(sessionID)?.end(nil, dismissalPolicy: .immediate)
            }
        }
    }

    /// Sign-out: every activity on the lock screen is the old account's.
    func endAll() async {
        for task in deferredEnds.values { task.cancel() }
        deferredEnds.removeAll()
        for task in tokenWatchers.values { task.cancel() }
        tokenWatchers.removeAll()
        if let reporter = tokenReporter {
            // Best effort while the bearer still works; the server prunes
            // whatever this misses.
            for (sessionID, token) in reportedTokens {
                Task.detached { try? await reporter.unregister(sessionID: sessionID, token: token) }
            }
        }
        reportedTokens.removeAll()
        lastUpdate.removeAll()
        agentBySession.removeAll()
        await Task.detached {
            for activity in Activity<AgentTurnAttributes>.activities {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }.value
    }

    private func noteReported(_ token: String, sessionID: String) {
        reportedTokens[sessionID] = token
    }

    /// Drops what this run tracks for a session's activity and retires its
    /// push token with the server.
    @discardableResult
    private func forget(sessionID: String) -> (state: AgentTurnAttributes.ContentState, at: Date)? {
        tokenWatchers.removeValue(forKey: sessionID)?.cancel()
        if let reporter = tokenReporter, let token = reportedTokens.removeValue(forKey: sessionID) {
            // The server drops the row itself after its own `end`; this covers
            // the activity this device ended first. Naming the token keeps a
            // late DELETE from removing the next turn's activity.
            Task.detached { try? await reporter.unregister(sessionID: sessionID, token: token) }
        }
        agentBySession.removeValue(forKey: sessionID)
        return lastUpdate.removeValue(forKey: sessionID)
    }

    private func end(sessionID: String, finalLine: String?) {
        let previous = forget(sessionID: sessionID)
        guard let activity = activity(for: sessionID) else { return }
        let state = AgentTurnAttributes.ContentState(
            phase: .done,
            line: finalLine ?? previous?.state.line ?? activity.content.state.line,
            updatedAt: .now
        )
        Task.detached {
            // Kept briefly on the lock screen so a glance shows the result.
            await Self.live(sessionID)?.end(ActivityContent(state: state, staleDate: nil),
                                            dismissalPolicy: .after(.now.addingTimeInterval(10 * 60)))
        }
    }
}
