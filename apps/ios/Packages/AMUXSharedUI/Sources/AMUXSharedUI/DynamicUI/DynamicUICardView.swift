import Foundation
import SwiftUI
import JSONRenderCore
import JSONRenderSwiftUI
import JSONRenderCatalog

/// Native SwiftUI Dynamic UI segment model (#2817) aligned with Hai 灰 (`apps/ios/DESIGN.md`).
public enum DynamicUISegment: Equatable, Sendable {
    case text(String)
    case uiSpec(json: String, summary: String)
    case template(slug: String, summary: String)
}

public enum DynamicUISegmentParser {
    private static let uiFenceLangs: Set<String> = ["ui", "spec", "json-render", "yaml-ui", "ui-yaml"]

    public static func mayContainDynamicUI(_ content: String) -> Bool {
        content.contains("```ui")
            || content.contains("```spec")
            || content.contains("```json-render")
            || content.contains("```yaml-ui")
            || (content.contains("\"root\"") && content.contains("\"elements\""))
    }

    public static func parse(_ content: String) -> [DynamicUISegment] {
        guard mayContainDynamicUI(content) else {
            return content.isEmpty ? [] : [.text(content)]
        }

        let lines = content.replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map(String.init)
        var segments: [DynamicUISegment] = []
        var textBuf: [String] = []
        var fenceLang: String?
        var fenceOpen = ""
        var fenceBuf: [String] = []

        func flushText() {
            let joined = textBuf.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                segments.append(.text(joined))
            }
            textBuf.removeAll()
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if fenceLang == nil {
                if trimmed.hasPrefix("```") {
                    let lang = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces).lowercased()
                    if uiFenceLangs.contains(lang) || lang == "json" {
                        fenceLang = lang
                        fenceOpen = line
                        fenceBuf.removeAll()
                        continue
                    }
                }
                textBuf.append(line)
            } else if trimmed == "```" {
                let lang = fenceLang ?? ""
                let body = fenceBuf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if let segment = parseBlock(body) {
                    flushText()
                    segments.append(segment)
                } else if lang == "json" {
                    textBuf.append(fenceOpen)
                    textBuf.append(contentsOf: fenceBuf)
                    textBuf.append(line)
                } else {
                    flushText()
                    segments.append(.template(slug: "dynamic-ui", summary: body))
                }
                fenceLang = nil
                fenceBuf.removeAll()
            } else {
                fenceBuf.append(line)
            }
        }

        if fenceLang != nil {
            textBuf.append(fenceOpen)
            textBuf.append(contentsOf: fenceBuf)
        }
        flushText()
        return segments
    }

    private static func parseBlock(_ body: String) -> DynamicUISegment? {
        guard let data = body.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }

        if let slug = dict["template"] as? String {
            let summary = (dict["summary"] as? String) ?? slug
            return .template(slug: slug, summary: summary)
        }
        if dict["root"] is String, dict["elements"] is [String: Any] {
            let summary = extractSummary(from: dict)
            return .uiSpec(json: body, summary: summary)
        }
        return nil
    }

    private static func extractSummary(from dict: [String: Any]) -> String {
        guard let elements = dict["elements"] as? [String: Any] else { return "[动态卡片]" }
        var parts: [String] = []
        for value in elements.values {
            guard let el = value as? [String: Any],
                  let props = el["props"] as? [String: Any]
            else { continue }
            if let title = props["title"] as? String, !title.isEmpty { parts.append(title) }
            if let summary = props["summary"] as? String, !summary.isEmpty { parts.append(summary) }
        }
        return parts.isEmpty ? "[动态卡片]" : parts.joined(separator: " · ")
    }
}

/// Native Hai 灰 SwiftUI card rendering a `json-render` Spec (zero WKWebView inside chat).
public struct DynamicUICardView: View {
    public let segment: DynamicUISegment
    public var onOpenApp: ((String, String) -> Void)?

    public init(segment: DynamicUISegment, onOpenApp: ((String, String) -> Void)? = nil) {
        self.segment = segment
        self.onOpenApp = onOpenApp
    }

    public var body: some View {
        switch segment {
        case .text(let md):
            MarkdownRenderer(content: md)
        case .template(let slug, let summary):
            VStack(alignment: .leading, spacing: 6) {
                Text(slug)
                    .font(.caption.monospaced())
                    .foregroundStyle(Color.amux.basalt)
                Text(summary)
                    .font(.callout)
                    .foregroundStyle(Color.amux.onyx)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.amux.paper)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color.amux.hairline, lineWidth: 1)
            )
        case .uiSpec(let json, let summary):
            if let data = json.data(using: .utf8),
               let spec = try? JSONDecoder().decode(Spec.self, from: data) {
                JSONRenderView(spec: spec, registry: NativeCatalog.registry())
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.amux.paper)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(Color.amux.hairline, lineWidth: 1)
                    )
            } else {
                Text(summary)
                    .font(.callout)
                    .foregroundStyle(Color.amux.onyx)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.amux.paper)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(Color.amux.hairline, lineWidth: 1)
                    )
            }
        }
    }
}
