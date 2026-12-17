import AVFoundation
import Foundation

/// Reading a chat reply aloud in Max's own live voice: the relay turns the text into speech
/// (`POST /auth/speech`, a 24 kHz mono WAV) and the app plays what comes back.

/// The relay a reply is read from: the app's own address, credential and certificate rule.
struct ReadAloudRelay: Equatable {
    var url: String
    var authToken: String
    var allowSelfSignedTls: Bool
}

enum ReadAloudFailure: Error, Equatable {
    /// 503: Max's voice is not offered on this relay.
    case unavailable
    /// Anything else: not signed in, too many, synthesis failed, no network, or audio that does not play.
    case failed
}

/// Starts a request and calls back once, on the main thread; the returned closure cancels it.
typealias ReadAloudFetch = (URLRequest, @escaping (Result<Data, ReadAloudFailure>) -> Void) -> () -> Void

/// Plays one fetched reply. `finished` is called once when it ends on its own, never after `stop`.
protocol ReadAloudPlaying: AnyObject {
    func play(_ data: Data, finished: @escaping () -> Void) -> Bool
    func stop()
}

enum ReadAloudHTTP {
    /// POST {relay}/auth/speech with the credential in the Authorization header.
    static func request(relay: ReadAloudRelay, text: String, voiceGender: VoiceGender?) -> URLRequest? {
        guard let base = AuthClient.authBaseURL(fromRelay: relay.url),
              let (_, token) = RelayCredential.split(relayURL: relay.url, appToken: relay.authToken) else { return nil }
        var body: [String: String] = ["text": text]
        if let voiceGender { body["voiceGender"] = voiceGender.wire }
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return nil }
        var request = URLRequest(url: base.appendingPathComponent("auth/speech"))
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = data
        RelayCredential.authorize(&request, token: token)
        return request
    }

    static func result(data: Data?, response: URLResponse?) -> Result<Data, ReadAloudFailure> {
        guard let http = response as? HTTPURLResponse else { return .failure(.failed) }
        if http.statusCode == 503 { return .failure(.unavailable) }
        guard http.statusCode == 200, let data, !data.isEmpty else { return .failure(.failed) }
        return .success(data)
    }

    static func fetch(on session: URLSession) -> ReadAloudFetch {
        { request, completion in
            let task = session.dataTask(with: request) { data, response, _ in
                let outcome = result(data: data, response: response)
                DispatchQueue.main.async { completion(outcome) }
            }
            task.resume()
            return { task.cancel() }
        }
    }
}

/// The device's player for a fetched reply.
final class AudioReadAloudPlayer: NSObject, ReadAloudPlaying, AVAudioPlayerDelegate {
    private var player: AVAudioPlayer?
    private var finished: (() -> Void)?

    func play(_ data: Data, finished: @escaping () -> Void) -> Bool {
        stop()
        guard let player = try? AVAudioPlayer(data: data) else { return false }
        player.delegate = self
        self.player = player
        self.finished = finished
        guard player.play() else {
            stop()
            return false
        }
        return true
    }

    func stop() {
        player?.delegate = nil
        player?.stop()
        player = nil
        finished = nil
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        guard player === self.player else { return }
        let done = finished
        self.player = nil
        finished = nil
        DispatchQueue.main.async { done?() }
    }
}
