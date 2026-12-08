import AVFoundation
import XCTest
@testable import MaxHelmet

final class SirenSourceTests: XCTestCase {

    func testPcmHasTheRightShapeAndIsLoud() {
        let pcm = SirenSource.makePcm(durationS: 2.0)
        XCTAssertEqual(pcm.count, Int(2.0 * 24_000) * 2, "24 kHz PCM16 mono: 2 bytes per sample")

        let samples: [Int16] = pcm.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        let rms = (samples.map { Double($0) * Double($0) }.reduce(0, +) / Double(samples.count)).squareRoot()
        XCTAssertGreaterThan(rms, 10_000, "the siren must be near full scale, not polite")
    }

    func testSirenPlayerLoopsUntilStopped() {
        var played = 0
        var queued = 0
        var stopped = 0
        let player = SirenPlayer(play: { _ in played += 1; queued += 1 }, stop: { stopped += 1 }, queued: { queued })
        player.start()
        XCTAssertEqual(played, 2, "the first loop plays immediately, with the next one queued behind it")
        XCTAssertTrue(player.running)
        player.start()
        XCTAssertEqual(played, 2, "start is idempotent while running")
        player.stop()
        XCTAssertEqual(stopped, 1)
        XCTAssertFalse(player.running)
        player.stop()
        XCTAssertEqual(stopped, 1, "stop is idempotent")
    }

    func testTheSirenRefillsFromWhatIsQueuedNotFromCountingFires() {
        XCTAssertEqual(SirenSource.makePcm().count, Int(SirenSource.loopS * SirenSource.sampleRate) * 2)
        var played = 0
        var queued = 0
        let player = SirenPlayer(play: { _ in played += 1; queued += 1 }, stop: {}, queued: { queued })
        player.start()
        defer { player.stop() }
        XCTAssertEqual(queued, 2)

        player.refill()
        XCTAssertEqual(played, 2, "a full queue is left alone, so it never grows")

        queued -= 1   // one loop played through
        player.refill()
        XCTAssertEqual(queued, 2)

        // The main thread was busy for two loops and the fires in between
        // were skipped: the next one makes up both, so there is no gap.
        queued -= 2
        player.refill()
        XCTAssertEqual(queued, 2)
        XCTAssertEqual(played, 5)
    }

    func testTheSirenRefillsWhileTheMainRunLoopTracksAScroll() {
        var queued = 0
        let player = SirenPlayer(play: { _ in queued += 1 }, stop: {}, queued: { queued })
        player.start()
        defer { player.stop() }
        queued = 0   // both loops played through during the scroll
        let deadline = Date().addingTimeInterval(2)
        while queued < 2, Date() < deadline {
            RunLoop.main.run(mode: .tracking, before: Date().addingTimeInterval(0.1))
        }
        XCTAssertEqual(queued, 2, "a default-mode timer would not have fired while UIKit tracks a scroll")
    }

    func testAStoppedEngineCountsOnlyWhatWaitsForIt() {
        let siren = PcmPlayer.siren(engine: AVAudioEngine())
        siren.prepare()
        XCTAssertEqual(siren.queuedChunkCount, 0)
        siren.play(SirenSource.makePcm(durationS: 0.1), gain: PcmPlayer.playbackGain)
        siren.play(SirenSource.makePcm(durationS: 0.1), gain: PcmPlayer.playbackGain)
        XCTAssertEqual(siren.queuedChunkCount, 1, "the newest loop waits; the siren keeps topping it up")
    }

    private func waitForQueued(_ player: PcmPlayer, _ expected: Int, _ message: String) {
        let deadline = Date().addingTimeInterval(5)
        while player.queuedChunkCount != expected, Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(player.queuedChunkCount, expected, message)
    }

