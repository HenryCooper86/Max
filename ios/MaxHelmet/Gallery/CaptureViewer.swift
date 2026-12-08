import AVKit
import SwiftUI
import UIKit

/// What a viewer shows, loaded once for the life of the viewer: a state
/// change (tapping Export, the delete dialog) re-runs the view's body, and a
/// player built there restarted the clip each time. The photo is decoded off
/// the main thread.
@MainActor
final class CaptureMedia: ObservableObject {
    enum Content {
        case loading
        case video(AVPlayer)
        case photo(UIImage)
        case unreadable
    }

    @Published private(set) var content: Content = .loading
    private let url: URL
    private let isVideo: Bool

    init(url: URL, isVideo: Bool) {
        self.url = url
        self.isVideo = isVideo
    }

    /// The photo decoded ahead of display. When that preparation fails the
    /// file is still readable, so the image is shown as it is.
    nonisolated static func forDisplay(
        _ image: UIImage?,
        prepare: (UIImage) -> UIImage? = { $0.preparingForDisplay() }
    ) -> UIImage? {
        guard let image else { return nil }
        return prepare(image) ?? image
    }

    /// Loads the media the first time; later calls keep what is there.
    func load() async {
        guard case .loading = content else { return }
        if isVideo {
            content = .video(AVPlayer(url: url))
            return
        }
        let path = url.path
        let image = await Task.detached(priority: .userInitiated) {
            Self.forDisplay(UIImage(contentsOfFile: path))
        }.value
        guard case .loading = content else { return }
        content = image.map(Content.photo) ?? .unreadable
    }
}

/// Full-screen viewer: the photo fitted to the screen or a video player, with
/// export and delete for this one capture.
struct CaptureViewer: View {
    let capture: Capture
    @ObservedObject var model: GalleryModel
    @StateObject private var media: CaptureMedia
    @Environment(\.dismiss) private var dismiss

    @State private var confirmingDelete = false

    init(capture: Capture, model: GalleryModel) {
        self.capture = capture
        _model = ObservedObject(wrappedValue: model)
        _media = StateObject(wrappedValue: CaptureMedia(url: model.fileURL(for: capture), isVideo: capture.type == .video))
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Visor.bg.ignoresSafeArea()
                switch media.content {
                case .loading:
                    ProgressView()
                case let .video(player):
                    VideoPlayer(player: player)
                case let .photo(image):
                    Image(uiImage: image).resizable().scaledToFit()
                case .unreadable:
                    Text(L("viewer.cannotOpen")).visorFont(.subhead).foregroundStyle(Visor.textSecondary)
                }
            }
            .task { await media.load() }
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Visor.bg, for: .bottomBar)
            .toolbarBackground(.visible, for: .bottomBar)
            .toolbar {
                ToolbarItem(placement: .bottomBar) {
                    switch model.exportState(of: capture.id) {
                    case .exporting:
                        ProgressView()
                    case .exported:
                        Label(L("gallery.exported"), systemImage: "checkmark.circle.fill")
                            .foregroundStyle(Visor.ok)
                    case .available:
                        Button { Task { await model.export(capture) } } label: {
                            Label(L("viewer.export"), systemImage: "square.and.arrow.up")
                        }
                    }
                }
                ToolbarItem(placement: .bottomBar) {
                    Button(role: .destructive) { confirmingDelete = true } label: {
                        Label(L("viewer.delete"), systemImage: "trash")
                    }
                }
            }
            .gatedConfirmationDialog(L("viewer.deleteTitle"), isPresented: $confirmingDelete, titleVisibility: .visible) {
                Button(L("viewer.delete"), role: .destructive) {
                    model.delete(capture)
                    dismiss()
                }
                Button(L("common.cancel"), role: .cancel) {}
            }
        }
        .tint(Visor.accent)
        .presentationBackground(Visor.bg)
        .presentationCornerRadius(Visor.Radius.sheet)
    }
}
