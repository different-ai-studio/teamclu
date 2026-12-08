import XCTest
import SwiftData
@testable import AMUXCore

/// Outbox robustness: rows a killed process left in flight, offline sends,
/// and requests the server refuses outright.
@MainActor
final class OutboxRecoveryTests: XCTestCase {
    private var container: ModelContainer!
    private var repo: RecordingMessagesRepository!
    private var service: TeamcluService!

    override func setUp() async throws {
        repo = RecordingMessagesRepository()
        let mqtt = MQTTService(subscribeHook: { _ in }, unsubscribeHook: { _ in })
        container = try ModelContainer(
            for: Session.self, AgentAttachment.self, AgentEvent.self, OutboxMessage.self, AttachmentUpload.self,
            configurations: ModelConfiguration(isStoredInMemoryOnly: true)
        )
        service = TeamcluService()
        service.configureRuntimeForTesting(mqtt: mqtt, teamId: "team-1", peerId: "p",
                                           modelContainer: container, messagesRepository: repo)
        service.setLocalMemberIdForTesting("human-1")
    }

    private func sender(reachable: Bool = true) -> OutboxSender {
        OutboxSender(teamclu: service, modelContainer: container, reachability: {
            AsyncStream { $0.yield(reachable) }
        })
    }

    private func row(_ id: String) -> OutboxMessage? {
        let ctx = ModelContext(container)
        return try? ctx.fetch(FetchDescriptor<OutboxMessage>(predicate: #Predicate { $0.messageID == id })).first
    }

    private func waitUntil(_ condition: () async -> Bool) async throws {
        for _ in 0..<80 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
    }

    func testAStaleInFlightRowIsSentAfterRelaunch() async throws {
        let ctx = ModelContext(container)
        let stale = OutboxMessage(messageID: "m-stale", sessionID: "s-1", senderActorID: "human-1",
                                  content: "hi", mentionActorIDs: [], modelID: nil)
        stale.state = .inFlight
        ctx.insert(stale)
        try ctx.save()

        let outbox = sender()
        await outbox.start()
        try await waitUntil { await !repo.inserted.isEmpty }
        await outbox.stop()

        let inserted = await repo.inserted
        XCTAssertEqual(inserted.map(\.id), ["m-stale"])
        XCTAssertEqual(row("m-stale")?.state, .delivered)
    }

    func testAStuckInFlightRowCanBeRetried() async throws {
        let ctx = ModelContext(container)
        let stuck = OutboxMessage(messageID: "m-stuck", sessionID: "s-1", senderActorID: "human-1",
                                  content: "hi", mentionActorIDs: [], modelID: nil)
        stuck.state = .inFlight
        stuck.attemptCount = 3
        ctx.insert(stuck)
        try ctx.save()

        await sender().retry(messageID: "m-stuck")
        XCTAssertEqual(row("m-stuck")?.state, .pending)
        XCTAssertEqual(row("m-stuck")?.attemptCount, 0)
    }

    func testARefusedRequestFailsWithoutRetrying() async throws {
        await repo.failInserts(with: CloudAPIError.requestFailed(status: 403, code: "forbidden", message: "no"))
        let outbox = sender()
        await outbox.start()
        await outbox.enqueue(messageID: "m-403", sessionID: "s-1", senderActorID: "human-1",
                             content: "hi", mentionActorIDs: [], modelID: nil)
        try await waitUntil { self.row("m-403")?.state == .failed }
        await outbox.stop()

        XCTAssertEqual(row("m-403")?.state, .failed)
        XCTAssertEqual(row("m-403")?.attemptCount, 1)
        let failed = await repo.failedInserts
        XCTAssertEqual(failed, 1)
    }

    func testAnOfflineFailureDoesNotSpendAnAttempt() async throws {
        await repo.failInserts(with: URLError(.notConnectedToInternet))
        let outbox = sender()
        await outbox.start()
        await outbox.enqueue(messageID: "m-off", sessionID: "s-1", senderActorID: "human-1",
                             content: "hi", mentionActorIDs: [], modelID: nil)
        try await waitUntil { await repo.failedInserts > 0 }
        try await Task.sleep(for: .milliseconds(100))
        await outbox.stop()

        XCTAssertEqual(row("m-off")?.state, .pending)
        XCTAssertEqual(row("m-off")?.attemptCount, 0)
        XCTAssertNotNil(row("m-off")?.nextAttemptAt, "parked until the network is back")
    }

    func testNothingIsAttemptedWhileOffline() async throws {
        let outbox = sender(reachable: false)
        await outbox.start()
        try await Task.sleep(for: .milliseconds(50))
        await outbox.enqueue(messageID: "m-wait", sessionID: "s-1", senderActorID: "human-1",
                             content: "hi", mentionActorIDs: [], modelID: nil)
        try await Task.sleep(for: .milliseconds(200))
        await outbox.stop()

        let inserted = await repo.inserted
        XCTAssertTrue(inserted.isEmpty)
        XCTAssertEqual(row("m-wait")?.state, .pending)
        XCTAssertEqual(row("m-wait")?.attemptCount, 0)
    }

    func testRetryableAndPermanentStatuses() {
        for status in [400, 403, 404, 422] {
            XCTAssertTrue(OutboxSender.isPermanentFailure(
                CloudAPIError.requestFailed(status: status, code: nil, message: "")), "\(status)")
        }
        for status in [401, 408, 429, 500, 503] {
            XCTAssertFalse(OutboxSender.isPermanentFailure(
                CloudAPIError.requestFailed(status: status, code: nil, message: "")), "\(status)")
        }
        XCTAssertFalse(OutboxSender.isPermanentFailure(URLError(.timedOut)))
    }

    func testTheAppWideSenderIsShared() async {
        let a = OutboxSender.appWide(teamclu: service, modelContainer: container)
        let b = OutboxSender.appWide(teamclu: service, modelContainer: container)
        XCTAssertTrue(a === b)
        await OutboxSender.stopAppWide()
        let c = OutboxSender.appWide(teamclu: service, modelContainer: container)
        XCTAssertFalse(a === c)
        await OutboxSender.stopAppWide()
    }
}
