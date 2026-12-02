import Foundation

/// A tool approval an agent is still waiting on, as the daemon keeps it in
/// its retained presence (`LiveSession.pending_permissions`). Stored on
/// `AgentAttachment` as JSON and turned back into the same ACP event the live
/// path delivers, so the feed, the banner and the answer treat it alike.
public struct PendingPermissionRecord: Codable, Equatable, Sendable {
    public struct Option: Codable, Equatable, Sendable {
        public let id: String
        public let kind: String
        public let name: String
    }

    public let requestID: String
    public let toolName: String
    public let description: String
    public let params: [String: String]
    public let options: [Option]

    public init(_ request: Amux_AcpPermissionRequest) {
        requestID = request.requestID
        toolName = request.toolName
        description = request.description_p
        params = request.params
        options = request.options.map { Option(id: $0.optionID, kind: $0.kind, name: $0.name) }
    }

    /// The live event this record stands for.
    public var acpEvent: Amux_AcpEvent {
        var request = Amux_AcpPermissionRequest()
        request.requestID = requestID
        request.toolName = toolName
        request.description_p = description
        request.params = params
        request.options = options.map {
            var option = Amux_AcpPermissionOption()
            option.optionID = $0.id
            option.kind = $0.kind
            option.name = $0.name
            return option
        }
        var event = Amux_AcpEvent()
        event.event = .permissionRequest(request)
        return event
    }

    public static func encode(_ requests: [Amux_AcpPermissionRequest]) -> String {
        guard !requests.isEmpty,
              let data = try? JSONEncoder().encode(requests.map(PendingPermissionRecord.init)),
              let json = String(data: data, encoding: .utf8)
        else { return "" }
        return json
    }

    public static func decode(_ json: String) -> [PendingPermissionRecord] {
        guard !json.isEmpty, let data = json.data(using: .utf8) else { return [] }
        return (try? JSONDecoder().decode([PendingPermissionRecord].self, from: data)) ?? []
    }
}
