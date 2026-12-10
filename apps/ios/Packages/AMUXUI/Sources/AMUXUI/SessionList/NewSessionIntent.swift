import SwiftUI
import AMUXCore

/// What a "start a session from here" entry wants preselected in
/// `NewSessionSheet`: the actor whose page it was opened from, or the app.
public struct NewSessionIntent: Identifiable {
    public let id = UUID()
    /// Preselected participants. An agent among them becomes the session's
    /// agent instead of the viewer's default.
    public var collaborators: [CachedActor]
    public var appID: String?
    /// Local files to attach to the first message (picked from the home
    /// bar's `+` sheet). Uploaded once the session exists.
    public var attachments: [URL]

    public init(collaborators: [CachedActor] = [], appID: String? = nil, attachments: [URL] = []) {
        self.collaborators = collaborators
        self.appID = appID
        self.attachments = attachments
    }
}

/// Builds a fully wired `NewSessionSheet` for an intent.
///
/// `SessionsHome` owns every dependency the sheet needs (stores,
/// repositories, the navigation path it pushes the new session onto), and
/// pages deep in its stack — an actor's detail, an app's detail inside the
/// apps sheet — have none of them. They read this from the environment and
/// present the result in their own `.sheet(item:)`, so the sheet stacks on
/// whatever is already presented instead of colliding with it.
public struct NewSessionSheetFactory {
    let make: (NewSessionIntent) -> AnyView

    public init(make: @escaping (NewSessionIntent) -> AnyView) {
        self.make = make
    }

    public func callAsFunction(_ intent: NewSessionIntent) -> AnyView {
        make(intent)
    }
}

private struct NewSessionSheetFactoryKey: EnvironmentKey {
    // nil is the only value ever stored here, so there is no shared state
    // to race on; the factory's closure is not Sendable.
    nonisolated(unsafe) static let defaultValue: NewSessionSheetFactory? = nil
}

public extension EnvironmentValues {
    /// Nil outside `SessionsHome`; entries that need it hide themselves.
    var newSessionSheet: NewSessionSheetFactory? {
        get { self[NewSessionSheetFactoryKey.self] }
        set { self[NewSessionSheetFactoryKey.self] = newValue }
    }
}
