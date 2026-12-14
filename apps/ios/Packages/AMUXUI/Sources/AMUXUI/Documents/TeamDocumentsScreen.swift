import SwiftUI
import QuickLook
import AMUXCore
import AMUXSharedUI

/// `"documents"` on the root stack: a read-only browser over the team's
/// synced document library (资料库) and knowledge vault (知识库), the two
/// chips the desktop's documents page switches between.
///
/// The server sends a flat, path-sorted list with the caller's folder ACL
/// already applied; the tree is built here and folders expand in place.
/// Opening a file downloads it to a temp file: markdown and plain text render
/// in-app, everything else goes to QuickLook (which also offers share).
struct TeamDocumentsScreen: View {
    let teamID: String?
    let repository: (any TeamDocumentRepository)?

    @AppStorage("teamDocuments.root") private var rootRaw = TeamDocumentRoot.documents.rawValue
    @State private var listings: [TeamDocumentRoot: TeamDocumentListing] = [:]
    @State private var trees: [TeamDocumentRoot: TeamDocumentFolder] = [:]
    @State private var expanded: Set<String> = []
    @State private var loadingRoot: TeamDocumentRoot?
    @State private var errorMessage: String?
    @State private var openingPath: String?
    @State private var quickLookURL: URL?
    @State private var textPreview: TeamDocumentTextPreview?
    @State private var alertMessage: String?
    /// Set in the middle column of the wide layout: files open in the detail
    /// column instead of a sheet.
    @Environment(\.columnRouteOpener) private var columnRouteOpener

    private var root: TeamDocumentRoot {
        TeamDocumentRoot(rawValue: rootRaw) ?? .documents
    }

    var body: some View {
        List {
            content
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Color.amux.mist)
        .safeAreaInset(edge: .top, spacing: 0) { rootPicker }
        .navigationTitle("文档")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Color.amux.mist, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .refreshable { await load(root, force: true) }
        .task(id: root) { await load(root, force: false) }
        .quickLookPreview($quickLookURL)
        .sheet(item: $textPreview) { preview in
            TeamDocumentTextView(preview: preview)
        }
        .alert("无法打开", isPresented: Binding(
            get: { alertMessage != nil },
            set: { if !$0 { alertMessage = nil } }
        )) {
            Button("好", role: .cancel) { alertMessage = nil }
        } message: {
            Text(alertMessage ?? "")
        }
    }

    // MARK: - Layout

