import Testing
@testable import AMUXCore

@Suite("SessionPermissionMode — daemon wire values")
struct SessionPermissionModeTests {
    @Test func wireValuesMatchDaemonPolicy() {
        #expect(SessionPermissionMode.ask.wireValue == "default")
        #expect(SessionPermissionMode.fullAccess.wireValue == "full_access")
    }

    @Test func parsesWireValuesAndAliases() {
        #expect(SessionPermissionMode(wire: "default") == .ask)
        #expect(SessionPermissionMode(wire: "full_access") == .fullAccess)
        #expect(SessionPermissionMode(wire: "fullAccess") == .fullAccess)
        #expect(SessionPermissionMode(wire: " full ") == .fullAccess)
        #expect(SessionPermissionMode(wire: "") == nil)
        #expect(SessionPermissionMode(wire: "bogus") == nil)
    }
}
