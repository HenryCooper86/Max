import XCTest
@testable import MaxHelmet

/// The assistant's name comes from the relay's branding; the app's own name is
/// what iOS shows in Settings and the app switcher.
@MainActor
final class AssistantNameTests: XCTestCase {
    override func setUp() {
        super.setUp()
        VisorTheme.shared.assistantName = "Nova"
    }

    override func tearDown() {
        VisorTheme.shared.assistantName = VisorTheme.defaultAssistantName
        super.tearDown()
    }

    func testTheMusicPanelSpeaksOfTheConfiguredAssistant() {
        let model = MusicPlaybackModel(prefersQQMusic: false, requestAuthorization: { .authorized })
        model.useQQMusic()
        XCTAssertTrue(model.message?.contains("Nova") == true, model.message ?? "")
        XCTAssertFalse(model.message?.contains("Max") == true)
    }

    func testASystemSettingIsNamedAfterTheAppAsIOSShowsIt() async {
        let model = MusicPlaybackModel(prefersQQMusic: false, requestAuthorization: { .denied })
        _ = await model.perform(.play)
        let message = model.message ?? ""
        XCTAssertTrue(message.contains(Visor.appName), message)
        XCTAssertFalse(message.contains("Nova"), "Settings lists the app, not the assistant's name")
    }

    func testTheResilienceLinesNameTheConfiguredAssistant() {
        for key in ["st.audioInterrupted", "st.networkWaiting"] {
            for language in [AppLanguage.zh, .en] {
                let line = L(key, in: language, ("name", "Nova"))
                XCTAssertTrue(line.contains("Nova"), line)
                XCTAssertFalse(line.contains("Max"), line)
            }
        }
        let session = AgentSession()
        session.suspendAudio()
        XCTAssertTrue(session.state.statusText.contains("Nova"), session.state.statusText)
    }

    func testCaptionTimesAreHoursAndMinutes() {
        var parts = DateComponents()
        parts.year = 2026
        parts.month = 12
        parts.day = 5
        parts.hour = 9
        parts.minute = 7
        let date = Calendar.current.date(from: parts)!
        XCTAssertEqual(captionTime(date), "09:07")
    }

    func testCaptionTimesFollowATimeZoneChangeWhileTheAppRuns() {
        let before = NSTimeZone.default
        defer { NSTimeZone.default = before }
        let instant = Date(timeIntervalSince1970: 1_796_000_000)   // 00:53 UTC
        NSTimeZone.default = TimeZone(identifier: "UTC")!
        XCTAssertEqual(captionTime(instant), "00:53")
        NSTimeZone.default = TimeZone(identifier: "Asia/Shanghai")!
        XCTAssertEqual(captionTime(instant), "08:53", "the rider flew east; the captions follow")
    }
}
