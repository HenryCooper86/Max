import Foundation

/// Owns pending actions and reply delivery for one relay session.
@MainActor
final class DeviceCommandSession {
    private var generation = 0
    private var tasks: [String: Task<Void, Never>] = [:]
    private var commandIds: [String] = []
    /// Each command still being carried out, and where its result goes.
    private var running: [String: (action: DeviceAction, send: (String) -> Void)] = [:]

    func invalidate() {
        generation += 1
        tasks.values.forEach { $0.cancel() }
        tasks.removeAll()
        // Every command still being carried out is answered once, now (the
        // relay wants exactly one result per command); its late completion
        // sends nothing.
        for (commandId, command) in running {
            command.send(buildDeviceResult(commandId: commandId, result: .failed("action.cancelled")))
        }
        running.removeAll()
        commandIds.removeAll()
    }

    /// Abandons every command still being carried out that `refusal` answers:
    /// its result goes now, and its late completion sends and does nothing.
    func abandon(where refusal: (DeviceAction) -> DeviceActionResult?) {
        for (commandId, command) in running {
            guard let result = refusal(command.action) else { continue }
            tasks.removeValue(forKey: commandId)?.cancel()
            running.removeValue(forKey: commandId)
            command.send(buildDeviceResult(commandId: commandId, result: result))
        }
    }

    var runningCountForTesting: Int { running.count }

    func submit(_ command: DeviceCommand,
                perform: @escaping @MainActor (DeviceCommand) async -> DeviceActionResult,
                send: @escaping (String) -> Void) {
        guard !command.commandId.isEmpty, !commandIds.contains(command.commandId) else { return }
        commandIds.append(command.commandId)
        if commandIds.count > 512 { commandIds.removeFirst() }
        let owner = generation
        running[command.commandId] = (command.action, send)
        tasks[command.commandId] = Task { [weak self] in
            guard let self, owner == self.generation, !Task.isCancelled else { return }
            let result = await perform(command)
            guard owner == self.generation, !Task.isCancelled else { return }
            self.tasks.removeValue(forKey: command.commandId)
            self.running.removeValue(forKey: command.commandId)
            send(buildDeviceResult(commandId: command.commandId, result: result))
        }
    }
}
