import Foundation

/// The "What Max knows about you" section: loads the list, deletes one item
/// or everything, and keeps what the screen shows in step with the relay.
@MainActor
final class UserMemoryViewModel: ObservableObject {
    enum Phase: Equatable {
        case idle
        case loading
        case loaded
        case failed(String)
    }

    @Published private(set) var memory: UserMemory?
    @Published private(set) var phase: Phase = .idle
    /// Set when a delete did not go through; the list is left as it was.
    @Published private(set) var deleteError: String?

    private var service: UserMemoryServing?

    /// Points the model at the signed-in account's relay, or at nothing when
    /// signed out (the list is then dropped, never shown for someone else).
    func use(_ service: UserMemoryServing?) {
        self.service = service
        if service == nil {
            memory = nil
            phase = .idle
            deleteError = nil
        }
    }

    func refresh() async {
        guard let service else { return }
        if memory == nil { phase = .loading }
        switch await service.fetch() {
        case let .success(value):
            memory = value
            phase = .loaded
        case let .failure(failure):
            // A list already on screen stays; only an empty screen shows the error.
            if memory == nil { phase = .failed(Self.message(failure)) }
        }
    }

    func delete(_ item: UserMemory.Item) async {
        guard let service, var current = memory else { return }
        deleteError = nil
        switch await service.remove(id: item.id) {
        case .success:
            current.items.removeAll { $0.id == item.id }
            memory = current
        case let .failure(failure):
            deleteError = Self.message(failure)
        }
    }

    func forgetAll() async {
        guard let service, var current = memory else { return }
        deleteError = nil
        switch await service.removeAll() {
        case .success:
            current.items = []
            current.factCount = 0
            memory = current
        case let .failure(failure):
            deleteError = Self.message(failure)
        }
    }

    static func message(_ failure: UserMemoryFailure) -> String {
        switch failure {
        case .unreachable: return L("mem.err.unreachable")
        case .signedOut: return L("mem.err.signedOut")
        case .failed: return L("mem.err.failed")
        }
    }
}
