package io.github.henrycooper86.max.agent

import android.os.Process
import android.os.SystemClock
import okio.Buffer

/**
 * WebRTC's audio device for [WebRtcRelaySocket], with no hardware behind it: the microphone frames the session sends
 * are handed to WebRTC, and the agent's voice is taken from WebRTC at the pace it plays, so the app keeps its own
 * microphone, player, echo cancellation and siren, as over the WebSocket. The device itself is native
 * (src/main/cpp/relay_audio_device.cpp), because WebRTC's Java API has none an app can write; this is its clock.
 *
 * The Android counterpart of RelayAudioDevice in ios/MaxHelmet/Agent/WebRTCRelaySocket.swift, and it hands the voice
 * over the same way.
 */
internal class RelayAudioDevice(private val onPlayout: (ByteArray) -> Unit) : org.webrtc.audio.AudioDeviceModule {

    companion object {
        init {
            System.loadLibrary("maxrelayaudio")
        }

        /** WebRTC works in 10 ms buffers. */
        private const val TICK_NANOS = 10_000_000L
        /** 10 ms of the session's microphone: PCM16 mono at 16 kHz. */
        private const val INPUT_CHUNK_BYTES = 320
        /** 10 ms of the agent's voice: PCM16 mono at 24 kHz. */
        private const val OUTPUT_TICK_BYTES = 480
        /** At most this much microphone audio waits (a second); older audio is dropped. */
        private const val MAX_QUEUED_INPUT = 32_000L
        /** The agent's voice is handed over in 20 ms pieces. */
        private const val PIECE_TICKS = 2
        /** A reply's first moment (60 ms) is held back, so the player always has this much in hand. */
        internal const val PRIME_BYTES = 2_880
        /** Silence this long (300 ms) ends a reply; a shorter pause is part of it, and is handed over as it is. */
        private const val REPLY_END_PIECES = 15
        /** The most of a cut reply that is dropped, in ticks: a second. */
        private const val MAX_STALE_TICKS = 100

        private const val RECORDING = 1
        private const val PLAYING = 2

        @JvmStatic private external fun nativeCreate(): Long
        @JvmStatic private external fun nativeRelease(handle: Long)
        @JvmStatic private external fun nativeTick(handle: Long, input: ByteArray?, inputBytes: Int, output: ByteArray): Int
    }

    private val lock = Any()

    // Guarded by `lock`.
    private var handle = nativeCreate()
    private var clock: Thread? = null
    private var running = false
    /** A clock that would not stop: it may still be about to tick, so the native device is never freed. */
    private var stuck = false
    private val queuedInput = Buffer()
    private val piece = Buffer()
    private var pieceTicks = 0
    /** The start of a reply, held until it reaches [PRIME_BYTES]. */
    private val held = Buffer()
    private var primed = false
    /** Silent pieces in a row since the voice was last heard. */
    private var quietPieces = 0
    /** The user silenced the agent: what is still in flight is dropped until the voice goes quiet. */
    private var droppingStale = false
    private var staleQuietTicks = 0
    /** How much more of the voice may be dropped, in 10 ms ticks of it. */
    private var staleTicksLeft = 0
    private var lastVoiceAt = 0L
    private var delivering = true

    override fun getNative(webrtcEnvRef: Long): Long = synchronized(lock) { handle }

    /** Volume and mute belong to the app's own audio. */
    override fun setSpeakerMute(mute: Boolean) {}
    override fun setMicrophoneMute(mute: Boolean) {}

    /** Microphone audio from the session: PCM16 mono at 16 kHz. Only what WebRTC records goes anywhere. */
    fun record(pcm: ByteArray) {
        synchronized(lock) {
            if (!running) return
            queuedInput.write(pcm)
            if (queuedInput.size > MAX_QUEUED_INPUT) {
                val extra = queuedInput.size - MAX_QUEUED_INPUT
                queuedInput.skip(extra + extra % 2)
            }
        }
    }

    /**
     * The user silenced the agent. What is decoded and not yet handed over is dropped, and so is what is still on
     * its way and in WebRTC's jitter buffer: until the voice has been quiet for a moment (the relay sends nothing more
     * of the reply), or a second of it at most. The second is counted in audio, not on the clock: when playout runs
     * late (the phone was busy), more of the cut reply waits in the jitter buffer, and a second of wall time would let
     * the rest of it play.
     */
    fun dropPlayout() = synchronized(lock) {
        piece.clear()
        pieceTicks = 0
        held.clear()
        primed = false
        quietPieces = 0
        droppingStale = true
        staleQuietTicks = 0
        staleTicksLeft = MAX_STALE_TICKS
        lastVoiceAt = 0
    }

    /** No more of the agent's voice is handed over. */
    fun stopDelivering() = synchronized(lock) { delivering = false }

