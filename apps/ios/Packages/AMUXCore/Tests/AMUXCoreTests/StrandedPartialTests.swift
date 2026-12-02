import Foundation
import Testing
@testable import AMUXCore

/// A `stop()`-saved partial (`output`, isComplete=false) whose turn finished
/// while the view was away must go once the finished reply is known —
/// otherwise `buildFeedItems` keeps it as an open turn and the chat shows a
/// "working" card under a reply the desktop already shows as done.
@Suite("Stranded stop()-saved partial")
struct StrandedPartialTests {
    private let agent = "agent-1"

    /// The final reply already merged earlier, plus the partial `stop()` saved
    /// when the user left mid-stream. Its local timestamp is later than the
    /// reply's server createdAt (MQTT dropped the complete event, so the
    /// buffer was still open at stop time), so it sorts after the reply.
    private func state(partial: String, partialTurn: String?, finalTurn: String?) -> TimelineState {
        TimelineState(entries: [
            TimelineEntry(id: "final", eventType: "output", text: "资料库里的文件都来自团队云同步。",
                          isComplete: true, senderActorID: agent,
                          timestamp: Date(timeIntervalSince1970: 100),
                          supabaseMessageID: "m-final", turnID: finalTurn),
            TimelineEntry(id: "partial", eventType: "output", text: partial,
                          isComplete: false, senderActorID: agent,
                          timestamp: Date(timeIntervalSince1970: 200), turnID: partialTurn),
        ])
    }

    private func reseed(turnID: String?, closesTurn: Bool) -> TimelineInput {
        .historyMessage(HistoryInput(
            supabaseMessageID: "m-final", kind: .output, senderActorID: agent,
            content: "资料库里的文件都来自团队云同步。",
            createdAt: Date(timeIntervalSince1970: 100),
            turnID: turnID, closesTurn: closesTurn
        ))
    }

    @Test("a partial that prefixes the finished reply is dropped on re-seed")
    func dropsPrefixPartial() {
        var s = state(partial: "资料", partialTurn: "t1", finalTurn: "t1")
        ChatTimelineReducer.apply(reseed(turnID: "t1", closesTurn: false), to: &s)
        #expect(!s.entries.contains { $0.id == "partial" })
        #expect(buildFeedItems(s.entries.map { TimelineSwiftDataSync.makeAgentEvent(from: $0, agentId: "scope") }).allSatisfy {
            if case .activeStream = $0 { return false } else { return true }
        })
    }

    @Test("the turn's final reply drops its partial even when it isn't a prefix")
    func dropsSameTurnPartialOnClose() {
        var s = state(partial: "Let me check.", partialTurn: "t1", finalTurn: "t1")
        ChatTimelineReducer.apply(reseed(turnID: "t1", closesTurn: true), to: &s)
        #expect(!s.entries.contains { $0.id == "partial" })
    }

    @Test("a partial of another turn survives")
    func keepsOtherTurnPartial() {
        var s = state(partial: "Working on the next one", partialTurn: "t2", finalTurn: "t1")
        ChatTimelineReducer.apply(reseed(turnID: "t1", closesTurn: true), to: &s)
        #expect(s.entries.contains { $0.id == "partial" })
    }

    @Test("a non-prefix partial without a closing pointer survives")
    func keepsUnrelatedPartialWithoutPointer() {
        var s = state(partial: "Let me check.", partialTurn: "t1", finalTurn: "t1")
        ChatTimelineReducer.apply(reseed(turnID: "t1", closesTurn: false), to: &s)
        #expect(s.entries.contains { $0.id == "partial" })
    }

    @Test("a turn-less partial upgraded into the reply becomes a finished bubble")
    func upgradedPartialIsComplete() {
        // No final row yet: the history row upgrades the partial in place.
        var s = TimelineState(entries: [
            TimelineEntry(id: "partial", eventType: "output", text: "资料",
                          isComplete: false, senderActorID: agent,
                          timestamp: Date(timeIntervalSince1970: 200)),
        ])
        ChatTimelineReducer.apply(reseed(turnID: nil, closesTurn: false), to: &s)
        #expect(s.entries.count == 1)
        #expect(s.entries[0].isComplete)
        #expect(s.entries[0].supabaseMessageID == "m-final")
    }
}
