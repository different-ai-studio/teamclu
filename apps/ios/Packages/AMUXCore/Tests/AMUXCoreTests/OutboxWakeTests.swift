import XCTest
import SwiftData
@testable import AMUXCore


/// A message enqueued while the outbox is idle goes out right away, not on
/// the idle loop's next one-second tick.
@MainActor
final class OutboxWakeTests: XCTestCase {
    func testEnqueueWakesTheIdleLoop() async throws {
        let repo = RecordingMessagesRepository()
        let mqtt = MQTTService(subscribeHook: { _ in }, unsubscribeHook: { _ in })
        let container = try ModelContainer(
            for: Session.self, AgentAttachment.self, AgentEvent.self, OutboxMessage.self,
            configurations: ModelConfiguration(isStoredInMemoryOnly: true)
        )
        let service = TeamcluService()
        service.configureRuntimeForTesting(mqtt: mqtt, teamId: "team-1", peerId: "p",
                                           modelContainer: container, messagesRepository: repo)
        service.setLocalMemberIdForTesting("human-1")
        let outbox = OutboxSender(teamclu: service, modelContainer: container)
        await outbox.start()
        // Let the loop find nothing and go idle.
        try await Task.sleep(for: .milliseconds(150))

        let enqueued = ContinuousClock.now
        await outbox.enqueue(messageID: "m-1", sessionID: "s-1", senderActorID: "human-1",
                             content: "hi", mentionActorIDs: [], modelID: nil)
        for _ in 0..<40 where await repo.insertedAt.isEmpty {
            try await Task.sleep(for: .milliseconds(25))
        }
        let times = await repo.insertedAt
        let sentAt = try XCTUnwrap(times.first, "never sent")
        let latency = sentAt - enqueued
        print("[outbox-wake] enqueue→send \(latency)")
        XCTAssertLessThan(latency, .milliseconds(300))
        await outbox.stop()
        withExtendedLifetime(container) {}
    }

    /// The idle loop no longer polls every second: with nothing backed off it
    /// naps for the ceiling, otherwise until the earliest retry is due.
    func testIdleDelayWaitsForTheEarliestRetry() {
        let now = Date()
        XCTAssertEqual(OutboxSender.idleDelay(until: nil, now: now), OutboxSender.idleCeiling)
        XCTAssertEqual(OutboxSender.idleDelay(until: now.addingTimeInterval(4), now: now), 4, accuracy: 0.001)
        XCTAssertEqual(OutboxSender.idleDelay(until: now.addingTimeInterval(600), now: now), OutboxSender.idleCeiling)
        XCTAssertEqual(OutboxSender.idleDelay(until: now.addingTimeInterval(-1), now: now), 0.05, accuracy: 0.001)
    }
}
