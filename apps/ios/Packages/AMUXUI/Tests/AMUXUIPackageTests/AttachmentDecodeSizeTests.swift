import CoreGraphics
import Testing
@testable import AMUXUI

/// The pixel size an attachment image is decoded at. The fullscreen viewer
/// passes an infinite height; converting that straight to `Int` trapped on
/// every fullscreen open (TEAMCLU-IOS-19).
@Suite("Attachment decode size")
struct AttachmentDecodeSizeTests {
    @Test("an infinite height decodes at the fullscreen edge instead of trapping")
    func infiniteHeight() {
        #expect(AttachmentImageView.decodeMaxPixel(maxHeight: .infinity, displayScale: 3) == 4200)
    }

    @Test("a NaN height or scale still yields a finite size")
    func nanInputs() {
        #expect(AttachmentImageView.decodeMaxPixel(maxHeight: .nan, displayScale: 2) == 2800)
        #expect(AttachmentImageView.decodeMaxPixel(maxHeight: 220, displayScale: .nan) == 260)
    }

    @Test("a bubble decodes at its height cap, floored at 260pt")
    func bubble() {
        #expect(AttachmentImageView.decodeMaxPixel(maxHeight: 220, displayScale: 3) == 780)
        #expect(AttachmentImageView.decodeMaxPixel(maxHeight: 400, displayScale: 2) == 800)
    }

    @Test("a huge finite height is capped")
    func hugeHeight() {
        #expect(AttachmentImageView.decodeMaxPixel(maxHeight: 1e9, displayScale: 3)
            == AttachmentImageView.maxDecodePixel)
    }
}
