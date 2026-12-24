import XCTest

/// Scroll behaviour of the session transcript on the 220-row perf fixture
/// (tall, uneven Markdown rows — the shape that exposes the lazy stack's
/// estimated heights). Local only: no network, no daemon.
///
/// Covers the two reported bugs:
/// - leaving mid-history and coming back must land where the reader was,
///   not at the top (or anywhere else);
/// - "jump to latest" from far up must end on the newest message, with no
///   blank viewport past the end of the content.
final class AMUXSessionScrollUITests: XCTestCase {
    private let largeSessionTitle = "Perf · large (220)"
    private let newestHeading = "Turn 109: findings"
    private let pagedSessionTitle = "Perf · paged (220)"
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments += ["-AMUXPerfFixtures", "YES"]
        app.launch()
        XCTAssertTrue(app.signInIfNeeded(), "Not signed in and no E2E account configured")
    }

    // MARK: - Helpers

    private var composer: XCUIElement { app.descendants(matching: .any)["composer.textField"] }
    private var jumpButton: XCUIElement { app.buttons["session.jumpToBottom"] }

    private func openLargeSession() { openSession(largeSessionTitle) }

    private func openSession(_ title: String) {
        let row = app.staticTexts[title]
        XCTAssertTrue(row.waitForExistence(timeout: 30), "Perf fixture session missing")
        for _ in 0..<3 {
            row.tap()
            if composer.waitForExistence(timeout: 5) { break }
        }
        XCTAssertTrue(composer.exists, "Session detail never opened")
        // Let the open-time placement and fade-in finish.
        Thread.sleep(forTimeInterval: 1.0)
    }

    private func goBack() {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end)
        XCTAssertTrue(app.staticTexts[largeSessionTitle].waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 0.5)
    }

    /// Slow drags: no momentum, so each moves the content by a known amount
    /// and the list is idle afterwards.
    private func dragContentDown(times: Int) {
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.28))
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.78))
        for _ in 0..<times {
            top.press(forDuration: 0.05, thenDragTo: bottom, withVelocity: .slow, thenHoldForDuration: 0.1)
        }
        Thread.sleep(forTimeInterval: 0.8)
    }

    private func flickContentDown(times: Int) {
        for _ in 0..<times { app.swipeDown(velocity: .fast) }
        // Wait for deceleration to end: a tap during it only stops the scroll.
        Thread.sleep(forTimeInterval: 2.5)
    }

    /// Turn headings currently inside the transcript's viewport, top first.
    private func visibleTurnHeadings() -> [String] {
        let window = app.windows.firstMatch.frame
        let composerTop = composer.frame.minY
        // A reply bubble may be one merged element, so match inside labels.
        let headings = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label MATCHES %@", "(?s).*Turn [0-9]+: findings.*"))
            .allElementsBoundByIndex
        let pattern = /Turn [0-9]+: findings/
        var seen: [String] = []
        for element in headings
            .filter({ $0.frame.maxY > window.minY + 90 && $0.frame.minY < composerTop })
            .sorted(by: { $0.frame.minY < $1.frame.minY }) {
            if let match = element.label.firstMatch(of: pattern) {
                let heading = String(match.output)
                if !seen.contains(heading) { seen.append(heading) }
            }
        }
        return seen
    }

    /// The bubble holding `heading`'s text, if on screen.
    private func bubble(_ heading: String) -> XCUIElement? {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", heading))
            .allElementsBoundByIndex
            .filter { !$0.frame.isEmpty }
            .min { $0.frame.height < $1.frame.height }
    }

    // MARK: - Tests

    /// Scrolling up to the top of what is loaded pages the older history in
    /// above the reader. The rows they were reading must not move.
    func testOlderHistoryPagesInWithoutMovingTheReader() {
        // Cached: turns 104–109. Older turns come in pages of 20, each held
        // 3s by the fixture. Drag a little, note where a row sits, keep
        // still past a page's delay: whatever landed meanwhile must not have
        // moved it. Repeat until well into the paged turns.
        openSession(pagedSessionTitle)
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75))
        let turnNumber = /Turn ([0-9]+): findings/
        func oldestVisibleTurn() -> Int? {
            visibleTurnHeadings().compactMap { $0.firstMatch(of: turnNumber).flatMap { Int($0.output.1) } }.min()
        }
        var stillWindows = 0
        for _ in 0..<40 {
            if let oldest = oldestVisibleTurn(), oldest <= 100 { break }
            top.press(forDuration: 0.05, thenDragTo: bottom, withVelocity: .slow, thenHoldForDuration: 0.05)
            guard let heading = visibleTurnHeadings().last, let before = bubble(heading)?.frame else { continue }
            Thread.sleep(forTimeInterval: 4.0)
            guard let after = bubble(heading)?.frame else {
                return XCTFail("\(heading) left the screen while the list was still")
            }
            XCTAssertEqual(after.minY, before.minY, accuracy: 4,
                           "\(heading) moved from \(before.minY) to \(after.minY) while the list was still")
            stillWindows += 1
        }
        let oldest = oldestVisibleTurn() ?? 999
        XCTAssertLessThanOrEqual(oldest, 100, "Older pages never came in (oldest on screen: Turn \(oldest))")
        XCTAssertGreaterThan(stillWindows, 3)
    }

    func testReopenReturnsToWhereTheReaderLeft() {
        openLargeSession()
        dragContentDown(times: 6)
        let before = visibleTurnHeadings()
        XCTAssertFalse(before.isEmpty, "No turn heading on screen mid-history")
        XCTAssertFalse(before.contains(newestHeading), "Did not leave the bottom")

        goBack()
        openLargeSession()

        let after = visibleTurnHeadings()
        XCTAssertFalse(after.contains(newestHeading), "Reopened at the bottom, not where the reader was")
        XCTAssertFalse(after.contains("Turn 0: findings"), "Reopened at the top")
        // Same row on top, not merely somewhere nearby: the old code landed
        // on "the first row after the newest one seen", a screen further down.
        XCTAssertEqual(after.first, before.first,
                       "Reopened elsewhere: before \(before), after \(after)")
        XCTAssertTrue(jumpButton.exists, "Mid-history should offer jump to latest")
    }

    func testReopenAfterLeavingAtBottomOpensAtBottom() {
        openLargeSession()
        dragContentDown(times: 3)
        jumpButton.tap()
        Thread.sleep(forTimeInterval: 1.0)
        goBack()
        openLargeSession()
        XCTAssertTrue(visibleTurnHeadings().contains(newestHeading))
        XCTAssertFalse(jumpButton.exists)
    }

    func testJumpToLatestFromFarUpLandsOnNewestWithoutBlank() {
        openLargeSession()
        flickContentDown(times: 12)
        XCTAssertTrue(jumpButton.waitForExistence(timeout: 3))
        XCTAssertFalse(visibleTurnHeadings().contains(newestHeading))

        jumpButton.tap()
        Thread.sleep(forTimeInterval: 1.5)

        XCTAssertTrue(visibleTurnHeadings().contains(newestHeading),
                      "Jump did not reach the newest message: \(visibleTurnHeadings())")
        XCTAssertFalse(jumpButton.exists, "Still away from the bottom after the jump")
        // No blank band: the newest reply's text must sit near the composer,
        // not float with empty paper below it.
        let tail = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "Want me to open a PR"))
            .allElementsBoundByIndex
            .map { $0.frame }
            .filter { $0.maxY <= composer.frame.minY + 1 }
            .max { $0.maxY < $1.maxY }
        let gap = composer.frame.minY - (tail?.maxY ?? 0)
        XCTAssertLessThan(gap, 120, "Blank band of \(gap)pt under the newest message")
    }

    func testJumpToLatestRepeatedly() {
        openLargeSession()
        for _ in 0..<3 {
            flickContentDown(times: 6)
            XCTAssertTrue(jumpButton.waitForExistence(timeout: 3))
            jumpButton.tap()
            Thread.sleep(forTimeInterval: 1.5)
            XCTAssertTrue(visibleTurnHeadings().contains(newestHeading))
            XCTAssertFalse(jumpButton.exists)
        }
    }
}
