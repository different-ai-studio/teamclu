import Foundation
@testable import AMUXCore

/// A `MessagesRepository` that accepts every insert and remembers it, with
/// when it happened. Sending a message is a Cloud insert (FC fans the row out
/// on session/live), so this is where tests observe what a send carried.
actor RecordingMessagesRepository: MessagesRepository {
    private(set) var inserted: [MessageInsertInput] = []
    private(set) var insertedAt: [ContinuousClock.Instant] = []

    func listForSession(sessionID: String) async throws -> [MessageRecord] { [] }
    func insert(_ input: MessageInsertInput) async throws {
        inserted.append(input)
        insertedAt.append(.now)
    }
    func patch(messageID: String, content: String) async throws {}
    func delete(messageID: String) async throws {}
    func submitFeedback(_ input: FeedbackInput) async throws {}
    func deleteFeedback(messageID: String, actorID: String) async throws {}
    func listFeedback(sessionID: String) async throws -> [FeedbackRecord] { [] }
    func turnTrace(teamID: String, sessionID: String, turnID: String) async throws -> TurnTraceLocation? { nil }
}
