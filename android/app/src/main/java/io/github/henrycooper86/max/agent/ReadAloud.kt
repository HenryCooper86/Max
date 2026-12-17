package io.github.henrycooper86.max.agent

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import io.github.henrycooper86.max.ui.Str
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import kotlin.coroutines.resume

/** What the relay's `/auth/speech` gave back for a reply's text. */
sealed interface SpeechAnswer {
    /** A RIFF WAV: PCM 16-bit little-endian, mono, 24 kHz. */
    class Audio(val wav: ByteArray) : SpeechAnswer
    /** The relay refused or could not make it: 400, 401, 429, 502, 503. */
    class Refused(val status: Int) : SpeechAnswer
    /** No answer at all (no network, a broken reply). */
    data object Unreachable : SpeechAnswer
}

/** One ask of the relay: [text] said in Max's live voice, in [voiceGender] when the app has one. */
data class SpeechRequest(val relay: RelayEndpoint, val allowSelfSigned: Boolean, val text: String, val voiceGender: String?)

fun interface SpeechFetcher {
    suspend fun fetch(request: SpeechRequest): SpeechAnswer
}

/** Plays one WAV. [onEnded] is told when it finished, was stopped, or could not play (false). */
interface ReplyPlayer {
    fun play(wav: ByteArray, onEnded: (played: Boolean) -> Unit)
    fun stop()
}

/**
 * `POST {relay}/auth/speech` with the same bearer the text chat presents. The relay's own voice, not the phone's:
 * the reply sounds like the live voice. A [clientFor] result is shared with nothing else, so a cancelled read
 * cancels only its own call.
 */
class HttpSpeechFetcher(private val clientFor: (Boolean) -> OkHttpClient) : SpeechFetcher {
    override suspend fun fetch(request: SpeechRequest): SpeechAnswer {
        val http = speechHttpRequest(request) ?: return SpeechAnswer.Unreachable
        return suspendCancellableCoroutine { cont ->
            val call = clientFor(request.allowSelfSigned).newCall(http)
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = finish(cont, SpeechAnswer.Unreachable)
                override fun onResponse(call: Call, response: Response) {
                    val answer = runCatching {
                        response.use {
                            when {
                                it.isSuccessful -> it.body.bytes().takeIf { b -> b.size in 45..MAX_WAV_BYTES }?.let(SpeechAnswer::Audio)
                                    ?: SpeechAnswer.Unreachable
                                else -> SpeechAnswer.Refused(it.code)
                            }
                        }
                    }.getOrDefault(SpeechAnswer.Unreachable)
                    finish(cont, answer)
                }
            })
        }
    }

    private fun finish(cont: CancellableContinuation<SpeechAnswer>, answer: SpeechAnswer) { if (cont.isActive) cont.resume(answer) }

    companion object { const val MAX_WAV_BYTES = 16 * 1024 * 1024 }
}

/** The request for [r], or null when the relay address is not one we can reach over HTTP. */
internal fun speechHttpRequest(r: SpeechRequest): Request? {
    val base = AuthClient.authBaseUrl(r.relay.url) ?: return null
    val body = JSONObject().put("text", r.text).apply { r.voiceGender?.let { put("voiceGender", it) } }.toString()
    return runCatching {
        Request.Builder().url("$base/auth/speech")
            .apply { r.relay.authorization?.let { header("Authorization", it) } }
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()
    }.getOrNull()
}

/**
 * The reply's WAV on an AudioTrack with assistant speech attributes, holding transient audio focus while it
 * plays. A static track: a reply is short, and its end is a marker on the last frame.
 */
class WavReplyPlayer(context: Context) : ReplyPlayer {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private val lock = Any()
    private var track: AudioTrack? = null
    private var focus: AudioFocusRequest? = null
    private var onEnded: ((Boolean) -> Unit)? = null

