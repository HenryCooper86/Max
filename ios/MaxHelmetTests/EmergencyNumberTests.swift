import XCTest
@testable import MaxHelmet

final class EmergencyNumberTests: XCTestCase {
    func testTheTableByRegion() {
        let table: [String: String] = [
            "CN": "120",
            "US": "911", "CA": "911", "MX": "911", "PH": "911",
            "GB": "999", "HK": "999", "MO": "999", "MY": "999",
            "SG": "995", "AU": "000", "NZ": "111",
            "JP": "119", "KR": "119", "TW": "119",
            "DE": "112", "FR": "112", "IN": "112", "BR": "112"
        ]
        for (region, number) in table {
            XCTAssertEqual(EmergencyNumber.number(forRegion: region), number, region)
        }
        XCTAssertEqual(EmergencyNumber.number(forRegion: "us"), "911", "case does not matter")
    }

    func testAnUnknownRegionKeepsTheNumberTheAppAlwaysUsed() {
        XCTAssertEqual(EmergencyNumber.number(forRegion: nil), "120")
        XCTAssertEqual(EmergencyNumber.number(forRegion: ""), "120")
        XCTAssertEqual(EmergencyNumber.number(forRegion: "419"), "120", "a UN M.49 area is not a country")
    }

    func testTheRegionComesFromAChinaTimeZoneThenTheLocale() {
        for zone in ["Asia/Shanghai", "Asia/Urumqi", "Asia/Chongqing", "Asia/Harbin", "Asia/Kashgar"] {
            XCTAssertEqual(EmergencyNumber.currentRegion(timeZoneIdentifier: zone, localeRegion: "US"), "CN", zone)
        }
        XCTAssertEqual(EmergencyNumber.currentRegion(timeZoneIdentifier: "America/New_York", localeRegion: "US"), "US")
        XCTAssertEqual(EmergencyNumber.currentRegion(timeZoneIdentifier: "Asia/Tokyo", localeRegion: "jp"), "JP")
        XCTAssertNil(EmergencyNumber.currentRegion(timeZoneIdentifier: "Asia/Tokyo", localeRegion: "CN"),
                     "a Chinese locale outside a China time zone says nothing about where the phone is")
        XCTAssertNil(EmergencyNumber.currentRegion(timeZoneIdentifier: "Europe/Berlin", localeRegion: nil))
        XCTAssertEqual(EmergencyNumber.number(forRegion: EmergencyNumber.currentRegion(timeZoneIdentifier: "Asia/Hong_Kong", localeRegion: "HK")), "999")
    }

    func testOnlyTheRelaysChineseEmergencyNumbersAreRewrittenAndOnlyOutsideChina() {
        for number in ["110", "120", "122"] {
            XCTAssertEqual(EmergencyNumber.numberToDial(forRelayNumber: number, region: "US"), "911")
            XCTAssertEqual(EmergencyNumber.numberToDial(forRelayNumber: number, region: "FR"), "112")
            XCTAssertEqual(EmergencyNumber.numberToDial(forRelayNumber: number, region: "CN"), number)
            XCTAssertEqual(EmergencyNumber.numberToDial(forRelayNumber: number, region: nil), number)
        }
        for own in ["119", "911", "13800138000", "+86120", "1200"] {
            XCTAssertEqual(EmergencyNumber.numberToDial(forRelayNumber: own, region: "US"), own)
        }
    }
}

final class CrashCallNumberTests: XCTestCase {
    func testTheStoredEmergencyTargetShowsTheLocalNumber() {
        XCTAssertEqual(crashCallNumber(target: EmergencyNumber.emergencyServicesTarget, contactNumber: "13800138000", emergency: "911"), "911")
        XCTAssertEqual(crashCallNumber(target: "120", contactNumber: "", emergency: "120"), "120")
    }

    func testTheContactIsCalledOnlyWhenChosenAndSaved() {
        XCTAssertEqual(crashCallNumber(target: "contact", contactNumber: " 138 0013 8000 ", emergency: "999"), "138 0013 8000")
        XCTAssertEqual(crashCallNumber(target: "contact", contactNumber: "  ", emergency: "999"), "999",
                       "no saved contact: the button still calls someone")
    }
}
