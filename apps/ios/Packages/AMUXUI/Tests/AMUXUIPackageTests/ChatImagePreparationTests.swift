import Foundation
import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import AMUXUI

/// What a chat actually uploads for a picked picture: never the original.
@Suite("Chat image preparation")
struct ChatImagePreparationTests {
    private func pixelSize(_ data: Data) throws -> CGSize {
        let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
        let props = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        let width = try #require(props[kCGImagePropertyPixelWidth] as? Int)
        let height = try #require(props[kCGImagePropertyPixelHeight] as? Int)
        return CGSize(width: width, height: height)
    }

    /// A noisy picture, so PNG can't squeeze it the way it would a flat fill.
    private func photo(width: Int, height: Int) -> UIImage {
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { ctx in
            var generator = SystemRandomNumberGenerator()
            for y in stride(from: 0, to: height, by: 16) {
                for x in stride(from: 0, to: width, by: 16) {
                    UIColor(hue: .random(in: 0...1, using: &generator), saturation: 0.6, brightness: 0.8, alpha: 1).setFill()
                    ctx.fill(CGRect(x: x, y: y, width: 16, height: 16))
                }
            }
        }
    }

    @Test("a big photo comes back as a JPEG with its long edge at 1600")
    func shrinksLargePhoto() throws {
        let original = try #require(photo(width: 4032, height: 3024).pngData())
        let prepared = ChatImagePreparation.jpegData(from: original)
        let size = try pixelSize(prepared)
        #expect(max(size.width, size.height) == 1600)
        #expect(size.width > size.height)
        #expect(prepared.count < original.count)
        let source = try #require(CGImageSourceCreateWithData(prepared as CFData, nil))
        #expect(CGImageSourceGetType(source) as String? == UTType.jpeg.identifier)
    }

    @Test("a camera frame is shrunk too")
    func shrinksCameraImage() throws {
        let prepared = try #require(ChatImagePreparation.jpegData(from: photo(width: 3024, height: 4032)))
        let size = try pixelSize(prepared)
        #expect(size.height == 1600)
        #expect(size.width == 1200)
    }

    @Test("bytes that aren't a picture are sent as they are")
    func leavesNonImagesAlone() {
        let data = Data("not an image".utf8)
        #expect(ChatImagePreparation.jpegData(from: data) == data)
    }

    @Test("an animated GIF keeps its frames")
    func leavesAnimationAlone() throws {
        let output = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(output, UTType.gif.identifier as CFString, 2, nil))
        let frame = try #require(photo(width: 64, height: 64).cgImage)
        CGImageDestinationAddImage(destination, frame, nil)
        CGImageDestinationAddImage(destination, frame, nil)
        #expect(CGImageDestinationFinalize(destination))
        let gif = output as Data
        #expect(ChatImagePreparation.jpegData(from: gif) == gif)
    }

    @Test("a picture picked as a file is replaced by a .jpg; other files are not touched")
    func shrinksImageFiles() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let png = dir.appendingPathComponent("shot.png")
        try #require(photo(width: 4000, height: 2000).pngData()).write(to: png)
        let result = ChatImagePreparation.shrinkIfImage(png)
        #expect(result.lastPathComponent == "shot.jpg")
        #expect(try pixelSize(Data(contentsOf: result)).width == 1600)

        let text = dir.appendingPathComponent("notes.txt")
        try Data("hello".utf8).write(to: text)
        #expect(ChatImagePreparation.shrinkIfImage(text) == text)
    }
}
