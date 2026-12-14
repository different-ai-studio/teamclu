import SwiftUI
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import AMUXCore
import AMUXSharedUI

// Pictures on ideas, end to end: what gets uploaded, what a feed row draws,
// and what a tap opens.
//
// Sizes come from the server where they can. Storage resizes through imgproxy,
// but that path wants a key `/object/public/...` does not, and this app holds
// no Supabase key on purpose — so `GET /v1/attachments/thumbnail` asks on its
// behalf. When that is unavailable, which is any deployment whose Cloud API
// predates the route, the tile falls back to the stored object and the decode
// below keeps it from costing much to draw.

/// Shrinks a picked photo before it is uploaded.
///
/// A phone photo straight out of the library is around 4MB and twelve
/// megapixels; both funnels used to write those bytes through untouched, which
/// is what made a feed row take seconds to paint. Nothing in this product
/// needs the full sensor — a post is read on a phone and, at most, opened
/// full screen on it.
enum IdeaImagePreparation {
    /// Long edge of what we upload, and the quality it is written at. Both
    /// chosen by measuring the photo that prompted this, a 4032x3024 frame of
    /// 4.1MB:
    ///
    ///     2048px q0.80   1314 KB
    ///     1600px q0.80    841 KB
    ///     1280px q0.80    584 KB
    ///
    /// The widest iPhone screen is about 1206px, so 1600 still has headroom
    /// over a full-screen view — "open the original" is worth doing and a
    /// pinch stays sharp — while costing a fifth of what was being sent.
    static let maxUploadPixel = 1600
    static let uploadQuality = 0.8

    /// Rewrites `url` in place, smaller. Returns false and leaves the file
    /// alone if the image cannot be read — an upload of the original beats
    /// losing the picture.
    @discardableResult
    static func downscaleInPlace(_ url: URL) -> Bool {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let scaled = thumbnail(from: source, maxPixel: maxUploadPixel)
        else { return false }

        let temporary = url.deletingLastPathComponent()
            .appendingPathComponent("scaled-\(UUID().uuidString).jpg")
        guard let destination = CGImageDestinationCreateWithURL(
            temporary as CFURL, UTType.jpeg.identifier as CFString, 1, nil
        ) else { return false }

        CGImageDestinationAddImage(destination, scaled, [
            kCGImageDestinationLossyCompressionQuality: uploadQuality,
        ] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            try? FileManager.default.removeItem(at: temporary)
            return false
        }
        do {
            _ = try FileManager.default.replaceItemAt(url, withItemAt: temporary)
            return true
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            return false
        }
    }

    /// Decode straight to the size asked for. `CGImageSourceCreateThumbnail…`
    /// never materialises the full bitmap, which is the point: a 2048px JPEG
    /// drawn into a 112pt tile would otherwise cost about 16MB of pixels per
    /// picture, several times over on a scrolling feed.
    static func thumbnail(from source: CGImageSource, maxPixel: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ] as CFDictionary)
    }
}

/// Fetches and downsamples, once per (url, size).
///
/// `AsyncImage` decodes at full size and keeps nothing, so scrolling back up a
/// feed re-downloads and re-decodes every picture.
actor IdeaThumbnailLoader {
    static let shared = IdeaThumbnailLoader()

    private let cache = NSCache<NSString, UIImage>()
    private var inFlight: [NSString: Task<UIImage?, Never>] = [:]

    private init() {
        // Roughly a few dozen tiles. They are small once downsampled, and the
        // cost of being wrong is one more decode.
        cache.countLimit = 60
    }

    func image(for url: URL, maxPixel: Int) async -> UIImage? {
        let key = "\(url.absoluteString)|\(maxPixel)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        if let running = inFlight[key] { return await running.value }

        let task = Task<UIImage?, Never> { [maxPixel] in
            // A picture this device just sent: the file it uploaded is still
            // here, so the bubble draws from it instead of downloading the
            // copy it put on the server a moment ago.
            if let local = Self.localCopies.file(for: url),
               let source = CGImageSourceCreateWithURL(local as CFURL, nil),
               let cgImage = IdeaImagePreparation.thumbnail(from: source, maxPixel: maxPixel) {
                Self.storeOnDisk(cgImage, for: url, maxPixel: maxPixel)
                return UIImage(cgImage: cgImage)
            }
            // A copy at this size from an earlier launch: no network at all.
            if let cached = Self.diskImage(for: url, maxPixel: maxPixel) { return cached }
            // Ask the API for a resized copy; fall back to the object itself.
            // URLSession's own cache covers the fallback bytes, so a second
            // size of the same picture does not fetch it again.
            // Two statements rather than `??`: its right side is a
            // non-async autoclosure and cannot be awaited in.
            var bytes = await Self.resizedBytes(for: url, width: maxPixel)
            if bytes == nil {
                bytes = await Self.objectBytesThroughAPI(for: url)
            }
            if bytes == nil {
                bytes = Self.usableImageBytes(try? await URLSession.shared.data(from: url))
            }
            guard let data = bytes,
                  let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let cgImage = IdeaImagePreparation.thumbnail(from: source, maxPixel: maxPixel)
            else { return nil }
            Self.storeOnDisk(cgImage, for: url, maxPixel: maxPixel)
            return UIImage(cgImage: cgImage)
        }
        inFlight[key] = task
        let image = await task.value
        inFlight[key] = nil
        if let image { cache.setObject(image, forKey: key) }
        return image
    }
}

