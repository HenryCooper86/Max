import XCTest
@testable import MaxHelmet

private final class FakeOpener: URLOpening, @unchecked Sendable {
    var opened: [URL] = []
    var result = true
    func open(_ url: URL) async -> Bool {
        opened.append(url)
        return result
    }
}

private final class FakeResolver: ContactResolving, @unchecked Sendable {
    var number: String? = "13800000000"
    var authorized = true
    func authorization() -> ContactAuthorization { authorized ? .authorized : .denied }; func requestAccess() async -> Bool { authorized }
    func number(matching name: String) async -> String? { number }
}

final class CallDialerTests: XCTestCase {

    func testDialableNumberKeepsOnlyAsciiDigitsAndALeadingPlus() {
        XCTAssertEqual(CallDialer.dialableNumber("138 0013 8000"), "13800138000")
        XCTAssertEqual(CallDialer.dialableNumber("+86 138-0013-8000"), "+8613800138000")
        XCTAssertEqual(CallDialer.dialableNumber("1+2"), "12")
        XCTAssertNil(CallDialer.dialableNumber("①②③"))
        XCTAssertNil(CallDialer.dialableNumber("张三"))
        XCTAssertNil(CallDialer.dialableNumber(""))
    }

    func testDialsANumberWrittenWithSpaces() async {
        let opener = FakeOpener()
        let handler = CallDialer(opener: opener, resolver: FakeResolver())
        let result = await handler.perform(.callDial(name: nil, number: "138 0013 8000"))
        XCTAssertEqual(result, .ok)
        XCTAssertEqual(opener.opened.first?.absoluteString, "tel://13800138000")
    }

    func testDialsAnEmergencyNumberWithoutTouchingContacts() async {
        let opener = FakeOpener()
        let resolver = FakeResolver()
        resolver.authorized = false
        let handler = CallDialer(opener: opener, resolver: resolver, region: { "CN" })

        let result = await handler.perform(.callDial(name: nil, number: "120"))

        XCTAssertEqual(result, .ok)
        XCTAssertEqual(opener.opened.first?.absoluteString, "tel://120")
    }

    func testTheRelaysEmergencyNumbersBecomeTheLocalOneAbroad() async {
        let cases: [(region: String?, asked: String, dialled: String)] = [
            ("US", "120", "911"), ("US", "110", "911"), ("GB", "122", "999"), ("DE", "120", "112"),
            ("CN", "110", "110"), (nil, "122", "122"),
            // The rider's own numbers are never rewritten.
            ("US", "13800138000", "13800138000"), ("US", "+1 120", "+1120"), ("US", "1200", "1200")
        ]
        for (region, asked, dialled) in cases {
            let opener = FakeOpener()
            let handler = CallDialer(opener: opener, resolver: FakeResolver(), region: { region })
            _ = await handler.perform(.callDial(name: nil, number: asked))
            XCTAssertEqual(opener.opened.first?.absoluteString, "tel://\(dialled)", "\(region ?? "unknown") \(asked)")
        }
    }

    func testAContactWhoseNumberLooksLikeAnEmergencyNumberIsDialledAsItIs() async {
        let opener = FakeOpener()
        let resolver = FakeResolver()
        resolver.number = "120"
        let handler = CallDialer(opener: opener, resolver: resolver, region: { "US" })
        _ = await handler.perform(.callDial(name: "医院", number: nil))
        XCTAssertEqual(opener.opened.first?.absoluteString, "tel://120")
    }

    func testResolvesANameThenDials() async {
        let opener = FakeOpener()
        let handler = CallDialer(opener: opener, resolver: FakeResolver())

        let result = await handler.perform(.callDial(name: "老王", number: nil))

        XCTAssertEqual(result, .ok)
        XCTAssertEqual(opener.opened.first?.absoluteString, "tel://13800000000")
    }

    func testGoesByTheNameWhenTheNumberHasNothingInIt() async {
        for empty in ["", "  "] {
            let opener = FakeOpener()
            let handler = CallDialer(opener: opener, resolver: FakeResolver())

            let result = await handler.perform(.callDial(name: "老王", number: empty))

            XCTAssertEqual(result, .ok)
            XCTAssertEqual(opener.opened.first?.absoluteString, "tel://13800000000")
        }
    }

    func testReportsMissingContactsPermission() async {
        let resolver = FakeResolver()
        resolver.authorized = false
        let handler = CallDialer(opener: FakeOpener(), resolver: resolver)

        let result = await handler.perform(.callDial(name: "老王", number: nil))

        XCTAssertEqual(result.status, .denied)
        XCTAssertEqual(result.reason, "permission.contacts")
    }

    func testReportsAnUnknownContact() async {
        let resolver = FakeResolver()
        resolver.number = nil
        let handler = CallDialer(opener: FakeOpener(), resolver: resolver)

        let result = await handler.perform(.callDial(name: "查无此人", number: nil))

        XCTAssertEqual(result.reason, "contact.notFound")
    }

    func testReportsAFailedOpen() async {
        let opener = FakeOpener()
        opener.result = false
        let handler = CallDialer(opener: opener, resolver: FakeResolver())

        let result = await handler.perform(.callDial(name: "老王", number: nil))

        XCTAssertEqual(result.status, .failed)
        XCTAssertEqual(result.reason, "dial.failed")
    }

    func testNormalizesSpokenNamesForMatching() {
        XCTAssertEqual(normalizeContactName("老王，"), "老王")
        XCTAssertEqual(normalizeContactName("  Wang  "), "wang")
        XCTAssertEqual(normalizeContactName("Ｗａｎｇ"), "wang")
    }
}