    override fun play(wav: ByteArray, onEnded: (Boolean) -> Unit) {
        stop()
        val pcm = wavPcm(wav)
        if (pcm == null) { onEnded(false); return }
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(attributes)
            // Someone else took the sound (a call, navigation): this is not worth talking over.
            .setOnAudioFocusChangeListener { change -> if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) finish(true) }
            .build()
        // Set first, so that any failure below still says it ended.
        synchronized(lock) { focus = request; this.onEnded = onEnded }
        val started = runCatching {
            if (audio?.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) error("no focus")
            val frames = pcm.size / 2
            val t = AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(
                    AudioFormat.Builder().setSampleRate(WAV_RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build()
                )
                .setBufferSizeInBytes(pcm.size).setTransferMode(AudioTrack.MODE_STATIC).build()
            synchronized(lock) { track = t }
            t.write(pcm, 0, pcm.size)
            t.setNotificationMarkerPosition(frames)
            t.setPlaybackPositionUpdateListener(object : AudioTrack.OnPlaybackPositionUpdateListener {
                override fun onMarkerReached(track: AudioTrack?) = finish(true)
                override fun onPeriodicNotification(track: AudioTrack?) = Unit
            })
            t.play()
        }.isSuccess
        if (!started) { finish(false) }
    }

    override fun stop() = finish(true)

    /** Releases the track and focus, and says so once. */
    private fun finish(played: Boolean) {
        val (t, f, done) = synchronized(lock) { Triple(track, focus, onEnded).also { track = null; focus = null; onEnded = null } }
        if (t != null) { runCatching { t.stop() }; runCatching { t.release() } }
        if (f != null) runCatching { audio?.abandonAudioFocusRequest(f) }
        if (done != null) done(played)
    }

    companion object {
        const val WAV_RATE = 24_000

        /** The PCM of a mono 16-bit 24 kHz RIFF WAV, or null when it is anything else. */
        fun wavPcm(wav: ByteArray): ByteArray? {
            fun le(at: Int, n: Int): Int { var v = 0; for (i in n - 1 downTo 0) v = (v shl 8) or (wav[at + i].toInt() and 0xff); return v }
            if (wav.size < 44 || String(wav, 0, 4, Charsets.US_ASCII) != "RIFF" || String(wav, 8, 4, Charsets.US_ASCII) != "WAVE") return null
            var at = 12
            var formatOk = false
            while (at + 8 <= wav.size) {
                val id = String(wav, at, 4, Charsets.US_ASCII)
                val size = le(at + 4, 4)
                val body = at + 8
                if (id == "fmt " && size >= 16 && body + 16 <= wav.size) {
                    formatOk = le(body, 2) == 1 && le(body + 2, 2) == 1 && le(body + 4, 4) == WAV_RATE && le(body + 14, 2) == 16
                } else if (id == "data") {
                    // A streamed WAV may carry a size it could not know: take what there is.
                    val end = if (size < 0 || body + size > wav.size) wav.size else body + size
                    val length = (end - body) and 1.inv()
                    return if (formatOk && length > 0) wav.copyOfRange(body, body + length) else null
                }
                if (size < 0) return null
                at = body + size + (size and 1)
            }
            return null
        }
    }
}

/**
 * Reading one chat reply aloud in Max's live voice, on request: ask the relay for the audio, then play it.
 * One reply at a time; tapping the same one again (while loading or playing), or another, ends the current.
 * No fallback to the phone's voice: a failure is a short note. Audio of a few replies is kept, so replaying is instant.
 *
 * Lock order: the caller's speech gate (via [playGate]), then [lock]; nothing here takes the gate while holding [lock].
 */
