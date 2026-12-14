import XCTest
@testable import AMUXCore

final class MessageFilesTests: XCTestCase {
    private let base = "https://api.example.com/storage/v1/object/public/attachments/"

    func testDesktopTokenBecomesAttachmentAndLeavesTheText() {
        let content = "look at this\n[Image: shot.png] (url: \(base)t/s/a1/shot.png)"
        let files = MessageFiles.resolve(content: content, attachments: [], attachmentURLs: [])
        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(files.first?.filename, "shot.png")
        XCTAssertEqual(files.first?.mime, "image/png")
        XCTAssertEqual(files.first?.bucketPath, "t/s/a1/shot.png")
        XCTAssertEqual(MessageFiles.displayText(content), "look at this")
    }

    func testAttachmentURLsOnlyAreResolved() {
        let files = MessageFiles.resolve(
            content: "first message",
            attachments: [],
            attachmentURLs: ["\(base)t/s/a1/photo-1.jpg"]
        )
        XCTAssertEqual(files.map(\.bucketPath), ["t/s/a1/photo-1.jpg"])
        XCTAssertEqual(files.first?.mime, "image/jpeg")
    }

    func testSameFileFromEverySourceIsKeptOnce() {
        let ref = MessageAttachment(filename: "b.jpg", mime: "image/jpeg", size: 42, bucketPath: "t/s/a2/b.jpg")
        let url = "\(base)t/s/a2/b.jpg"
        let files = MessageFiles.resolve(
            content: "[Image: b.jpg] (url: \(url))",
            attachments: [ref],
            attachmentURLs: [url]
        )
        XCTAssertEqual(files, [ref], "the structured ref wins and the others are dropped")
    }

    func testBareBucketURLLineIsAFile() {
        let content = "B3\n\(base)t/s/a3/b3.jpg"
        XCTAssertEqual(
            MessageFiles.resolve(content: content, attachments: [], attachmentURLs: []).map(\.bucketPath),
            ["t/s/a3/b3.jpg"]
        )
        XCTAssertEqual(MessageFiles.displayText(content), "B3")
    }

    func testOrdinaryLinksStayText() {
        let content = "see https://example.com/page and\nhttps://example.com/pic.png\n[Image: x] (url: https://example.com/x.png)"
        XCTAssertTrue(MessageFiles.resolve(content: content, attachments: [], attachmentURLs: []).isEmpty)
        XCTAssertEqual(MessageFiles.displayText(content), content)
    }

    func testImageOnlyMessageHasNoText() {
        let content = "[Image: a.png] (url: \(base)t/s/a/a.png)\n[Attachment: r.pdf] (url: \(base)t/s/b/r.pdf)"
        let files = MessageFiles.resolve(content: content, attachments: [], attachmentURLs: [])
        XCTAssertEqual(files.map(\.filename), ["a.png", "r.pdf"])
        XCTAssertEqual(MessageFiles.displayText(content), "")
    }

    func testBucketPathFromAPIURL() {
        let url = URL(string: "https://api.example.com/v1/attachments/t%2Fs%2Fa%2Fa%20b.png")!
        XCTAssertEqual(MessageFiles.bucketPath(fromURL: url), "t/s/a/a b.png")
        XCTAssertNil(MessageFiles.bucketPath(fromURL: URL(string: "https://x/y/z.png")!))
    }
}
