import XCTest
@testable import MaxHelmet

final class UserMemoryDecodingTests: XCTestCase {
    func testDecodesItemsInOrderAndGroups() throws {
        let json = """
        {"ok":true,"memory":{"enabled":true,"updatedAt":5,"turnCount":3,"factCount":1,"summarized":false,"items":[
          {"id":"a","kind":"name","value":"Sam","said":"my name is Sam","at":9,"source":"said"},
          {"id":"b","kind":"place","label":"home","value":"1 Main St","said":"home is 1 Main St","at":8,"source":"learned"},
          {"id":"c","kind":"place","label":"gym","value":"Elm","said":"","at":7,"source":"said"},
          {"id":"d","kind":"person","label":"wife","value":"Alex","said":"x","at":6,"source":"said"},
          {"id":"e","kind":"preference","label":"music","value":"jazz","said":"x","at":5,"source":"said"},
          {"id":"f","kind":"fact","value":"has a dog","said":"x","at":4,"source":"said"},
          {"id":"g","kind":"strange","value":"future","said":"x","at":3,"source":"said"},
          {"kind":"fact","value":"no id","said":"","at":1,"source":"said"}
        ]}}
        """
        let memory = try XCTUnwrap(UserMemory.decode(Data(json.utf8)))
        XCTAssertEqual(memory.items.map(\.id), ["a", "b", "c", "d", "e", "f", "g"])
        XCTAssertEqual(memory.name.map(\.value), ["Sam"])
        XCTAssertEqual(memory.places.map(\.id), ["b", "c"])
        XCTAssertTrue(memory.items[1].learned)
        XCTAssertFalse(memory.items[0].learned)
        XCTAssertEqual(memory.people.count, 1)
        XCTAssertEqual(memory.preferences.count, 1)
        XCTAssertEqual(memory.other.map(\.id), ["f", "g"])
        XCTAssertEqual(memory.turnCount, 3)
    }

    func testOlderServerWithNoItemsDecodesAsEmpty() throws {
        let json = #"{"ok":true,"memory":{"enabled":true,"turnCount":2,"factCount":1,"summarized":true}}"#
        let memory = try XCTUnwrap(UserMemory.decode(Data(json.utf8)))
        XCTAssertEqual(memory.items, [])
        XCTAssertEqual(memory.factCount, 1)
    }

    func testRefusedOrBrokenBodyDoesNotDecode() {
        XCTAssertNil(UserMemory.decode(Data(#"{"ok":false}"#.utf8)))
        XCTAssertNil(UserMemory.decode(Data("nope".utf8)))
    }

    func testStatusMapping() {
        XCTAssertEqual(RelayUserMemory.failure(nil), .unreachable)
        XCTAssertEqual(RelayUserMemory.failure(401), .signedOut)
        XCTAssertEqual(RelayUserMemory.failure(500), .failed)
        XCTAssertNil(RelayUserMemory.failure(200))
    }
}

private final class FakeMemory: UserMemoryServing {
    var memory: UserMemory
    var removeResult: Result<Void, UserMemoryFailure> = .success(())
    var removed: [String] = []
    var clearedAll = false
    init(_ memory: UserMemory) { self.memory = memory }
    func fetch() async -> Result<UserMemory, UserMemoryFailure> { .success(memory) }
    func remove(id: String) async -> Result<Void, UserMemoryFailure> {
        removed.append(id)
        return removeResult
    }
    func removeAll() async -> Result<Void, UserMemoryFailure> {
        clearedAll = true
        return removeResult
    }
}

@MainActor
final class UserMemoryViewModelTests: XCTestCase {
    private func item(_ id: String) -> UserMemory.Item {
        UserMemory.Item(id: id, kind: .fact, label: nil, value: id, said: "", at: 0, learned: false)
    }

    private func make(_ ids: [String]) -> (UserMemoryViewModel, FakeMemory) {
        let fake = FakeMemory(UserMemory(enabled: true, turnCount: 0, factCount: ids.count, items: ids.map(item)))
        let model = UserMemoryViewModel()
        model.use(fake)
        return (model, fake)
    }

    func testRefreshLoadsTheList() async {
        let (model, _) = make(["a", "b"])
        await model.refresh()
        XCTAssertEqual(model.phase, .loaded)
        XCTAssertEqual(model.memory?.items.map(\.id), ["a", "b"])
    }

    func testDeleteRemovesTheItemOnSuccess() async {
        let (model, fake) = make(["a", "b"])
        await model.refresh()
        await model.delete(item("a"))
        XCTAssertEqual(fake.removed, ["a"])
        XCTAssertEqual(model.memory?.items.map(\.id), ["b"])
        XCTAssertNil(model.deleteError)
    }

    func testFailedDeleteKeepsTheItemAndSaysSo() async {
        let (model, fake) = make(["a"])
        await model.refresh()
        fake.removeResult = .failure(.unreachable)
        await model.delete(item("a"))
        XCTAssertEqual(model.memory?.items.map(\.id), ["a"])
        XCTAssertNotNil(model.deleteError)
    }

    func testForgetAllEmptiesTheList() async {
        let (model, fake) = make(["a", "b"])
        await model.refresh()
        await model.forgetAll()
        XCTAssertTrue(fake.clearedAll)
        XCTAssertEqual(model.memory?.items, [])
    }

    func testSigningOutDropsTheList() async {
        let (model, _) = make(["a"])
        await model.refresh()
        model.use(nil)
        XCTAssertNil(model.memory)
        XCTAssertEqual(model.phase, .idle)
    }
}
