import Foundation

/// The two synced trees a team shares: the document library (`documents/`)
/// and the knowledge vault (`knowledge/`). The raw value is both the query
/// parameter and the leading path segment of every file under it.
public enum TeamDocumentRoot: String, Sendable, CaseIterable, Identifiable {
    case documents
    case knowledge

    public var id: String { rawValue }

    /// `documents/` — what every full path under this root starts with.
    public var pathPrefix: String { rawValue + "/" }
}

/// One live file in a team's synced tree, as `GET /v1/teams/{id}/documents`
/// lists it. `path` is the full sync path (`documents/财务/报表.xlsx`).
public struct TeamDocumentFile: Identifiable, Equatable, Sendable {
    public var id: String { path }
    public let path: String
    public let size: Int64
    public let version: Int
    public let updatedAt: Date?
    /// Actor id of the last writer.
    public let updatedBy: String?

    public init(path: String, size: Int64, version: Int, updatedAt: Date? = nil, updatedBy: String? = nil) {
        self.path = path
        self.size = size
        self.version = version
        self.updatedAt = updatedAt
        self.updatedBy = updatedBy
    }

    /// The last path segment.
    public var name: String {
        path.split(separator: "/", omittingEmptySubsequences: true).last.map(String.init) ?? path
    }

    /// Lower-cased extension without the dot; empty when there is none.
    public var fileExtension: String {
        TeamDocumentContent.fileExtension(of: name)
    }
}

/// One page of the list endpoint. The server caps a listing at 5000 rows and
/// sets `truncated` past that; restricted folders are simply absent.
public struct TeamDocumentListing: Equatable, Sendable {
    public let root: TeamDocumentRoot
    public let truncated: Bool
    public let items: [TeamDocumentFile]

    public init(root: TeamDocumentRoot, truncated: Bool, items: [TeamDocumentFile]) {
        self.root = root
        self.truncated = truncated
        self.items = items
    }
}

/// A short-lived (`ttlSec`, normally 900 s) signed URL for one file's bytes.
public struct TeamDocumentDownload: Equatable, Sendable {
    public let path: String
    public let size: Int64
    public let version: Int
    public let updatedAt: Date?
    public let downloadURL: URL
    public let ttlSec: Int

    public init(path: String, size: Int64, version: Int, updatedAt: Date?, downloadURL: URL, ttlSec: Int) {
        self.path = path
        self.size = size
        self.version = version
        self.updatedAt = updatedAt
        self.downloadURL = downloadURL
        self.ttlSec = ttlSec
    }
}

// MARK: - Tree

/// A folder in the client-built tree. The server only sends files; folders
/// exist here because some file's path runs through them.
public struct TeamDocumentFolder: Identifiable, Equatable, Sendable {
    /// Full sync path of the folder without a trailing slash
    /// (`documents/财务`); the root folder's is the root's raw value.
    public let path: String
    public let name: String
    public var folders: [TeamDocumentFolder]
    public var files: [TeamDocumentFile]

    public var id: String { path }

    public init(path: String, name: String, folders: [TeamDocumentFolder] = [], files: [TeamDocumentFile] = []) {
        self.path = path
        self.name = name
        self.folders = folders
        self.files = files
    }

    public var isEmpty: Bool { folders.isEmpty && files.isEmpty }

    /// Every file under this folder, at any depth.
    public var fileCount: Int {
        files.count + folders.reduce(0) { $0 + $1.fileCount }
    }

    /// Builds the folder tree for `root` from the flat listing.
    ///
    /// Paths outside the root (which the server should never send) are
    /// dropped rather than grafted somewhere surprising. Each level lists
    /// folders first, then files, both in Finder order
    /// (`localizedStandardCompare`, so `2` sorts before `10`).
    public static func build(root: TeamDocumentRoot, items: [TeamDocumentFile]) -> TeamDocumentFolder {
        let node = MutableNode(path: root.rawValue, name: root.rawValue)
        for item in items {
            guard item.path.hasPrefix(root.pathPrefix) else { continue }
            let relative = item.path.dropFirst(root.pathPrefix.count)
            let segments = relative.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
            guard !segments.isEmpty else { continue }
            var cursor = node
            var folderPath = root.rawValue
            for segment in segments.dropLast() {
                folderPath += "/" + segment
                cursor = cursor.child(named: segment, path: folderPath)
            }
            cursor.files.append(item)
        }
        return node.frozen()
    }

    /// The folder at `path` inside this tree, or nil.
    public func folder(at path: String) -> TeamDocumentFolder? {
        if self.path == path { return self }
        for folder in folders where path == folder.path || path.hasPrefix(folder.path + "/") {
            return folder.folder(at: path)
        }
        return nil
    }

    private final class MutableNode {
        let path: String
        let name: String
        var children: [String: MutableNode] = [:]
        var files: [TeamDocumentFile] = []

        init(path: String, name: String) {
            self.path = path
            self.name = name
        }

        func child(named name: String, path: String) -> MutableNode {
            if let existing = children[name] { return existing }
            let created = MutableNode(path: path, name: name)
            children[name] = created
            return created
        }

        func frozen() -> TeamDocumentFolder {
            TeamDocumentFolder(
                path: path,
                name: name,
                folders: children.values
                    .map { $0.frozen() }
                    .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending },
                files: files
                    .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            )
        }
    }
}

// MARK: - Content

/// How a downloaded team document is shown on the phone.
public enum TeamDocumentContent {
    public enum Kind: Equatable, Sendable {
        case markdown
        case text
        /// Everything else: handed to QuickLook.
        case quickLook
    }

    /// Text above this is handed to QuickLook instead of laid out in-app.
    public static let maxInlineTextBytes = 1_000_000

    private static let markdownExtensions: Set<String> = ["md", "markdown", "mdx"]
    private static let textExtensions: Set<String> = [
        "txt", "text", "log", "json", "yaml", "yml", "toml", "ini", "conf", "cfg",
        "env", "sh", "py", "js", "ts", "tsx", "jsx", "swift", "rs", "go", "sql", "xml",
    ]

    public static func fileExtension(of name: String) -> String {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return "" }
        return String(name[name.index(after: dot)...]).lowercased()
    }

    /// Decided by name first; a file with no extension is tried as text.
    public static func kind(forFileNamed name: String) -> Kind {
        let ext = fileExtension(of: name)
        if markdownExtensions.contains(ext) { return .markdown }
        if textExtensions.contains(ext) || ext.isEmpty { return .text }
        return .quickLook
    }

    /// A blob written before knowledge content went plaintext (ADR-0008):
    /// ASCII `AMXC` followed by envelope version 0x01 or 0x02. Only the team
    /// key opens it, which iOS does not hold.
    public static func isLegacyEncrypted(_ prefix: Data) -> Bool {
        let bytes = [UInt8](prefix.prefix(5))
        guard bytes.count == 5 else { return false }
        return bytes[0] == 0x41 && bytes[1] == 0x4D && bytes[2] == 0x58 && bytes[3] == 0x43
            && (bytes[4] == 0x01 || bytes[4] == 0x02)
    }

    /// The text to render in-app, or nil when the bytes should go to
    /// QuickLook instead (too large, or not UTF-8).
    public static func inlineText(_ data: Data, kind: Kind) -> String? {
        guard kind != .quickLook, data.count <= maxInlineTextBytes else { return nil }
        return String(data: data, encoding: .utf8)
    }
}
