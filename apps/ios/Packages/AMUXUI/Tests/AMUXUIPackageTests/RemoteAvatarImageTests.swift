import Foundation
import ImageIO
import Testing
import UIKit
@testable import AMUXUI

struct RemoteAvatarImageTests {
    @Test func sizesSnapToAFewSteps() {
        #expect(AvatarImageSize.pixels(forPoints: 20, scale: 3) == 64)
        #expect(AvatarImageSize.pixels(forPoints: 40, scale: 3) == 128)
        #expect(AvatarImageSize.pixels(forPoints: 46, scale: 3) == 192)
        #expect(AvatarImageSize.pixels(forPoints: 72, scale: 3) == 256)
        #expect(AvatarImageSize.pixels(forPoints: 400, scale: 3) == 512)
    }

    @Test func eachSizeIsCachedSeparately() {
        let url = URL(string: "https://example.test/storage/v1/object/public/avatars/a/b.jpg")!
        #expect(IdeaThumbnailLoader.diskURL(for: url, maxPixel: 128)
            != IdeaThumbnailLoader.diskURL(for: url, maxPixel: 256))
    }

    @Test func diskCacheRoundTrips() throws {
        let url = URL(string: "https://example.test/avatar-\(UUID().uuidString).png")!
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64), format: format).image { ctx in
            UIColor.red.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
        let cg = try #require(image.cgImage)
        IdeaThumbnailLoader.storeOnDisk(cg, for: url, maxPixel: 64)
        let back = try #require(IdeaThumbnailLoader.diskImage(for: url, maxPixel: 64))
        #expect(back.size.width * back.scale == 64)
        #expect(IdeaThumbnailLoader.diskImage(for: url, maxPixel: 128) == nil)
        try? FileManager.default.removeItem(at: IdeaThumbnailLoader.diskURL(for: url, maxPixel: 64))
    }

    @Test func uploadIsShrunkTo1024JPEG() throws {
        let big = UIGraphicsImageRenderer(
            size: CGSize(width: 3000, height: 2000),
            format: { let f = UIGraphicsImageRendererFormat(); f.scale = 1; return f }()
        ).image { ctx in
            for i in 0..<60 {
                UIColor(hue: CGFloat(i) / 60, saturation: 0.8, brightness: 0.9, alpha: 1).setFill()
                ctx.fill(CGRect(x: i * 50, y: 0, width: 50, height: 2000))
            }
        }
        let png = try #require(big.pngData())
        let jpeg = try #require(AvatarImagePreparation.uploadJPEG(from: png))
        let source = try #require(CGImageSourceCreateWithData(jpeg as CFData, nil))
        #expect(CGImageSourceGetType(source) as String? == "public.jpeg")
        let props = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        #expect(props[kCGImagePropertyPixelWidth] as? Int == 1024)
    }
}
