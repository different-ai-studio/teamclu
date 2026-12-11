import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// Shrinks a picture on the phone before it is sent in a chat.
///
/// Every way into the composer — library, recent photos, paste, camera, an
/// image picked as a file — goes through here, so nothing uploads the
/// original. A 12MP camera frame is 3–5MB; over a weak mobile link that was
/// what kept timing out. IM apps send a "standard" copy for the same reason.
///
/// Long edge 1600px at q0.75: about 300–600KB for a photo, while still sharper
/// than the widest iPhone screen (≈1290px) when opened full screen. The same
/// edge as idea pictures (`IdeaImagePreparation`).
enum ChatImagePreparation {
    static let maxPixel = 1600
    static let quality: CGFloat = 0.75

    /// The JPEG to send for `data`, or `data` itself when it can't be read,
    /// is an animation (re-encoding would freeze it), or would not get smaller.
    ///
    /// Decodes straight to the target size through ImageIO, which never
    /// builds the full-resolution bitmap, and honours EXIF orientation.
    /// Callers run it off the main actor.
    nonisolated static func jpegData(from data: Data) -> Data {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return data }
        if CGImageSourceGetCount(source) > 1 { return data }
        guard let scaled = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ] as CFDictionary) else { return data }
        guard let jpeg = encodeJPEG(scaled), jpeg.count < data.count else { return data }
        return jpeg
    }

    /// For the camera, which hands over a decoded `UIImage` rather than bytes.
    nonisolated static func jpegData(from image: UIImage) -> Data? {
        let width = image.size.width * image.scale
        let height = image.size.height * image.scale
        let scale = min(1, CGFloat(maxPixel) / max(width, height, 1))
        let target = CGSize(width: (width * scale).rounded(), height: (height * scale).rounded())
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        // Drawing applies `imageOrientation`, so the result is upright.
        let resized = UIGraphicsImageRenderer(size: target, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        return resized.jpegData(compressionQuality: quality)
    }

    /// Writes the send copy of `data` to a new temp file named `<prefix>-<uuid>.jpg`
    /// (or with the original's bytes when it can't be shrunk).
    nonisolated static func writeTemporary(_ data: Data, prefix: String) -> URL? {
        let prepared = jpegData(from: data)
        let ext = prepared == data ? (fileExtension(of: data) ?? "jpg") : "jpg"
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString).\(ext)")
        return (try? prepared.write(to: url)) != nil ? url : nil
    }

    /// A file picked through the importer: an image is replaced by its send
    /// copy (same name, `.jpg`); anything else is returned unchanged.
    nonisolated static func shrinkIfImage(_ url: URL) -> URL {
        guard let type = UTType(filenameExtension: url.pathExtension),
              type.conforms(to: .image), !type.conforms(to: .gif),
              let data = try? Data(contentsOf: url)
        else { return url }
        let prepared = jpegData(from: data)
        guard prepared != data else { return url }
        let dest = url.deletingPathExtension().appendingPathExtension("jpg")
        do {
            try prepared.write(to: dest, options: .atomic)
            if dest != url { try? FileManager.default.removeItem(at: url) }
            return dest
        } catch {
            return url
        }
    }

    private nonisolated static func encodeJPEG(_ image: CGImage) -> Data? {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output, UTType.jpeg.identifier as CFString, 1, nil
        ) else { return nil }
        CGImageDestinationAddImage(destination, image, [
            kCGImageDestinationLossyCompressionQuality: quality,
        ] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }

    private nonisolated static func fileExtension(of data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let identifier = CGImageSourceGetType(source) as String?,
              let type = UTType(identifier)
        else { return nil }
        return type.preferredFilenameExtension
    }
}
