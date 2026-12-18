import XCTest
@testable import AMUXCore

/// A live-rendered agent reply learns its row id from the daemon's
/// persisted `message.created`, whichever of the two arrives first.
final class PersistedReplyIDTests: XCTestCase {
    private func complete(_ text: String, turn: String?, sequence: UInt64 = 1, into state: inout TimelineState) {
        var acp = Amux_AcpEvent()
        var out = Amux_AcpOutput()
        out.text = text
        out.isComplete = true
        acp.event = .output(out)
        ChatTimelineReducer.apply(.acp(AcpInput(
            envelopeSequence: sequence, agentBucketKey: "agent-1", timestamp: .now,
            turnID: turn, acpEvent: acp
        )), to: &state)
    }

    private func persisted(_ id: String, _ text: String, turn: String? = "t-1") -> TimelineInput {
        .persistedReply(PersistedReplyInput(messageID: id, senderActorID: "agent-1", content: text, turnID: turn))
    }

    func testIdLandsOnTheCompletedOutput() {
        var state = TimelineState()
        complete("1234", turn: "t-1", into: &state)
        ChatTimelineReducer.apply(persisted("row-1", "1234"), to: &state)
        XCTAssertEqual(state.entries.map(\.supabaseMessageID), ["row-1"])
        XCTAssertEqual(state.entries.count, 1, "never draws a second bubble")
    }

    func testIdArrivingFirstWaitsForTheOutput() {
        var state = TimelineState()
        ChatTimelineReducer.apply(persisted("row-1", "1234"), to: &state)
        XCTAssertTrue(state.entries.isEmpty)
        complete("1234", turn: "t-1", into: &state)
        XCTAssertEqual(state.entries.map(\.supabaseMessageID), ["row-1"])
        XCTAssertTrue(state.pendingPersistedReplies.isEmpty)
    }

    func testEachSegmentOfASplitTurnGetsItsOwnRow() {
        var state = TimelineState()
        complete("Looking it up.", turn: "t-1", sequence: 1, into: &state)
        complete("Found it: 42.", turn: "t-2", sequence: 2, into: &state)
        ChatTimelineReducer.apply(persisted("row-b", "Found it: 42.", turn: "t-2"), to: &state)
        ChatTimelineReducer.apply(persisted("row-a", "Looking it up.", turn: "t-1"), to: &state)
        XCTAssertEqual(state.entries.map(\.supabaseMessageID), ["row-a", "row-b"])
    }

    func testAnOutputThatAlreadyHasAnIdIsLeftAlone() {
        var state = TimelineState()
        complete("1234", turn: "t-1", into: &state)
        ChatTimelineReducer.apply(persisted("row-1", "1234"), to: &state)
        ChatTimelineReducer.apply(persisted("row-2", "1234"), to: &state)
        XCTAssertEqual(state.entries.map(\.supabaseMessageID), ["row-1"])
    }
}

extension PersistedReplyIDTests {
    /// The order the live capture showed: the final text arrives as deltas,
    /// the row id next, and the idle status last flushes the output.
    func testIdBeforeTheIdleFlushLandsOnTheFlushedOutput() {
        var state = TimelineState()
        var delta = Amux_AcpEvent()
        var out = Amux_AcpOutput()
        out.text = "15"
        delta.event = .output(out)
        ChatTimelineReducer.apply(.acp(AcpInput(
            envelopeSequence: 1, agentBucketKey: "agent-1", timestamp: .now, turnID: "t-1", acpEvent: delta
        )), to: &state)
        ChatTimelineReducer.apply(persisted("row-1", "15"), to: &state)

        var idle = Amux_AcpEvent()
        var status = Amux_AcpStatusChange()
        status.newStatus = .idle
        idle.event = .statusChange(status)
        ChatTimelineReducer.apply(.acp(AcpInput(
            envelopeSequence: 2, agentBucketKey: "agent-1", timestamp: .now, turnID: "t-1", acpEvent: idle
        )), to: &state)

        XCTAssertEqual(state.entries.map(\.supabaseMessageID), ["row-1"])
        XCTAssertTrue(state.pendingPersistedReplies.isEmpty)
    }
}

/// A turn's files ride on the persisted reply's `metadata.attachments`; the
/// ACP stream that drew the bubble has none, so the live reply must bring
/// them, or they only appear after reopening the session.
extension PersistedReplyIDTests {
    private var doc: MessageAttachment {
        MessageAttachment(filename: "notes.md", mime: "text/markdown", size: 7495,
                          bucketPath: "team/session/att/notes.md")
    }

    private func persisted(_ id: String, _ text: String, files: [MessageAttachment]) -> TimelineInput {
        .persistedReply(PersistedReplyInput(messageID: id, senderActorID: "agent-1", content: text,
                                            turnID: "t-1", attachments: files))
    }

    func testFilesLandOnTheCompletedOutput() {
        var state = TimelineState()
        complete("done", turn: "t-1", into: &state)
        ChatTimelineReducer.apply(persisted("row-1", "done", files: [doc]), to: &state)
        XCTAssertEqual(state.entries.map(\.attachments), [[doc]])
    }

    func testFilesArrivingBeforeTheOutputWaitWithTheId() {
        var state = TimelineState()
        ChatTimelineReducer.apply(persisted("row-1", "done", files: [doc]), to: &state)
        complete("done", turn: "t-1", into: &state)
        XCTAssertEqual(state.entries.map(\.attachments), [[doc]])
    }

    func testFilesAlreadyOnTheEntryAreNotReplaced() {
        var state = TimelineState()
        complete("done", turn: "t-1", into: &state)
        let other = MessageAttachment(filename: "a.png", mime: "image/png", size: 1, bucketPath: "p/a.png")
        state.entries[0].attachments = [other]
        ChatTimelineReducer.apply(persisted("row-1", "done", files: [doc]), to: &state)
        XCTAssertEqual(state.entries.map(\.attachments), [[other]])
    }

    /// The shape the daemon publishes, `local_path: null` included.
    @MainActor func testLiveMetadataParsesIntoFiles() {
        let json = #"{"turn_status":"idle","attachments":[{"mime":"text/markdown","size":7495,"filename":"notes.md","local_path":null,"bucket_path":"team/session/att/notes.md"}]}"#
        XCTAssertEqual(SessionDetailViewModel.structuredAttachments(inMetadataJSON: json), [doc])
    }
}