    private var rootPicker: some View {
        Picker("范围", selection: $rootRaw) {
            Text("资料库").tag(TeamDocumentRoot.documents.rawValue)
            Text("知识库").tag(TeamDocumentRoot.knowledge.rawValue)
        }
        .pickerStyle(.segmented)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.amux.mist)
        .accessibilityIdentifier("documents.rootPicker")
    }

    @ViewBuilder
    private var content: some View {
        if let tree = trees[root] {
            if tree.isEmpty {
                ContentUnavailableView(
                    root == .documents ? "资料库是空的" : "知识库是空的",
                    systemImage: root == .documents ? "folder" : "books.vertical",
                    description: Text("在桌面端放进团队同步目录的文件会出现在这里。")
                )
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else {
                ForEach(visibleRows(in: tree)) { row in
                    rowView(row)
                        .listRowBackground(Color.amux.mist)
                        .listRowSeparatorTint(Color.amux.hairline)
                        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                }
                if listings[root]?.truncated == true {
                    Text("文件太多，只显示了前 5000 个。完整内容请在桌面端查看。")
                        .font(.footnote)
                        .foregroundStyle(Color.amux.slate)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
            }
        } else if let errorMessage {
            ContentUnavailableView(
                "加载失败",
                systemImage: "exclamationmark.triangle",
                description: Text(errorMessage)
            )
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
        } else {
            ProgressView()
                .frame(maxWidth: .infinity)
                .padding(.top, 40)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
    }

    @ViewBuilder
    private func rowView(_ row: DocumentRow) -> some View {
        switch row.kind {
        case .folder(let folder):
            Button {
                withAnimation(.easeOut(duration: 0.18)) {
                    if expanded.contains(folder.path) {
                        expanded.remove(folder.path)
                    } else {
                        expanded.insert(folder.path)
                    }
                }
            } label: {
                TeamDocumentFolderRow(folder: folder,
                                      depth: row.depth,
                                      isExpanded: expanded.contains(folder.path))
            }
            .buttonStyle(.plain)
        case .file(let file):
            if let columnRouteOpener {
                let detail = ColumnDetail.document(file)
                Button { columnRouteOpener.show(detail) } label: {
                    TeamDocumentFileRow(file: file, depth: row.depth, isOpening: false)
                }
                .buttonStyle(.plain)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.amux.onyx.opacity(columnRouteOpener.selected == detail.key ? 0.06 : 0))
                        .padding(.horizontal, -8)
                )
            } else {
                Button {
                    Task { await open(file) }
                } label: {
                    TeamDocumentFileRow(file: file,
                                        depth: row.depth,
                                        isOpening: openingPath == file.path)
                }
                .buttonStyle(.plain)
                .disabled(openingPath != nil)
            }
        }
    }

    // MARK: - Tree rows

    private struct DocumentRow: Identifiable {
        enum Kind {
            case folder(TeamDocumentFolder)
            case file(TeamDocumentFile)
        }
        let kind: Kind
        let depth: Int

        var id: String {
            switch kind {
            case .folder(let f): "d:" + f.path
            case .file(let f): "f:" + f.path
            }
        }
    }

    /// The tree flattened to what is on screen: every folder at a level,
    /// then its files, descending only into expanded folders.
    private func visibleRows(in folder: TeamDocumentFolder, depth: Int = 0) -> [DocumentRow] {
        var rows: [DocumentRow] = []
        for child in folder.folders {
            rows.append(DocumentRow(kind: .folder(child), depth: depth))
            if expanded.contains(child.path) {
                rows.append(contentsOf: visibleRows(in: child, depth: depth + 1))
            }
        }
        rows.append(contentsOf: folder.files.map { DocumentRow(kind: .file($0), depth: depth) })
        return rows
    }

    // MARK: - Loading

    private func load(_ root: TeamDocumentRoot, force: Bool) async {
        if !force, trees[root] != nil { return }
        guard let repository, let teamID, !teamID.isEmpty else {
            errorMessage = "未加入团队。"
            return
        }
        loadingRoot = root
        defer { if loadingRoot == root { loadingRoot = nil } }
        do {
            let listing = try await repository.listDocuments(teamID: teamID, root: root)
            listings[root] = listing
            trees[root] = TeamDocumentFolder.build(root: root, items: listing.items)
            errorMessage = nil
        } catch is CancellationError {
            // Switched chips or released a refresh mid-flight.
        } catch {
            // Keep the last tree on a failed refresh; only an empty screen
            // shows the error.
            if trees[root] == nil { errorMessage = error.localizedDescription }
        }
    }

    // MARK: - Opening

    private func open(_ file: TeamDocumentFile) async {
        guard let repository, let teamID else { return }
        openingPath = file.path
        defer { openingPath = nil }
        do {
            let download = try await repository.download(teamID: teamID, path: file.path)
            let local = try await TeamDocumentDownloader.fetch(download.downloadURL, fileName: file.name)
            if try TeamDocumentDownloader.isLegacyEncrypted(local) {
                alertMessage = "此文件为旧版加密格式，请在桌面端打开"
                return
            }
            let kind = TeamDocumentContent.kind(forFileNamed: file.name)
            if kind != .quickLook,
               let data = try? Data(contentsOf: local),
               let text = TeamDocumentContent.inlineText(data, kind: kind) {
                textPreview = TeamDocumentTextPreview(name: file.name,
                                                      text: text,
                                                      isMarkdown: kind == .markdown,
                                                      fileURL: local)
            } else {
                quickLookURL = local
            }
        } catch is CancellationError {
            return
        } catch {
            alertMessage = error.localizedDescription
        }
    }
}

// MARK: - Download

/// Fetches a signed URL into a temp file named after the document, so
/// QuickLook and the share sheet see the real name and extension.
enum TeamDocumentDownloader {
    private static var directory: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("team-documents", isDirectory: true)
    }

    static func fetch(_ url: URL, fileName: String) async throws -> URL {
        let (tmp, response) = try await URLSession.shared.download(from: url)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            try? FileManager.default.removeItem(at: tmp)
            throw URLError(.badServerResponse)
        }
        let fm = FileManager.default
        // One open document at a time: clearing the previous one keeps the
        // temp directory from growing with every tap.
        try? fm.removeItem(at: directory)
        let folder = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let safeName = (fileName.isEmpty || fileName == "." || fileName == "..") ? "file" : fileName
        let destination = folder.appendingPathComponent(safeName)
        try fm.moveItem(at: tmp, to: destination)
        return destination
    }

    static func isLegacyEncrypted(_ fileURL: URL) throws -> Bool {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        let prefix = try handle.read(upToCount: 5) ?? Data()
        return TeamDocumentContent.isLegacyEncrypted(prefix)
    }
}

