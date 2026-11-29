import XCTest
@testable import AMUXCore

/// An app page's action reaches `session/<id>/live` as a text message with
/// no sender; iOS has no view for it yet and must not draw it as "You".
final class AppActionLiveMessageTests: XCTestCase {
    func test_appActionMetadata_isRecognised() {
        let json = #"{"app_action":{"id":"x1","appId":"a1","name":"submit"},"source":"app_action"}"#
        XCTAssertTrue(SessionDetailViewModel.isAppActionMetadata(json))
    }

    func test_ordinaryMetadata_isNotAnAppAction() {
        XCTAssertFalse(SessionDetailViewModel.isAppActionMetadata(""))
        XCTAssertFalse(SessionDetailViewModel.isAppActionMetadata("not json"))
        XCTAssertFalse(SessionDetailViewModel.isAppActionMetadata(#"{"mention_actor_ids":["a"]}"#))
        XCTAssertFalse(SessionDetailViewModel.isAppActionMetadata(#"{"app_action":"submit"}"#))
    }
}
