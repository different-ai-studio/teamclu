import Foundation
import Compression
import CryptoKit

/// Reads `SKILL.md` out of a team skill package without unpacking it.
///
/// Packages are plain zips (Deflate or stored) written by
/// `teamclu-skillpack::zip_pack`, with SKILL.md at the root. Foundation has
/// no zip reader on iOS, and one file is all a phone needs to show, so this
/// walks the central directory and inflates that entry with the Compression
/// framework (`COMPRESSION_ZLIB` is raw Deflate, as zip stores it).
public enum SkillPackageReader {
    public enum ReadError: Error, Equatable {
        case notAZip
        case unsupported(String)
        case tooLarge
        case corrupt
    }

    /// The most a SKILL.md may inflate to before we stop: it is prose, and a
    /// page that renders megabytes of markdown is no use on a phone.
    public static let maxMarkdownBytes = 512 * 1024

    /// The text of `SKILL.md` at the package root, or of the shallowest
    /// `…/SKILL.md` when a packer wrapped everything in a folder. Nil when
    /// the package has none.
    public static func skillMarkdown(fromZip data: Data) throws -> String? {
        let bytes = [UInt8](data)
        let entries = try centralDirectory(bytes)
        let candidates = entries.filter { $0.name == "SKILL.md" || $0.name.hasSuffix("/SKILL.md") }
        guard let entry = candidates.min(by: { depth($0.name) < depth($1.name) }) else { return nil }
        let content = try read(entry, from: bytes)
        return String(decoding: content, as: UTF8.self)
    }

    /// Lowercase hex SHA-256, the form `contentHash` takes.
    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Zip structure

    struct Entry {
        let name: String
        let method: UInt16
        let flags: UInt16
        let compressedSize: Int
        let uncompressedSize: Int
        let localHeaderOffset: Int
    }

    private static func depth(_ name: String) -> Int { name.split(separator: "/").count }

    static func centralDirectory(_ b: [UInt8]) throws -> [Entry] {
        // End of central directory: 22 bytes plus a comment of up to 64 KiB.
        guard b.count >= 22 else { throw ReadError.notAZip }
        let floor = max(0, b.count - 22 - 0xFFFF)
        var eocd = -1
        var i = b.count - 22
        while i >= floor {
            if u32(b, i) == 0x0605_4b50 { eocd = i; break }
            i -= 1
        }
        guard eocd >= 0 else { throw ReadError.notAZip }
        let count = Int(u16(b, eocd + 10))
        let size = Int(u32(b, eocd + 12))
        let offset = Int(u32(b, eocd + 16))
        if count == 0xFFFF || size == 0xFFFF_FFFF || offset == 0xFFFF_FFFF {
            throw ReadError.unsupported("zip64")
        }
        guard offset + size <= b.count else { throw ReadError.corrupt }

        var entries: [Entry] = []
        var p = offset
        for _ in 0..<count {
            guard p + 46 <= b.count, u32(b, p) == 0x0201_4b50 else { throw ReadError.corrupt }
            let flags = u16(b, p + 8)
            let method = u16(b, p + 10)
            let compressed = Int(u32(b, p + 20))
            let uncompressed = Int(u32(b, p + 24))
            let nameLen = Int(u16(b, p + 28))
            let extraLen = Int(u16(b, p + 30))
            let commentLen = Int(u16(b, p + 32))
            let local = Int(u32(b, p + 42))
            guard p + 46 + nameLen <= b.count else { throw ReadError.corrupt }
            // Names are UTF-8 from our packer; older archives may be CP437,
            // which only matters for non-ASCII names, and SKILL.md is ASCII.
            let name = String(decoding: b[(p + 46)..<(p + 46 + nameLen)], as: UTF8.self)
            entries.append(Entry(name: name, method: method, flags: flags,
                                 compressedSize: compressed, uncompressedSize: uncompressed,
                                 localHeaderOffset: local))
            p += 46 + nameLen + extraLen + commentLen
        }
        return entries
    }

    static func read(_ entry: Entry, from b: [UInt8]) throws -> [UInt8] {
        if entry.flags & 0x1 != 0 { throw ReadError.unsupported("encrypted entry") }
        guard entry.uncompressedSize <= maxMarkdownBytes else { throw ReadError.tooLarge }
        let h = entry.localHeaderOffset
        guard h + 30 <= b.count, u32(b, h) == 0x0403_4b50 else { throw ReadError.corrupt }
        let start = h + 30 + Int(u16(b, h + 26)) + Int(u16(b, h + 28))
        guard start + entry.compressedSize <= b.count else { throw ReadError.corrupt }
        let src = Array(b[start..<(start + entry.compressedSize)])

        switch entry.method {
        case 0:
            return src
        case 8:
            if entry.uncompressedSize == 0 { return [] }
            var dst = [UInt8](repeating: 0, count: entry.uncompressedSize)
            let written = src.withUnsafeBufferPointer { s in
                dst.withUnsafeMutableBufferPointer { d in
                    compression_decode_buffer(d.baseAddress!, d.count, s.baseAddress!, s.count,
                                              nil, COMPRESSION_ZLIB)
                }
            }
            guard written == entry.uncompressedSize else { throw ReadError.corrupt }
            return dst
        default:
            throw ReadError.unsupported("compression method \(entry.method)")
        }
    }

    private static func u16(_ b: [UInt8], _ i: Int) -> UInt16 {
        UInt16(b[i]) | UInt16(b[i + 1]) << 8
    }

    private static func u32(_ b: [UInt8], _ i: Int) -> UInt32 {
        UInt32(b[i]) | UInt32(b[i + 1]) << 8 | UInt32(b[i + 2]) << 16 | UInt32(b[i + 3]) << 24
    }
}

/// Strips a leading YAML front matter block (`---` … `---`). The page shows
/// those fields as rows already; repeating them as a code-ish block on top of
/// the prose only gets in the way.
public func skillMarkdownBody(_ markdown: String) -> String {
    let text = markdown.hasPrefix("\u{FEFF}") ? String(markdown.dropFirst()) : markdown
    guard text.hasPrefix("---\n") || text.hasPrefix("---\r\n") else { return text }
    let lines = text.components(separatedBy: "\n")
    guard let close = lines.dropFirst().firstIndex(where: {
        $0.trimmingCharacters(in: .whitespaces) == "---"
    }) else { return text }
    return lines[(close + 1)...].joined(separator: "\n")
        .trimmingCharacters(in: .newlines)
}