    /** The agent's voice is coming in, or was a moment ago. */
    val agentSpeaking: Boolean
        get() = synchronized(lock) { held.size > 0 || (lastVoiceAt > 0 && SystemClock.elapsedRealtime() - lastVoiceAt < 300) }

    /** Starts the clock. WebRTC says when to record and to play; until then a tick does nothing. */
    fun start() {
        synchronized(lock) {
            if (running || handle == 0L) return
            running = true
            clock = Thread({ run() }, "webrtc-relay-audio").also { it.start() }
        }
    }

    /** Stops the clock, and says whether it is out of the native device for good. */
    fun stop(): Boolean {
        val thread = synchronized(lock) {
            running = false
            queuedInput.clear()
            clock.also { clock = null }
        }
        if (thread == null || thread === Thread.currentThread()) return !synchronized(lock) { stuck }
        thread.join(500)
        if (thread.isAlive) synchronized(lock) { stuck = true }
        return !thread.isAlive
    }

    /** After the peer connection factory is disposed: the native device goes once WebRTC has let go of it too. */
    override fun release() {
        val stopped = stop()
        val released = synchronized(lock) { handle.also { handle = 0 } }
        // A clock that would not stop may still be in a tick: the device is left to it rather than freed under it.
        if (released != 0L && stopped) nativeRelease(released)
    }

    private fun run() {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val input = ByteArray(INPUT_CHUNK_BYTES * 2)
        val output = ByteArray(OUTPUT_TICK_BYTES)
        var next = System.nanoTime()
        while (true) {
            val (device, inputBytes) = synchronized(lock) {
                if (!running) return
                // Up to two buffers a tick, so a backlog drains without flooding the encoder.
                var bytes = 0
                while (bytes < input.size && queuedInput.size >= INPUT_CHUNK_BYTES) {
                    queuedInput.read(input, bytes, INPUT_CHUNK_BYTES)
                    bytes += INPUT_CHUNK_BYTES
                }
                handle to bytes
            }
            val flags = nativeTick(device, input, inputBytes, output)
            if (flags and PLAYING != 0) playout(output)
            next += TICK_NANOS
            val wait = next - System.nanoTime()
            if (wait > 0) {
                Thread.sleep(wait / 1_000_000, (wait % 1_000_000).toInt())
            } else if (wait < -200_000_000L) {
                // Far behind (the phone was asleep): start the clock again from now.
                next = System.nanoTime()
            }
        }
    }

    private fun playout(output: ByteArray) {
        val quiet = isSilentPcm(output)
        val now = SystemClock.elapsedRealtime()
        val ready = synchronized(lock) {
            if (droppingStale) {
                staleQuietTicks = if (quiet) staleQuietTicks + 1 else 0
                staleTicksLeft -= 1
                // 50 ms of quiet: the cut reply has played out of WebRTC's buffers.
                if (staleQuietTicks >= 5 || staleTicksLeft <= 0) droppingStale = false
                return
            }
            if (!delivering) return
            piece.write(output)
            pieceTicks += 1
            if (pieceTicks < PIECE_TICKS) return
            pieceTicks = 0
            val bytes = piece.readByteArray()
            if (isSilentPcm(bytes)) {
                quietPieces += 1
                when {
                    // A pause inside a reply keeps its length.
                    primed && quietPieces <= REPLY_END_PIECES -> bytes
                    // A pause in the reply's first moment is part of what is held back.
                    held.size > 0 && quietPieces <= REPLY_END_PIECES -> {
                        held.write(bytes)
                        if (held.size >= PRIME_BYTES) {
                            primed = true
                            held.readByteArray()
                        } else {
                            null
                        }
                    }
                    else -> {
                        // Silence between replies is not handed over: the player would take it for speech. A reply
                        // shorter than the held moment goes out now.
                        primed = false
                        if (held.size > 0) held.readByteArray() else null
                    }
                }
            } else {
                quietPieces = 0
                lastVoiceAt = now
                if (primed) {
                    bytes
                } else {
                    // The first moment of a reply waits for the next, so the player has some in hand while the
                    // main thread's hiccups and the clock's jitter come and go.
                    held.write(bytes)
                    if (held.size >= PRIME_BYTES) {
                        primed = true
                        held.readByteArray()
                    } else {
                        null
                    }
                }
            }
        }
        if (ready != null) onPlayout(ready)
    }
}

/** Samples this quiet are silence. */
private const val SILENCE_LEVEL = 8

/** PCM16 little-endian with no sample louder than [SILENCE_LEVEL]. Outside the device, which loads native code. */
internal fun isSilentPcm(pcm: ByteArray): Boolean {
    var index = 0
    while (index + 1 < pcm.size) {
        val sample = (pcm[index].toInt() and 0xff) or (pcm[index + 1].toInt() shl 8)
        if (sample > SILENCE_LEVEL || sample < -SILENCE_LEVEL) return false
        index += 2
    }
    return true
}
