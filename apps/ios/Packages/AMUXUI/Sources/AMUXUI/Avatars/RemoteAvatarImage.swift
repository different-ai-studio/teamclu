import SwiftUI
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// An avatar at the size it is drawn, never the uploaded original.
///
/// Every avatar used to be an `AsyncImage` of the stored object: a profile
/// photo straight off the camera, 3–5MB, downloaded and decoded at full size
/// for a 40pt circle, again on every scroll (AsyncImage keeps nothing).
///
/// This goes through `IdeaThumbnailLoader`, which asks the Cloud API for a
/// resized copy (`/v1/attachments/thumbnail`, imgproxy behind it), falls back
/// to the object where that is unavailable, downsamples either way, and keeps
/// each size in memory and on disk. Sizes snap to a few steps so a team's
/// avatars share a handful of cached copies rather than one per point size.
/// The full picture is only fetched when someone opens it (the profile's
/// hero avatar opens `IdeaImageViewer`).
struct RemoteAvatarImage<Placeholder: View>: View {
    let url: URL
    /// Edge of the avatar as drawn, in points.
    let pointSize: CGFloat
    @ViewBuilder let placeholder: () -> Placeholder

    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                placeholder()
            }
        }
        .task(id: "\(url.absoluteString)|\(pointSize)") {
            let pixels = AvatarImageSize.pixels(forPoints: pointSize, scale: displayScale)
            if let hit = await IdeaThumbnailLoader.shared.image(for: url, maxPixel: pixels) {
                image = hit
            }
        }
    }
}

enum AvatarImageSize {
    /// The cached sizes, in pixels — the same steps as Expo's `AvatarImage`.
    /// 40pt @3x is 120 → 128; the 46pt session avatar 138 → 192; a 72pt hero
    /// 216 → 256; anything bigger gets 512.
    static let steps = [64, 128, 192, 256, 512]

    static func pixels(forPoints points: CGFloat, scale: CGFloat) -> Int {
        let wanted = Int((points * max(scale, 1)).rounded(.up))
        return steps.first { $0 >= wanted } ?? steps[steps.count - 1]
    }
}

/// Shrinks a new avatar before it is uploaded. Nothing shows an avatar
/// larger than a phone screen's width, so 1024px is plenty for "view full
/// picture" while keeping the stored original to ~100–200KB.
enum AvatarImagePreparation {
    static let maxPixel = 1024
    static let quality: CGFloat = 0.82

    /// Always JPEG (the upload is labelled `image/jpeg`); nil if unreadable.
    nonisolated static func uploadJPEG(from data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let scaled = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceShouldCacheImmediately: true,
                  kCGImageSourceThumbnailMaxPixelSize: maxPixel,
              ] as CFDictionary)
        else { return nil }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output, UTType.jpeg.identifier as CFString, 1, nil
        ) else { return nil }
        CGImageDestinationAddImage(destination, scaled, [
            kCGImageDestinationLossyCompressionQuality: quality,
        ] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }
}