extension IdeaThumbnailLoader {
    /// Local files standing in for uploaded objects, keyed by the storage URL
    /// the upload returned. Registered by the composer on send, before the
    /// bubble asks for the picture; nonisolated so that registration is
    /// synchronous and cannot lose a race with the bubble's first load.
    nonisolated static let localCopies = LocalImageCopies()

    /// One file per (url, size) under Caches, so a list's 40pt avatar and a
    /// profile's 72pt one are kept apart and neither is ever the original.
    /// The system may purge Caches; the next load just fetches again.
    nonisolated static let diskDirectory: URL = {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("image-thumbnails", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    nonisolated static func diskURL(for url: URL, maxPixel: Int) -> URL {
        let digest = SHA256.hash(data: Data("\(url.absoluteString)|\(maxPixel)".utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return diskDirectory.appendingPathComponent(name)
    }

    nonisolated static func diskImage(for url: URL, maxPixel: Int) -> UIImage? {
        guard let data = try? Data(contentsOf: diskURL(for: url, maxPixel: maxPixel)) else { return nil }
        return UIImage(data: data)
    }

    /// PNG when the picture has transparency (a logo), JPEG otherwise.
    nonisolated static func storeOnDisk(_ image: CGImage, for url: URL, maxPixel: Int) {
        let alpha = image.alphaInfo
        let opaque = alpha == .none || alpha == .noneSkipFirst || alpha == .noneSkipLast
        let type = opaque ? UTType.jpeg : UTType.png
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            output, type.identifier as CFString, 1, nil
        ) else { return }
        CGImageDestinationAddImage(destination, image, [
            kCGImageDestinationLossyCompressionQuality: 0.85,
        ] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return }
        try? (output as Data).write(to: diskURL(for: url, maxPixel: maxPixel), options: .atomic)
    }

    /// `…/storage/v1/object/public/<bucket>/<path>` split into its two halves.
    /// Anything shaped differently is left alone — a picture from somewhere
    /// else is still a picture, it just does not get resized.
    static func storageLocation(of url: URL) -> (bucket: String, path: String)? {
        let marker = "/storage/v1/object/public/"
        // `URL.path` has already taken the percent-encoding off, which is what
        // the API wants — it takes the object path as a query parameter and
        // encodes it again. Decoding a second time would corrupt a name that
        // genuinely contains a `%`.
        guard let range = url.path.range(of: marker) else { return nil }
        let rest = String(url.path[range.upperBound...])
        guard let slash = rest.firstIndex(of: "/") else { return nil }
        let bucket = String(rest[..<slash])
        let path = String(rest[rest.index(after: slash)...])
        return bucket.isEmpty || path.isEmpty ? nil : (bucket, path)
    }

    /// Nil whenever the resize cannot be had — not configured, not signed in,
    /// an older Cloud API without the route, a picture from outside storage.
    /// The caller then fetches the object.
    private static func resizedBytes(for url: URL, width: Int) async -> Data? {
        guard let (bucket, path) = storageLocation(of: url),
              let client = client()
        else { return nil }
        var components = URLComponents()
        components.queryItems = [
            URLQueryItem(name: "path", value: path),
            URLQueryItem(name: "bucket", value: bucket),
            URLQueryItem(name: "width", value: String(width)),
        ]
        guard let query = components.percentEncodedQuery else { return nil }
        return try? await client.getRawBytes("/v1/attachments/thumbnail?\(query)").data
    }

    /// The stored object through `GET /v1/attachments/:path?bucket=`, for when
    /// the resize is unavailable. Not the public URL first: on Hangzhou prod
    /// that host has no `/storage` route at all (503), while this answers.
    private static func objectBytesThroughAPI(for url: URL) async -> Data? {
        guard let (bucket, path) = storageLocation(of: url),
              let client = client()
        else { return nil }
        let encodedPath = path.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? path
        let encodedBucket = bucket.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? bucket
        return try? await client.getRawBytes("/v1/attachments/\(encodedPath)?bucket=\(encodedBucket)").data
    }

    /// An error page is not a picture: only a 2xx body is worth decoding.
    private static func usableImageBytes(_ result: (Data, URLResponse)?) -> Data? {
        guard let (data, response) = result else { return nil }
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { return nil }
        return data
    }

    /// Built the way `AttachmentUploadManager.fromMainBundle` builds one.
    private static func client() -> CloudAPIClient? {
        guard let configuration = CloudAPIConfigurationStore.configuration() else { return nil }
        return CloudAPIClient(configuration: configuration, accessToken: CloudAccessToken.provider())
    }
}

/// Storage URL → the local file that was uploaded to it. Process-lifetime
/// only: once the bubble has drawn, the decoded copy is in the disk cache
/// under the storage URL, so a later launch needs neither the file nor the
/// network. A file the system has since cleared out is skipped.
///
/// Also keyed by bucket path: a bubble drawn from the persisted refs
/// (`AttachmentImageView`) knows the file by that, not by its URL.
final class LocalImageCopies: @unchecked Sendable {
    private let lock = NSLock()
    private var files: [String: URL] = [:]
    private var filesByBucketPath: [String: URL] = [:]

    func register(_ file: URL, for remote: URL) {
        let bucketPath = MessageFiles.bucketPath(fromURL: remote)
        lock.withLock {
            files[remote.absoluteString] = file
            if let bucketPath { filesByBucketPath[bucketPath] = file }
        }
    }

    func file(for remote: URL) -> URL? {
        existing(lock.withLock { files[remote.absoluteString] })
    }

    func file(forBucketPath bucketPath: String) -> URL? {
        existing(lock.withLock { filesByBucketPath[bucketPath] })
    }

    private func existing(_ file: URL?) -> URL? {
        guard let file else { return nil }
        return FileManager.default.fileExists(atPath: file.path) ? file : nil
    }
}

/// One picture in a feed row or on a post, at tile size rather than full size.
struct IdeaThumbnail: View {
    let url: URL
    /// Longest edge of the tile in points; the decode asks for that in pixels.
    let maxPointSize: CGFloat

    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
            } else if failed {
                ZStack {
                    Color.amux.pebble
                    Image(systemName: "photo.badge.exclamationmark")
                        .foregroundStyle(Color.amux.slate)
                }
            } else {
                ZStack {
                    Color.amux.pebble
                    ProgressView().controlSize(.small)
                }
            }
        }
        .task(id: url) {
            let pixels = Int(maxPointSize * max(displayScale, 1))
            let loaded = await IdeaThumbnailLoader.shared.image(for: url, maxPixel: pixels)
            image = loaded
            failed = loaded == nil
        }
    }
}