class ReadAloud(
    private val scope: CoroutineScope,
    private val fetcher: SpeechFetcher,
    private val player: ReplyPlayer,
    /** Whether a read may start now (not during hands-free or a crash incident). Checked again just before sound. */
    private val mayRead: () -> Boolean,
    /** Runs [start] only if sound is still allowed, as one step with the caller's check against crash lines. */
    private val playGate: (start: () -> Unit) -> Unit,
    private val noteMs: Long = NOTE_MS
) {
    private val lock = Any()
    private val _loading = MutableStateFlow<Int?>(null)
    private val _playing = MutableStateFlow<Int?>(null)
    private val _note = MutableStateFlow<Str?>(null)
    /** The reply whose audio is being fetched. */
    val loading: StateFlow<Int?> = _loading.asStateFlow()
    /** The reply being played. */
    val playing: StateFlow<Int?> = _playing.asStateFlow()
    /** A short note on why a read did not happen; clears itself. */
    val note: StateFlow<Str?> = _note.asStateFlow()

    private var generation = 0L
    private var job: Job? = null
    private var noteJob: Job? = null
    private val cache = object : LinkedHashMap<CacheKey, ByteArray>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<CacheKey, ByteArray>) = size > CACHE_ENTRIES
    }

    private data class CacheKey(val relay: String, val token: Int, val gender: String?, val text: String)

    /** The reply [id] was tapped. True when a read began (loading or playing). */
    fun toggle(id: Int, text: String, relay: RelayEndpoint, allowSelfSigned: Boolean, voiceGender: String?): Boolean {
        val same = synchronized(lock) { _loading.value == id || _playing.value == id }
        stop()
        if (same || text.isBlank() || !mayRead()) return false
        val key = CacheKey(relay.url, relay.token.hashCode(), voiceGender, text)
        val gen: Long
        val cached: ByteArray?
        synchronized(lock) {
            gen = ++generation
            _note.value = null; noteJob?.cancel()
            cached = cache[key]
            if (cached == null) _loading.value = id
        }
        if (cached != null) { begin(gen, id, cached); return true }
        // Started after the lock is let go: a dispatcher that runs it at once would otherwise reach the speech gate holding it.
        val fetch = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
                val answer = fetcher.fetch(SpeechRequest(relay, allowSelfSigned, text, voiceGender))
                when (answer) {
                    is SpeechAnswer.Audio -> { synchronized(lock) { if (gen == generation) cache[key] = answer.wav }; begin(gen, id, answer.wav) }
                    is SpeechAnswer.Refused -> fail(gen, if (answer.status == 503) Str.READ_ALOUD_UNAVAILABLE else Str.READ_ALOUD_FAILED)
                    SpeechAnswer.Unreachable -> fail(gen, Str.READ_ALOUD_FAILED)
                }
        }
        synchronized(lock) { if (gen == generation) job = fetch else fetch.cancel() }
        fetch.start()
        return true
    }

    /** Sound for [id] begins now, if it is still the one asked for and nothing has the right of way. */
    private fun begin(gen: Long, id: Int, wav: ByteArray) {
        var began = false
        playGate {
            synchronized(lock) {
                if (gen != generation) return@playGate
                if (!mayRead()) { _loading.value = null; return@playGate }
                _loading.value = null; _playing.value = id; began = true
                player.play(wav) { played -> ended(gen, played) }
            }
        }
        if (!began) synchronized(lock) { if (gen == generation && _loading.value == id) _loading.value = null }
    }

    private fun ended(gen: Long, played: Boolean) {
        synchronized(lock) {
            if (gen != generation) return
            _playing.value = null
        }
        if (!played) postNote(gen, Str.READ_ALOUD_FAILED)
    }

    private fun fail(gen: Long, note: Str) {
        synchronized(lock) {
            if (gen != generation) return
            _loading.value = null
        }
        postNote(gen, note)
    }

    private fun postNote(gen: Long, note: Str) = synchronized(lock) {
        if (gen != generation) return@synchronized
        _note.value = note
        noteJob?.cancel()
        noteJob = scope.launch { delay(noteMs); synchronized(lock) { if (_note.value == note) _note.value = null } }
    }

    /** Ends whatever is loading or playing. Safe from any thread, including under the speech gate. */
    fun stop() {
        synchronized(lock) {
            generation++
            job?.cancel(); job = null
            val wasPlaying = _playing.value != null
            _loading.value = null; _playing.value = null
            if (wasPlaying) player.stop()
        }
    }

    /** The session ends or the account changes: nothing sounds, nothing is kept. */
    fun release() {
        stop()
        synchronized(lock) { cache.clear(); noteJob?.cancel(); _note.value = null }
    }

    fun dismissNote() { _note.value = null }

    companion object {
        const val CACHE_ENTRIES = 4
        const val NOTE_MS = 5_000L
    }
}
