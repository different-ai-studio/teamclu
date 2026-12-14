import Foundation

/// The files a chat message carries, from wherever its producer put them.
///
/// Three clients write messages, and they did not agree on where a file goes:
///
/// - `metadata.attachments`: structured refs (`MessageAttachment`). iOS and
///   Expo write these; agent replies too.
/// - `metadata.attachment_urls`: public object URLs. Desktop, Expo and the
///   iOS outbox write these; the daemon reads them to hand the agent its files.
/// - Tokens in `content`: desktop writes `[Image: name] (url: …)` or
///   `[Attachment: name] (url: …)` lines; older iOS builds appended the bare
///   URL on a line of its own.
///
/// Every source is read, each file is kept once (by bucket path, else URL),
/// and the token lines are taken out of the text that gets displayed.
/// Only files in the attachments bucket count: anything else stays text, since
/// there is no way to load it through `GET /v1/attachments/:path`.
public enum MessageFiles {
    /// Every file the message carries, structured refs first.
    public static func resolve(
        content: String,
        attachments: [MessageAttachment],
        attachmentURLs: [String]
    ) -> [MessageAttachment] {
        var out: [MessageAttachment] = []
        var seen = Set<String>()
        func add(_ attachment: MessageAttachment) {
            let key = attachment.bucketPath ?? attachment.filename
            guard seen.insert(key).inserted else { return }
            out.append(attachment)
        }
        attachments.forEach(add)
        for raw in attachmentURLs {
            if let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
               let attachment = attachment(for: url, name: nil) {
                add(attachment)
            }
        }
        for token in tokens(in: content) {
            add(token.attachment)
        }
        return out
    }

    /// `content` without the lines that only name a file `resolve` found.
    public static func displayText(_ content: String) -> String {
        let found = tokens(in: content)
        guard !found.isEmpty else { return content }
        var text = content
        // Back to front, so earlier ranges stay valid.
        for token in found.reversed() {
            text = (text as NSString).replacingCharacters(in: token.range, with: "")
        }
        return text
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .reduce(into: [String]()) { lines, line in
                // Collapse the blank lines a removed token leaves behind.
                if line.isEmpty, lines.last?.isEmpty ?? true { return }
                lines.append(line)
            }
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The object's path inside the attachments bucket, from its public URL
    /// (`…/storage/v1/object/public/attachments/<path>`) or an API URL
    /// (`…/v1/attachments/<encoded path>`). `nil` for anything else.
    public static func bucketPath(fromURL url: URL) -> String? {
        let components = url.pathComponents
        guard let bucketIndex = components.lastIndex(of: "attachments"),
              bucketIndex + 1 < components.count
        else { return nil }
        let path = components[(bucketIndex + 1)...].joined(separator: "/")
        let decoded = path.removingPercentEncoding ?? path
        return decoded.isEmpty ? nil : decoded
    }

    // MARK: - Private

    private struct Token {
        let range: NSRange
        let attachment: MessageAttachment
    }

    /// `[Image: name] (url: …)` / `[Attachment: name] (url: …)`, the desktop's
    /// shape, and a line holding nothing but an attachments-bucket URL.
    private static let tokenPattern = try! NSRegularExpression(
        pattern: #"\[(?:Image|Attachment):\s*([^\]\n]+?)\s*\]\s*\(url:\s*(https?://[^)\s]+)\s*\)"#,
        options: [.caseInsensitive]
    )
    private static let bareURLLinePattern = try! NSRegularExpression(
        pattern: #"(?m)^[ \t]*(https?://\S+)[ \t]*$"#
    )

    private static func tokens(in content: String) -> [Token] {
        guard content.contains("http") else { return [] }
        let ns = content as NSString
        let whole = NSRange(location: 0, length: ns.length)
        var out: [Token] = []
        for match in tokenPattern.matches(in: content, range: whole) {
            let name = ns.substring(with: match.range(at: 1))
            guard let url = URL(string: ns.substring(with: match.range(at: 2))),
                  let attachment = attachment(for: url, name: name)
            else { continue }
            out.append(Token(range: match.range, attachment: attachment))
        }
        for match in bareURLLinePattern.matches(in: content, range: whole) {
            if out.contains(where: { NSIntersectionRange($0.range, match.range).length > 0 }) { continue }
            guard let url = URL(string: ns.substring(with: match.range(at: 1))),
                  url.host?.isEmpty == false,
                  url.path.contains("/attachments/"),
                  let attachment = attachment(for: url, name: nil)
            else { continue }
            out.append(Token(range: match.range, attachment: attachment))
        }
        return out.sorted { $0.range.location < $1.range.location }
    }

    private static func attachment(for url: URL, name: String?) -> MessageAttachment? {
        guard url.scheme?.hasPrefix("http") == true,
              let bucketPath = bucketPath(fromURL: url)
        else { return nil }
        let fileName = name?.trimmingCharacters(in: .whitespaces).nonEmpty
            ?? (bucketPath as NSString).lastPathComponent
        return MessageAttachment(
            filename: fileName,
            mime: AttachmentUploadManager.mimeType(forFileName: fileName),
            size: 0,
            bucketPath: bucketPath
        )
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}
