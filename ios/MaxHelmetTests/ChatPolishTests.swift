import XCTest
import UIKit
@testable import MaxHelmet

// Chat card: day separators, the draft counter, suggestions and the draft that outlives the card.

final class ChatPolishTests: XCTestCase {
    private var calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        return calendar
    }()

    private func date(_ y: Int, _ m: Int, _ d: Int, _ h: Int = 12, _ min: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min))!
    }

    func testAReplyIsCopiedWholeAndAsItIs() {
        // A pasteboard of the test's own: the simulator shares the general one with the Mac.
        let pasteboard = UIPasteboard.withUniqueName()
        defer { UIPasteboard.remove(withName: pasteboard.name) }
        let reply = "见 https://example.com/a，然后继续。\n\n1. First line\n2. Second line"
        copyChatText("an earlier reply", to: pasteboard)
        copyChatText(reply, to: pasteboard)
        XCTAssertEqual(pasteboard.string, reply)
        XCTAssertEqual(pasteboard.numberOfItems, 1)
        XCTAssertEqual(L("chat.copy", in: .en), "Copy this message")
        XCTAssertEqual(L("chat.copied", in: .zh), "已复制")
    }

    func testSameDayGetsOneSeparatorOrNone() {
        let now = date(2026, 12, 19, 15)
        let result = chatDaySeparators([date(2026, 12, 19, 9), date(2026, 12, 19, 10)], now: now, calendar: calendar)
        XCTAssertEqual(result, [nil, nil], "the first message is from today: no separator at all")
    }

    func testFirstMessageNotFromTodayGetsOne() {
        let now = date(2026, 12, 19)
        XCTAssertEqual(chatDaySeparators([date(2026, 12, 18, 23)], now: now, calendar: calendar), [.yesterday])
        let older = date(2026, 12, 17)
        XCTAssertEqual(chatDaySeparators([older], now: now, calendar: calendar), [.date(older)])
    }

    func testDayChangeAddsSeparatorLabelledRelativeToNow() {
        let now = date(2026, 12, 19, 8)
        let a = date(2026, 12, 17, 20), b = date(2026, 12, 18, 7), c = date(2026, 12, 19, 7)
        XCTAssertEqual(chatDaySeparators([a, b, c], now: now, calendar: calendar), [.date(a), .yesterday, .today])
    }

    func testMidnightBoundary() {
        let now = date(2026, 12, 19, 0, 5)
        let late = date(2026, 12, 18, 23, 59), early = date(2026, 12, 19, 0, 0)
        XCTAssertEqual(chatDaySeparators([late, early], now: now, calendar: calendar), [.yesterday, .today])
        XCTAssertEqual(chatDaySeparators([date(2026, 12, 18, 0, 0), late], now: now, calendar: calendar), [.yesterday, nil])
    }

    func testLabels() {
        let now = date(2026, 12, 19)
        func label(_ day: ChatDay, _ language: AppLanguage) -> String { chatDayLabel(day, now: now, calendar: calendar, language: language) }
        XCTAssertEqual(label(.today, .en), "Today")
        XCTAssertEqual(label(.today, .zh), "今天")
        XCTAssertEqual(label(.yesterday, .en), "Yesterday")
        XCTAssertEqual(label(.yesterday, .zh), "昨天")
        XCTAssertEqual(label(.date(date(2026, 12, 17)), .en), "Dec 17")
        XCTAssertEqual(label(.date(date(2026, 12, 17)), .zh), "12月17日")
        XCTAssertEqual(label(.date(date(2025, 12, 17)), .en), "Dec 17, 2025")
        XCTAssertEqual(label(.date(date(2025, 12, 17)), .zh), "2025年12月17日")
    }

    func testCounterAppearsAtNinetyPercent() {
        XCTAssertFalse(textInputCounterVisible(units: 1799))
        XCTAssertTrue(textInputCounterVisible(units: 1800))
        XCTAssertTrue(textInputCounterVisible(units: textInputMaxUTF16Units))
        // An emoji is two units, as the clamp counts it.
        XCTAssertEqual(String(repeating: "😀", count: 900).utf16.count, 1800)
    }

    func testSuggestions() {
        XCTAssertEqual(chatSuggestionKeys(helmet: true).count, 3)
        XCTAssertEqual(chatSuggestionKeys(helmet: false), ["chat.suggest.what", "chat.suggest.about"])
        for key in chatSuggestionKeys(helmet: true) + chatSuggestionKeys(helmet: false) {
            XCTAssertNotEqual(Loc.string(key, .en), key)
            XCTAssertNotEqual(Loc.string(key, .zh), key)
        }
        XCTAssertTrue(chatSuggestionsAvailable(composer: .textChat, locked: false, gateClosed: false))
        XCTAssertTrue(chatSuggestionsAvailable(composer: .voiceSession, locked: false, gateClosed: false))
        XCTAssertFalse(chatSuggestionsAvailable(composer: .disabled(.noTextChat), locked: false, gateClosed: false))
        XCTAssertFalse(chatSuggestionsAvailable(composer: .textChat, locked: true, gateClosed: false))
        XCTAssertFalse(chatSuggestionsAvailable(composer: .textChat, locked: false, gateClosed: true))
    }
}
