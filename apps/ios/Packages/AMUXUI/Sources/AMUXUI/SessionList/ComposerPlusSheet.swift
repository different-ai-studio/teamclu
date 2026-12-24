import SwiftUI
import Photos
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import AMUXCore
import AMUXSharedUI

/// The team-level shortcuts both composers' `+` sheet lists under the photo
/// row. `SessionsHome` owns the sheets they open (it has the stores), so it
/// injects the closures; a screen outside it gets nil and the rows hide.
public struct ComposerQuickActions {
    public var addApp: (@MainActor () -> Void)?
    public var inviteMember: (@MainActor () -> Void)?

    public init(addApp: (@MainActor () -> Void)? = nil, inviteMember: (@MainActor () -> Void)? = nil) {
        self.addApp = addApp
        self.inviteMember = inviteMember
    }

    var isEmpty: Bool { addApp == nil && inviteMember == nil }
}

private struct ComposerQuickActionsKey: EnvironmentKey {
    static var defaultValue: ComposerQuickActions { ComposerQuickActions() }
}

extension EnvironmentValues {
    public var composerQuickActions: ComposerQuickActions {
        get { self[ComposerQuickActionsKey.self] }
        set { self[ComposerQuickActionsKey.self] = newValue }
    }
}

/// The composer's `+` sheet: one sideways row of camera · photos · files
/// tiles, running straight on into the library's most recent photos, then
/// the team shortcuts (add an app, invite a member).
///
/// Picked items come back as local file URLs — library photos downscaled
/// and re-encoded like everywhere else — and the host decides what to do
/// with them: the chat composer uploads them into the session, the home bar
/// opens a new session with them attached. A quick action dismisses this
/// sheet first, then runs, so its own sheet doesn't collide with this one.
struct ComposerPlusSheet: View {
    let onPick: ([URL]) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.composerQuickActions) private var quickActions

    @State private var showCamera = false
    @State private var showFilePicker = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var recent = RecentPhotosLoader()
    @State private var loadingAssetID: String?

    static let tileSize: CGFloat = 84
    /// Fits the tile row and both shortcut rows above the home indicator.
    static let preferredHeight: CGFloat = 250

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            mediaRow
            if !quickActions.isEmpty {
                quickActionList
            }
            Spacer(minLength: 0)
        }
        .padding(.top, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.amux.mist.ignoresSafeArea())
        .task { await recent.load() }
        .fileImporter(isPresented: $showFilePicker,
                      allowedContentTypes: [.item],
                      allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            // Pictures picked as files are shrunk like library photos.
            Task {
                let copies = urls.compactMap(Self.copyIntoTemp)
                let prepared = await Task.detached(priority: .userInitiated) {
                    copies.map(ChatImagePreparation.shrinkIfImage)
                }.value
                finish(with: prepared)
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraImagePicker(
                onCapture: { url in
                    showCamera = false
                    finish(with: [url])
                },
                onCancel: { showCamera = false }
            )
            .ignoresSafeArea()
        }
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            Task {
                var urls: [URL] = []
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self),
                       let url = await Self.writeImageInBackground(data) {
                        urls.append(url)
                    }
                }
                photoItems = []
                finish(with: urls)
            }
        }
    }

    // MARK: - Media row

    private var mediaRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                tile(title: String(localized: "Camera"), systemImage: "camera") {
                    showCamera = true
                }
                .accessibilityIdentifier("plusSheet.camera")

                PhotosPicker(selection: $photoItems, maxSelectionCount: 9, matching: .images) {
                    PlusTileLabel(title: String(localized: "Album"), systemImage: "photo.on.rectangle")
                }
                .buttonStyle(.pressable)
                .accessibilityIdentifier("plusSheet.photos")

                tile(title: String(localized: "Files"), systemImage: "folder") {
                    showFilePicker = true
                }
                .accessibilityIdentifier("plusSheet.files")

                ForEach(recent.assets, id: \.localIdentifier) { asset in
                    RecentPhotoTile(asset: asset,
                                    manager: recent.imageManager,
                                    isLoading: loadingAssetID == asset.localIdentifier) {
                        pickRecent(asset)
                    }
                }
            }
            .padding(.horizontal, 16)
        }
        .scrollClipDisabled()
    }

    private func tile(title: String, systemImage: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            PlusTileLabel(title: title, systemImage: systemImage)
        }
        .buttonStyle(.pressable)
    }

    private func pickRecent(_ asset: PHAsset) {
        guard loadingAssetID == nil else { return }
        loadingAssetID = asset.localIdentifier
        Task {
            let data = await recent.fullImageData(for: asset)
            loadingAssetID = nil
            guard let data, let url = await Self.writeImageInBackground(data) else { return }
            finish(with: [url])
        }
    }

    // MARK: - Quick actions

    private var quickActionList: some View {
        VStack(spacing: 0) {
            if let addApp = quickActions.addApp {
                quickRow(title: String(localized: "Add App"),
                         systemImage: "square.grid.2x2",
                         id: "plusSheet.addApp",
                         action: addApp)
            }
            if quickActions.addApp != nil && quickActions.inviteMember != nil {
                Divider().background(Color.amux.hairline).padding(.leading, 52)
            }
            if let inviteMember = quickActions.inviteMember {
                quickRow(title: String(localized: "Invite Member"),
                         systemImage: "person.badge.plus",
                         id: "plusSheet.inviteMember",
                         action: inviteMember)
            }
        }
        .background(Color.amux.paper, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .padding(.horizontal, 16)
    }

    private func quickRow(title: String, systemImage: String, id: String,
                          action: @escaping @MainActor () -> Void) -> some View {
        Button {
            dismiss()
            // After the dismissal, so the action's sheet presents on a
            // settled hierarchy instead of racing this one off screen.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: action)
        } label: {
            HStack(spacing: 14) {
                Image(systemName: systemImage)
                    .font(.system(size: 17))
                    .foregroundStyle(Color.amux.onyx)
                    .frame(width: 24)
                Text(title)
                    .font(.body)
                    .foregroundStyle(Color.amux.onyx)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(Color.amux.slate)
            }
            .padding(.horizontal, 14)
            .frame(height: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.rowPress)
        .accessibilityIdentifier(id)
    }

    // MARK: - Helpers

    private func finish(with urls: [URL]) {
        guard !urls.isEmpty else { return }
        Haptics.tap()
        onPick(urls)
        dismiss()
    }

    /// Library photos are downscaled and re-encoded before upload (#710).
    /// Off the main actor: callers await `writeImageInBackground`.
    nonisolated static func writeImage(_ data: Data) -> URL? {
        ChatImagePreparation.writeTemporary(data, prefix: "photo")
    }

    static func writeImageInBackground(_ data: Data) async -> URL? {
        await Task.detached(priority: .userInitiated) { writeImage(data) }.value
    }

    /// Files from the importer are security-scoped and may vanish once the
    /// picker's grant ends; a copy outlives a sheet that uploads later.
    static func copyIntoTemp(_ url: URL) -> URL? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        let dest = dir.appendingPathComponent(url.lastPathComponent)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: url, to: dest)
            return dest
        } catch {
            return nil
        }
    }
}

