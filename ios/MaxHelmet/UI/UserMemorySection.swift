import SwiftUI

/// Settings → "What Max knows about you". Shown only when signed in.
struct UserMemorySection: View {
    @ObservedObject var viewModel: MainViewModel
    @StateObject private var model = UserMemoryViewModel()
    @State private var itemToForget: UserMemory.Item?
    @State private var confirmForgetAll = false

    var body: some View {
        VStack(alignment: .leading, spacing: Visor.Space.s6) {
            if let memory = model.memory {
                if memory.items.isEmpty {
                    VisorGroup(title: L("mem.title"), footer: L("mem.empty.hint")) {
                        VisorRow(title: L("mem.empty"), divider: false)
                    }
                } else {
                    VisorGroup(title: L("mem.title")) {
                        VisorRow(
                            title: L("mem.count", ("n", String(memory.items.count))),
                            divider: false
                        ) {
                            Button(L("mem.forgetAll")) { confirmForgetAll = true }
                                .buttonStyle(.visor(.destructive, fullWidth: false))
                                .accessibilityIdentifier("memoryForgetAll")
                        }
                    }
                    group(L("mem.name"), memory.name)
                    group(L("mem.places"), memory.places)
                    group(L("mem.people"), memory.people)
                    group(L("mem.preferences"), memory.preferences)
                    group(L("mem.other"), memory.other)
                }
                if let error = model.deleteError {
                    Text(error).visorFont(.caption).foregroundStyle(Visor.danger)
                        .padding(.horizontal, Visor.Space.s4)
                }
            } else {
                VisorGroup(title: L("mem.title")) {
                    switch model.phase {
                    case let .failed(message):
                        VisorRow(title: message, titleColor: Visor.danger, divider: true)
                        Button(L("mem.retry")) { Task { await model.refresh() } }
                            .buttonStyle(.visor(.primary))
                            .padding(Visor.Space.s3)
                    default:
                        VisorRow(title: L("mem.loading"), divider: false)
                    }
                }
            }
        }
        .task(id: serviceKey) {
            model.use(service)
            await model.refresh()
        }
        .gatedConfirmationDialog(
            L("mem.forget.title"),
            isPresented: Binding(get: { itemToForget != nil }, set: { if !$0 { itemToForget = nil } }),
            titleVisibility: .visible
        ) {
            Button(L("mem.forget"), role: .destructive) {
                if let item = itemToForget { Task { await model.delete(item) } }
                itemToForget = nil
            }
            Button(L("mem.cancel"), role: .cancel) { itemToForget = nil }
        } message: {
            Text(itemToForget.map { $0.value } ?? "")
        }
        .gatedConfirmationDialog(
            L("mem.forgetAll.title"),
            isPresented: $confirmForgetAll,
            titleVisibility: .visible
        ) {
            Button(L("mem.forgetAll"), role: .destructive) { Task { await model.forgetAll() } }
            Button(L("mem.cancel"), role: .cancel) {}
        } message: {
            Text(L("mem.forgetAll.note"))
        }
    }

    private var service: UserMemoryServing? {
        guard viewModel.isLoggedIn else { return nil }
        return RelayUserMemory(
            relayURL: viewModel.relayURL, token: viewModel.effectiveToken,
            allowSelfSigned: viewModel.allowSelfSigned
        )
    }

    /// Reload when the account or the relay changes.
    private var serviceKey: String { "\(viewModel.relayURL)|\(viewModel.effectiveToken)" }

    @ViewBuilder
    private func group(_ title: String, _ items: [UserMemory.Item]) -> some View {
        if !items.isEmpty {
            VisorGroup(title: title) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    row(item, divider: index < items.count - 1)
                }
            }
        }
    }

    private func row(_ item: UserMemory.Item, divider: Bool) -> some View {
        VisorRow(divider: divider) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: Visor.Space.s2) {
                    Text(item.value).visorFont(.subhead).foregroundStyle(Visor.text)
                    if item.learned {
                        Text(L("mem.learned"))
                            .visorFont(.caption)
                            .foregroundStyle(Visor.textSecondary)
                            .padding(.horizontal, 6)
                            .overlay(Capsule().strokeBorder(Visor.line, lineWidth: Visor.hairline))
                    }
                }
                if let label = Self.labelText(item) {
                    Text(label).visorFont(.caption).foregroundStyle(Visor.textSecondary)
                }
                if !item.said.isEmpty {
                    Text("“\(item.said)”")
                        .visorFont(.caption)
                        .foregroundStyle(Visor.textTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: Visor.Space.s2)
            Button { itemToForget = item } label: {
                Image(systemName: "trash").foregroundStyle(Visor.danger)
            }
            .frame(minWidth: Visor.hit, minHeight: Visor.hit)
            .accessibilityLabel(L("mem.forget"))
        }
    }

    /// A place or person's label ("home", "wife"), in the app's language for the two the server fixes.
    static func labelText(_ item: UserMemory.Item) -> String? {
        guard let label = item.label else { return nil }
        if item.kind == .place {
            switch label.lowercased() {
            case "home": return L("mem.home")
            case "work": return L("mem.work")
            default: break
            }
        }
        return label
    }
}