/// Full screen, full size, swipe between the post's pictures, pinch to zoom.
struct IdeaImageViewer: View {
    let urls: [URL]
    @State var index: Int

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            TabView(selection: $index) {
                ForEach(Array(urls.enumerated()), id: \.offset) { offset, url in
                    ZoomableImage(url: url).tag(offset)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: urls.count > 1 ? .automatic : .never))
            .ignoresSafeArea()

            VStack {
                HStack {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(12)
                            .background(.black.opacity(0.35), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close")
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                Spacer()
            }
        }
        .statusBarHidden()
    }
}

private struct ZoomableImage: View {
    let url: URL

    @State private var zoom: CGFloat = 1
    @State private var committedZoom: CGFloat = 1

    var body: some View {
        // Full size here, unlike the tiles: this is what "see the original"
        // means, and it is one picture rather than a scrolling column of them.
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let image):
                image
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(zoom)
                    .gesture(
                        MagnifyGesture()
                            .onChanged { value in
                                zoom = min(max(committedZoom * value.magnification, 1), 6)
                            }
                            .onEnded { _ in committedZoom = zoom }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            zoom = zoom > 1 ? 1 : 2.5
                            committedZoom = zoom
                        }
                    }
            case .failure:
                Image(systemName: "photo.badge.exclamationmark")
                    .font(.largeTitle)
                    .foregroundStyle(.white.opacity(0.6))
            case .empty:
                ProgressView().tint(.white)
            @unknown default:
                Color.clear
            }
        }
    }
}