/// The newest photos in the library, for the `+` sheet's row. Asks for
/// access the first time; denied or restricted leaves the row at the three
/// tiles.
@MainActor
@Observable
final class RecentPhotosLoader {
    private(set) var assets: [PHAsset] = []
    let imageManager = PHCachingImageManager()
    private var didLoad = false

    static let limit = 30

    func load() async {
        guard !didLoad else { return }
        didLoad = true
        var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if status == .notDetermined {
            status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        }
        guard status == .authorized || status == .limited else { return }
        assets = await Self.fetchRecent(limit: Self.limit)
    }

    /// The Photos fetch is synchronous and can block for seconds on a large
    /// or iCloud-backed library, so it runs off the main actor (Sentry
    /// TEAMCLU-IOS-1C: a 2 s hang opening the sheet).
    @concurrent
    private nonisolated static func fetchRecent(limit: Int) async -> [PHAsset] {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = limit
        let result = PHAsset.fetchAssets(with: .image, options: options)
        var found: [PHAsset] = []
        result.enumerateObjects { asset, _, _ in found.append(asset) }
        return found
    }

    func fullImageData(for asset: PHAsset) async -> Data? {
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = true
        options.deliveryMode = .highQualityFormat
        options.version = .current
        return await withCheckedContinuation { continuation in
            imageManager.requestImageDataAndOrientation(for: asset, options: options) { data, _, _, _ in
                continuation.resume(returning: data)
            }
        }
    }
}

private struct PlusTileLabel: View {
    let title: String
    let systemImage: String

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: systemImage)
                .font(.system(size: 22, weight: .regular))
                .foregroundStyle(Color.amux.onyx)
            Text(title)
                .font(.system(size: 13))
                .foregroundStyle(Color.amux.basalt)
        }
        .frame(width: ComposerPlusSheet.tileSize, height: ComposerPlusSheet.tileSize)
        .background(Color.amux.paper, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct RecentPhotoTile: View {
    let asset: PHAsset
    let manager: PHCachingImageManager
    let isLoading: Bool
    let onTap: () -> Void

    @State private var image: UIImage?
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        Button(action: onTap) {
            ZStack {
                Color.amux.pebble
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                }
                if isLoading {
                    Color.black.opacity(0.3)
                    ProgressView().tint(.white)
                }
            }
            .frame(width: ComposerPlusSheet.tileSize, height: ComposerPlusSheet.tileSize)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.pressable)
        .accessibilityLabel("Photo")
        .accessibilityIdentifier("plusSheet.recentPhoto")
        .task(id: asset.localIdentifier) {
            let side = ComposerPlusSheet.tileSize * displayScale
            let options = PHImageRequestOptions()
            options.isNetworkAccessAllowed = true
            options.deliveryMode = .opportunistic
            options.resizeMode = .fast
            manager.requestImage(for: asset,
                                 targetSize: CGSize(width: side, height: side),
                                 contentMode: .aspectFill,
                                 options: options) { result, _ in
                if let result { image = result }
            }
        }
    }
}