// MARK: - Rows

private enum DocumentRowMetrics {
    static let indent: CGFloat = 18
}

private struct TeamDocumentFolderRow: View {
    let folder: TeamDocumentFolder
    let depth: Int
    let isExpanded: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "chevron.right")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(Color.amux.slate)
                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                .frame(width: 12)
            Image(systemName: isExpanded ? "folder" : "folder.fill")
                .font(.system(size: 15))
                .foregroundStyle(Color.amux.basalt)
                .frame(width: 22)
            Text(folder.name)
                .font(.system(size: 15))
                .foregroundStyle(Color.amux.onyx)
                .lineLimit(1)
            Spacer(minLength: 8)
            Text("\(folder.fileCount)")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Color.amux.slate)
        }
        .padding(.leading, CGFloat(depth) * DocumentRowMetrics.indent)
        .padding(.vertical, 11)
        .contentShape(Rectangle())
    }
}

private struct TeamDocumentFileRow: View {
    let file: TeamDocumentFile
    let depth: Int
    let isOpening: Bool

    var body: some View {
        HStack(spacing: 10) {
            Color.clear.frame(width: 12)
            Image(systemName: TeamDocumentIcon.symbol(forExtension: file.fileExtension))
                .font(.system(size: 15))
                .foregroundStyle(Color.amux.slate)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(file.name)
                    .font(.system(size: 15))
                    .foregroundStyle(Color.amux.onyx)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(meta)
                    .font(.system(size: 11.5))
                    .foregroundStyle(Color.amux.slate)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            if isOpening {
                ProgressView().controlSize(.small)
            }
        }
        .padding(.leading, CGFloat(depth) * DocumentRowMetrics.indent)
        .padding(.vertical, 8)
        .contentShape(Rectangle())
    }

    private var meta: String {
        let size = file.size.formatted(.byteCount(style: .file))
        guard let updated = file.updatedAt else { return size }
        return "\(size) · \(updated.formatted(.relative(presentation: .named)))"
    }
}

enum TeamDocumentIcon {
    static func symbol(forExtension ext: String) -> String {
        switch ext {
        case "md", "markdown", "mdx", "txt", "text", "log": "doc.text"
        case "pdf": "doc.richtext"
        case "doc", "docx", "pages", "rtf": "doc.text.fill"
        case "xls", "xlsx", "csv", "numbers", "tsv": "tablecells"
        case "ppt", "pptx", "key": "rectangle.on.rectangle"
        case "png", "jpg", "jpeg", "gif", "heic", "webp", "svg", "bmp", "tiff": "photo"
        case "mp4", "mov", "m4v", "avi", "mkv": "film"
        case "mp3", "m4a", "wav", "aac", "flac": "waveform"
        case "zip", "rar", "7z", "tar", "gz", "tgz": "doc.zipper"
        case "json", "yaml", "yml", "toml", "xml", "html", "htm", "js", "ts", "tsx",
             "jsx", "py", "swift", "rs", "go", "sh", "sql", "css":
            "chevron.left.forwardslash.chevron.right"
        default: "doc"
        }
    }
}

// MARK: - In-app text

struct TeamDocumentTextPreview: Identifiable {
    let id = UUID()
    let name: String
    let text: String
    let isMarkdown: Bool
    let fileURL: URL
}

private struct TeamDocumentTextView: View {
    let preview: TeamDocumentTextPreview
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                Group {
                    if preview.isMarkdown {
                        MarkdownRenderer(content: preview.text)
                    } else {
                        Text(preview.text)
                            .font(.system(size: 13, design: .monospaced))
                            .foregroundStyle(Color.amux.onyx)
                            .textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
            .background(Color.amux.mist)
            .navigationTitle(preview.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Color.amux.mist, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    ShareLink(item: preview.fileURL) {
                        Image(systemName: "square.and.arrow.up")
                            .font(.title3)
                            .foregroundStyle(Color.amux.basalt)
                    }
                    .buttonStyle(.plain)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.title3)
                            .foregroundStyle(Color.amux.basalt)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭")
                }
            }
        }
    }
}
