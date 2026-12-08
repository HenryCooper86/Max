import Foundation

/// Loopable two-tone siren rendered as 24 kHz PCM16 mono — the same format
/// PcmPlayer speaks, so the siren goes through the shared voice engine (on a
/// player node of its own) and echo cancellation keeps working.
enum SirenSource {
    static let sampleRate = 24_000.0
    static let highHz = 950.0
    static let lowHz = 700.0
    static let toneS = 0.5
    /// One loop of the siren; SirenPlayer queues one loop per loop length.
    static let loopS = 2.0

    static func makePcm(durationS: Double = SirenSource.loopS) -> Data {
        let total = Int(durationS * sampleRate)
        var data = Data(capacity: total * 2)
        for i in 0..<total {
            let t = Double(i) / sampleRate
            let hz = Int(t / toneS) % 2 == 0 ? highHz : lowHz
            let value = Int16(0.85 * Double(Int16.max) * sin(2 * .pi * hz * t))
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        return data
    }
}

/// Owns the repeat loop; the injected closures do the actual audio I/O so
/// tests never touch AVAudioEngine. It keeps two loops queued, one playing and
/// one waiting, and tops the queue up from what is actually queued (`queued`)
/// rather than by counting timer fires: a fire skipped while the main thread
/// was busy is made up by the next one, so the siren never gaps, and the queue
/// never grows past two.
final class SirenPlayer {
    /// Loops kept queued: the one playing and the one behind it.
    static let queuedLoops = 2
    /// How often the queue is checked: far shorter than a loop, so a late
    /// check still finds the second loop playing.
    static let refillIntervalS = 0.5

    private let play: (Data) -> Void
    private let stopPlayback: () -> Void
    private let queued: () -> Int
    private var timer: Timer?
    private let pcm = SirenSource.makePcm()
    private(set) var running = false

    /// `queued` says how many loops are queued and not yet played through.
    init(play: @escaping (Data) -> Void, stop: @escaping () -> Void, queued: @escaping () -> Int) {
        self.play = play
        self.stopPlayback = stop
        self.queued = queued
    }

    func start() {
        guard !running else { return }
        running = true
        refill()
        // In the common run-loop modes: scrolling must not hold it up.
        let timer = Timer(timeInterval: Self.refillIntervalS, repeats: true) { [weak self] _ in
            self?.refill()
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    /// Queues as many loops as are missing.
    func refill() {
        guard running else { return }
        for _ in 0..<max(0, Self.queuedLoops - queued()) { play(pcm) }
    }

    func stop() {
        guard running else { return }
        running = false
        timer?.invalidate()
        timer = nil
        stopPlayback()
    }
}