    /// The count the siren refills from, on a running engine: it falls as
    /// loops play back, and an engine restart (a call, a route change) does
    /// not leave the loops the stopped node dropped in it.
    func testTheQueuedCountFallsAsChunksPlayAndStartsAfreshAfterAnEngineRestart() throws {
        let engine = AVAudioEngine()
        let siren = PcmPlayer.siren(engine: engine)
        siren.prepare()
        try engine.start()
        defer { engine.stop() }
        let loop = SirenSource.makePcm(durationS: 0.8)
        siren.play(loop, gain: 0)
        siren.play(loop, gain: 0)
        XCTAssertEqual(siren.queuedChunkCount, 2, "both loops are scheduled and unplayed")
        waitForQueued(siren, 1, "the first loop has played")
        waitForQueued(siren, 0, "both have played")

        // Two more go in, then the engine stops before they play: the node
        // drops them, and the count must not keep them.
        siren.play(loop, gain: 0)
        siren.play(loop, gain: 0)
        XCTAssertEqual(siren.queuedChunkCount, 2)
        engine.stop()
        XCTAssertEqual(siren.queuedChunkCount, 0, "a stopped engine plays nothing it held")
        try engine.start()
        XCTAssertEqual(siren.queuedChunkCount, 0, "nor does it after a restart: what it held is gone")
        siren.play(loop, gain: 0)
        XCTAssertEqual(siren.queuedChunkCount, 1, "the count starts from what is scheduled now")
        waitForQueued(siren, 0, "and falls as it plays")
    }

    func testTheSirensOwnPlayerKeepsOnlyTheNewestLoopWhileTheEngineIsDown() {
        // A stopped engine, as during a call: chunks wait instead of playing.
        let siren = PcmPlayer.siren(engine: AVAudioEngine())
        siren.prepare()
        let pcm = SirenSource.makePcm(durationS: 0.1)
        for _ in 0..<5 { siren.play(pcm, gain: PcmPlayer.playbackGain) }
        XCTAssertEqual(siren.pendingChunkCount, 1, "stale loops are not replayed in a backlog when the engine returns")

        let speech = PcmPlayer(engine: AVAudioEngine())
        speech.prepare()
        for _ in 0..<5 { speech.play(pcm) }
        XCTAssertEqual(speech.pendingChunkCount, 5, "speech still keeps the agent's words for when the engine starts")
    }

    func testSirenLevelDoesNotFollowThePlaybackVolumeSetting() throws {
        let player = PcmPlayer(engine: AVAudioEngine())
        let pcm = SirenSource.makePcm(durationS: 0.5)
        func peak(_ buffer: AVAudioPCMBuffer?) throws -> Float {
            let samples = try XCTUnwrap(buffer?.floatChannelData)
            return (0..<Int(buffer!.frameLength)).map { abs(samples[0][$0]) }.max() ?? 0
        }
        let atDefault = try peak(player.makeFloatBuffer(from: pcm, gain: PcmPlayer.playbackGain))
        player.setLevel(PlaybackVolumeController.minimumLevel)
        let speechAtMinimum = try peak(player.makeFloatBuffer(from: pcm))
        let sirenAtMinimum = try peak(player.makeFloatBuffer(from: pcm, gain: PcmPlayer.playbackGain))
        XCTAssertEqual(sirenAtMinimum, atDefault, "the siren keeps its level when the rider turns Max down")
        XCTAssertLessThan(speechAtMinimum, atDefault, "speech still follows the setting")
    }
}

#if DEBUG
/// The siren and the agent's speech play through separate nodes of the one shared engine.
@MainActor
final class SirenSeparateFromSpeechTests: XCTestCase {
    func testCuttingTheAgentsSpeechLeavesTheSirenAndStoppingTheSirenLeavesSpeech() {
        // No engine is running here, so what each player was given waits in its own queue.
        let session = AgentSession()
        let pcm = SirenSource.makePcm(durationS: 0.1)
        session.debugSiren.start()
        defer { session.debugSiren.stop() }
        session.debugQueueSpeech(pcm)
        XCTAssertEqual(session.debugSirenPendingChunks, 1)
        XCTAssertEqual(session.debugSpeechPendingChunks, 1)

        // Barge-in, a new reply, the check-in: all cut the agent's speech.
        session.debugStopAgentSpeech()
        XCTAssertEqual(session.debugSpeechPendingChunks, 0)
        XCTAssertEqual(session.debugSirenPendingChunks, 1, "cutting speech must not cut the siren")

        session.debugQueueSpeech(pcm)
        session.debugSiren.stop()
        XCTAssertEqual(session.debugSirenPendingChunks, 0)
        XCTAssertEqual(session.debugSpeechPendingChunks, 1, "stopping the siren must not cut speech")
    }
}
#endif
