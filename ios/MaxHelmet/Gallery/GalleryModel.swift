import Foundation

/// Observable bridge from `CaptureStore` to the gallery views. Keeps the views
/// thin: they read `captures` and call `export`/`delete`.
@MainActor
final class GalleryModel: ObservableObject {
    @Published private(set) var captures: [Capture] = []
    @Published private(set) var exporting: Set<String> = []
    @Published var exportError: String?

    private let store: CaptureStoring
    private let exporter: PhotoLibraryAdding

    /// Nonisolated so a non-`@MainActor` owner (MainViewModel) can build it in a
    /// stored/lazy property. It only captures the two collaborators — both
    /// `Sendable`, so these references may cross to the main actor — and all
    /// mutation of the published state stays main-actor-isolated.
    nonisolated init(store: CaptureStoring, exporter: PhotoLibraryAdding) {
        self.store = store
        self.exporter = exporter
    }

    func refresh() {
        captures = store.captures()
    }

    /// What the viewer's export control shows for a capture, read live from
    /// the list: a viewer opened before the export holds an old copy of the
    /// capture, whose `exported` flag never changes.
    enum ExportState: Equatable {
        case available
        case exporting
        case exported
    }

    func exportState(of id: String) -> ExportState {
        if exporting.contains(id) { return .exporting }
        return captures.first { $0.id == id }?.exported == true ? .exported : .available
    }

    /// Adds the capture to Photos once: one already exported, or on its way,
    /// is not added a second time.
    func export(_ capture: Capture) async {
        guard exportState(of: capture.id) == .available else { return }
        exporting.insert(capture.id)
        defer { exporting.remove(capture.id) }
        let ok = await exporter.add(fileURL: store.fileURL(for: capture), isVideo: capture.type == .video)
        if ok {
            store.markExported(capture.id)
            refresh()
        } else {
            exportError = L("gallery.exportError")
        }
    }

    func delete(_ capture: Capture) {
        store.delete(capture.id)
        refresh()
    }

    func fileURL(for capture: Capture) -> URL { store.fileURL(for: capture) }
    func thumbnailURL(for capture: Capture) -> URL { store.thumbnailURL(for: capture) }
}
