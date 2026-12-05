import SwiftUI
import AMUXCore
import AMUXSharedUI

#if os(iOS)

extension EnvironmentValues {
    /// False on a feed row that continues the previous row's sender run, so
    /// the bubble leaves out the sender's name (`feedSenderRunStarts`).
    @Entry var feedShowsSenderHeader: Bool = true
}

/// Who a feed row is from, as the gutter needs it.
struct FeedSender: Equatable {
    let actorID: String
    let displayName: String
    let isAgent: Bool
    let avatarURL: String?
    let isCurrentUser: Bool
}

/// The IM frame around one chat row: the sender's avatar in a left column
/// for everyone but the signed-in user, room on the far side so left and
/// right read apart at a glance, and a wider gap above the first message of
/// each sender run than between the messages inside it.
struct FeedSenderGutter: ViewModifier {
    /// Nil for system rows (permission, todo, error): full width, no avatar.
    let sender: FeedSender?
    let isRunStart: Bool

    static let avatarSize: CGFloat = 32
    /// Avatar plus the gap to the bubble.
    static let column: CGFloat = avatarSize + 8
    /// Empty space kept on the side a bubble does not belong to.
    static let farSide: CGFloat = 40

    func body(content: Content) -> some View {
        if let sender {
            if sender.isCurrentUser {
                content
                    .padding(.leading, Self.farSide)
                    .padding(.top, isRunStart ? 6 : 0)
                    .environment(\.feedShowsSenderHeader, isRunStart)
            } else {
                content
                    .padding(.leading, Self.column)
                    .padding(.trailing, Self.farSide)
                    .overlay(alignment: .topLeading) {
                        if isRunStart {
                            SessionAvatar(
                                participants: [ParticipantPreview(
                                    actorID: sender.actorID,
                                    displayName: sender.displayName,
                                    isAgent: sender.isAgent,
                                    isCurrentUser: false,
                                    defaultAgentType: nil,
                                    avatarURL: sender.avatarURL
                                )],
                                isGroup: false,
                                unread: .none,
                                activity: .quiet,
                                diameter: Self.avatarSize,
                                squareAgents: true
                            )
                            // Rows carry 16pt sides and 4pt top of their own.
                            .padding(.leading, 16)
                            .padding(.top, 4)
                            .accessibilityHidden(true)
                        }
                    }
                    .padding(.top, isRunStart ? 6 : 0)
                    .environment(\.feedShowsSenderHeader, isRunStart)
            }
        } else {
            content.padding(.top, 6)
        }
    }
}

extension View {
    func feedSenderGutter(_ sender: FeedSender?, isRunStart: Bool) -> some View {
        modifier(FeedSenderGutter(sender: sender, isRunStart: isRunStart))
    }
}

#endif
