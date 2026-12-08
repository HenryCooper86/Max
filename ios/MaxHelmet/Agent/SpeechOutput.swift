import AVFoundation

/// Where the session's speech goes: the system synthesizer in the app, a
/// recorder in tests (what was said, queued and cut).
protocol SpeechOutput: AnyObject {
    var isSpeaking: Bool { get }
    /// Queued behind whatever is being said.
    func speak(_ utterance: AVSpeechUtterance)
    /// Stops what is being said and drops what is queued.
    func stopAll()
}

extension AVSpeechSynthesizer: SpeechOutput {
    func stopAll() { stopSpeaking(at: .immediate) }
}
