import UIKit
import XCTest
@testable import MaxHelmet

private final class FakeStore: CaptureStoring, @unchecked Sendable {
    var items: [Capture]
    var exportedIds: [String] = []
    var deletedIds: [String] = []
    init(_ items: [Capture]) { self.items = items }
    func hasSpace() -> Bool { true }
    func captures() -> [Capture] { items.sorted { $0.createdAt > $1.createdAt } }
    func newVideoURL() -> URL { URL(fileURLWithPath: "/tmp/x.mov") }
    func addPhoto(_ data: Data) throws -> Capture { fatalError() }
    func indexVideo(at url: URL) async throws -> Capture { fatalError() }
    func markExported(_ id: String) {
        exportedIds.append(id)
        if let i = items.firstIndex(where: { $0.id == id }) { items[i].exported = true }
    }
    func delete(_ id: String) {
        deletedIds.append(id)
        items.removeAll { $0.id == id }
    }
    func fileURL(for capture: Capture) -> URL { URL(fileURLWithPath: "/tmp/\(capture.filename)") }
    func thumbnailURL(for capture: Capture) -> URL { URL(fileURLWithPath: "/tmp/\(capture.thumbnailName)") }
}

private final class FakeExporter: PhotoLibraryAdding, @unchecked Sendable {
    var succeed = true
    var added = 0
    func add(fileURL: URL, isVideo: Bool) async -> Bool {
        added += 1
        return succeed
    }
}

/// Holds the export open until the test answers it.
private final class GatedExporter: PhotoLibraryAdding, @unchecked Sendable {
    var added = 0
    @MainActor var waiting: CheckedContinuation<Bool, Never>?
    func add(fileURL: URL, isVideo: Bool) async -> Bool {
        added += 1
        return await withCheckedContinuation { continuation in
            Task { @MainActor in self.waiting = continuation }
        }
    }
}

private func photo(_ id: String, at t: Double) -> Capture {
    Capture(id: id, type: .photo, filename: "\(id).heic", createdAt: t, durationSec: nil, exported: false, thumbnailName: "\(id).jpg")
}

@MainActor
final class GalleryModelTests: XCTestCase {

    func testLoadsNewestFirst() {
        let model = GalleryModel(store: FakeStore([photo("a", at: 1), photo("b", at: 2)]), exporter: FakeExporter())
        model.refresh()
        XCTAssertEqual(model.captures.map(\.id), ["b", "a"])
    }

    func testExportMarksExported() async {
        let store = FakeStore([photo("a", at: 1)])
        let model = GalleryModel(store: store, exporter: FakeExporter())
        model.refresh()

        await model.export(store.captures()[0])

        XCTAssertEqual(store.exportedIds, ["a"])
        XCTAssertEqual(model.captures.first?.exported, true)
        XCTAssertNil(model.exportError)
    }

    func testExportFailureSurfacesAnErrorAndDoesNotMark() async {
        let store = FakeStore([photo("a", at: 1)])
        let exporter = FakeExporter(); exporter.succeed = false
        let model = GalleryModel(store: store, exporter: exporter)
        model.refresh()

        await model.export(store.captures()[0])

        XCTAssertTrue(store.exportedIds.isEmpty)
        XCTAssertNotNil(model.exportError)
    }

    func testDeleteRemovesFromStoreAndList() {
        let store = FakeStore([photo("a", at: 1)])
        let model = GalleryModel(store: store, exporter: FakeExporter())
        model.refresh()

        model.delete(store.captures()[0])

        XCTAssertEqual(store.deletedIds, ["a"])
        XCTAssertTrue(model.captures.isEmpty)
    }

    func testAViewerOpenedBeforeTheExportSeesItAndCannotAddItTwice() async {
        let store = FakeStore([photo("a", at: 1)])
        let exporter = FakeExporter()
        let model = GalleryModel(store: store, exporter: exporter)
        model.refresh()
        // The viewer keeps the copy it was opened with.
        let opened = model.captures[0]
        XCTAssertEqual(model.exportState(of: opened.id), .available)

        await model.export(opened)
        XCTAssertFalse(opened.exported, "the viewer's own copy never changes")
        XCTAssertEqual(model.exportState(of: opened.id), .exported, "so the viewer asks the model by id")

        await model.export(opened)
        XCTAssertEqual(exporter.added, 1, "a second tap must not add a duplicate to Photos")
    }

    func testAnExportUnderWayIsShownAndNotStartedAgain() async throws {
        let store = FakeStore([photo("a", at: 1)])
        let exporter = GatedExporter()
        let model = GalleryModel(store: store, exporter: exporter)
        model.refresh()
        let first = Task { await model.export(store.captures()[0]) }
        try await waitUntil("the export to start") { exporter.waiting != nil }
        XCTAssertEqual(model.exportState(of: "a"), .exporting)
        await model.export(store.captures()[0])
        exporter.waiting?.resume(returning: true)
        await first.value
        XCTAssertEqual(exporter.added, 1)
        XCTAssertEqual(model.exportState(of: "a"), .exported)
    }
}

@MainActor
final class CaptureMediaTests: XCTestCase {
    func testAPhotoThatCannotBePreparedIsShownAsItIs() {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 4, height: 4)).image { _ in }
        XCTAssertTrue(CaptureMedia.forDisplay(image, prepare: { _ in nil }) === image, "readable, so not \"cannot open\"")
        XCTAssertNil(CaptureMedia.forDisplay(nil))
    }

    func testTheVideoPlayerIsMadeOnceForTheViewer() async {
        let media = CaptureMedia(url: URL(fileURLWithPath: "/tmp/clip.mov"), isVideo: true)
        await media.load()
        guard case let .video(first) = media.content else { return XCTFail("expected a player") }
        await media.load()
        guard case let .video(second) = media.content else { return XCTFail("expected a player") }
        XCTAssertTrue(first === second, "a re-render must not replace the player and restart the clip")
    }

    func testAPhotoIsDecodedOnceAndAMissingOneIsUnreadable() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: url) }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let jpeg = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30), format: format).image { context in
            UIColor.systemGreen.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 30))
        }.jpegData(compressionQuality: 0.9)!
        try jpeg.write(to: url)

        let media = CaptureMedia(url: url, isVideo: false)
        await media.load()
        guard case let .photo(first) = media.content else { return XCTFail("expected the photo") }
        await media.load()
        guard case let .photo(second) = media.content else { return XCTFail("expected the photo") }
        XCTAssertTrue(first === second)

        let missing = CaptureMedia(url: URL(fileURLWithPath: "/nonexistent.jpg"), isVideo: false)
        await missing.load()
        guard case .unreadable = missing.content else { return XCTFail("a missing file is unreadable") }
    }
}
