import XCTest
@testable import MaxHelmet

final class UpdateNoticeTests: XCTestCase {
    private func json(_ extra: String = "", url: String = "https://testflight.apple.com/join/ABCD1234", build: String = "1507") -> Data {
        Data("""
        {"schema":1,"platform":"ios","version":"0.2.1","build":\(build),"commit":"a56a12a5dee6",
         "url":"\(url)","publishedAt":"2026-12-17T03:00:00Z",
         "notes":{"en":" Faster start ","zh":"启动更快"}\(extra)}
        """.utf8)
    }

    func testParsesTheContractAndIgnoresUnknownFields() throws {
        let manifest = try XCTUnwrap(IOSUpdateManifest.parse(data: json(#","future":{"x":1}"#)))
        XCTAssertEqual(manifest.version, "0.2.1")
        XCTAssertEqual(manifest.build, 1507)
        XCTAssertEqual(manifest.url.absoluteString, "https://testflight.apple.com/join/ABCD1234")
        XCTAssertEqual(manifest.notes(in: .en), "Faster start")
        XCTAssertEqual(manifest.notes(in: .zh), "启动更快")
    }

    func testNotesFallBackToTheOtherLanguage() throws {
        let data = Data(#"{"schema":1,"platform":"ios","version":"1","build":2,"url":"itms-beta://beta.itunes.apple.com/x","notes":{"zh":"只有中文"}}"#.utf8)
        let manifest = try XCTUnwrap(IOSUpdateManifest.parse(data: data))
        XCTAssertEqual(manifest.notes(in: .en), "只有中文")
    }

    func testRejectsWrongSchemaPlatformOrMissingFields() {
        XCTAssertNil(IOSUpdateManifest.parse(data: Data(#"{"schema":2,"platform":"ios","version":"1","build":2,"url":"https://testflight.apple.com/join/A"}"#.utf8)))
        XCTAssertNil(IOSUpdateManifest.parse(data: Data(#"{"schema":1,"platform":"android","version":"1","build":2,"url":"https://testflight.apple.com/join/A"}"#.utf8)))
        XCTAssertNil(IOSUpdateManifest.parse(data: Data(#"{"schema":1,"platform":"ios","version":"1","url":"https://testflight.apple.com/join/A"}"#.utf8)))
        XCTAssertNil(IOSUpdateManifest.parse(data: json(build: #""1507""#)))
        XCTAssertNil(IOSUpdateManifest.parse(data: Data("not json".utf8)))
    }

    func testNewerOnlyWhenBuildIsStrictlyHigher() throws {
        let manifest = try XCTUnwrap(IOSUpdateManifest.parse(data: json()))
        XCTAssertTrue(manifest.isNewer(thanBuild: 1506))
        XCTAssertFalse(manifest.isNewer(thanBuild: 1507))
        XCTAssertFalse(manifest.isNewer(thanBuild: 1508))
        XCTAssertFalse(manifest.isNewer(thanBuild: nil))
    }

    func testOnlyTestFlightLinksAreAccepted() {
        for good in ["https://testflight.apple.com/join/ABCD", "HTTPS://TestFlight.Apple.com/join/ABCD", "itms-beta://beta.itunes.apple.com/v1/app/1"] {
            XCTAssertTrue(IOSUpdateManifest.isAllowedURL(URL(string: good)!), good)
        }
        for bad in ["http://testflight.apple.com/join/A", "https://evil.example/join/A", "https://testflight.apple.com.evil.example/x",
                    "https://apple.com/x", "javascript:alert(1)", "tel:112", "https://user@evil.example/testflight.apple.com"] {
            XCTAssertFalse(IOSUpdateManifest.isAllowedURL(URL(string: bad)!), bad)
        }
        XCTAssertNil(IOSUpdateManifest.parse(data: json(url: "https://evil.example/join/A")))
    }

    func testRequestUsesTheRelayBaseURL() {
        XCTAssertEqual(RelayHealthClient.updateManifestRequest(relayURL: "wss://max.bionicloud.net/agent")?.url?.absoluteString,
                       "https://max.bionicloud.net/updates/ios/manifest.json")
        XCTAssertEqual(RelayHealthClient.updateManifestRequest(relayURL: "ws://localhost:8787/agent")?.url?.absoluteString,
                       "http://localhost:8787/updates/ios/manifest.json")
        XCTAssertNil(RelayHealthClient.updateManifestRequest(relayURL: "not a url"))
    }

    func testChecksAreSixHoursApart() {
        var schedule = UpdateCheckSchedule()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertTrue(schedule.isDue(now: t0))
        schedule.record(t0)
        XCTAssertFalse(schedule.isDue(now: t0.addingTimeInterval(6 * 3600 - 1)))
        XCTAssertTrue(schedule.isDue(now: t0.addingTimeInterval(6 * 3600)))
    }
}
