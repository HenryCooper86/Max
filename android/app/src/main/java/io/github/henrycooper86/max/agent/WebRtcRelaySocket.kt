package io.github.henrycooper86.max.agent

import android.content.Context
import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Future
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription

/** WebRTC could not be used here (the relay has it off or is full, or the network carries no UDP to it): the
 * session goes on over the WebSocket. */
class WebRtcUnavailableException(reason: String) : IOException(reason) {
    /** The relay answered that it has WebRTC off, which does not change while a session runs. */
    val relayHasItOff: Boolean get() = message == OFF_REASON

    companion object {
        const val OFF_REASON = "webrtc refused (404)"
    }
}

/** Running totals of the agent's voice, which the next quality report is measured against. */
internal data class ReceivedTotals(
    val packetsReceived: Double = 0.0,
    val packetsLost: Double = 0.0,
    val concealedSamples: Double = 0.0,
    val silentConcealedSamples: Double = 0.0,
    val totalSamplesReceived: Double = 0.0
)

/** What WebRTC's stats say of the agent's voice: the same measures the web SDK and the iOS app report. */
internal object QualityReport {
    /**
     * Packets lost, audio concealed that could be heard, and jitter, since [previous], measured from what arrived.
     * [stats] holds each stat's members by id, with its type under "type". The report is null unless the voice arrived:
     * between replies the relay sends nothing, and the silence WebRTC fills that with is not counted.
     */
    fun measure(stats: Map<String, Map<String, Any?>>, previous: ReceivedTotals): Pair<ReceivedTotals, JSONObject?> {
        fun Map<String, Any?>.number(name: String) = (this[name] as? Number)?.toDouble()?.takeIf { it.isFinite() }
        val inbound = stats.values.firstOrNull { it["type"] == "inbound-rtp" && it["kind"] == "audio" }
        val totals = ReceivedTotals(
            packetsReceived = inbound?.number("packetsReceived") ?: previous.packetsReceived,
            packetsLost = inbound?.number("packetsLost") ?: previous.packetsLost,
            concealedSamples = inbound?.number("concealedSamples") ?: previous.concealedSamples,
            silentConcealedSamples = inbound?.number("silentConcealedSamples") ?: previous.silentConcealedSamples,
            totalSamplesReceived = inbound?.number("totalSamplesReceived") ?: previous.totalSamplesReceived
        )
        val received = maxOf(0.0, totals.packetsReceived - previous.packetsReceived)
        if (received == 0.0) return totals to null
        // Lost can go down: a packet counted lost may still arrive.
        val lost = maxOf(0.0, totals.packetsLost - previous.packetsLost)
        val silent = maxOf(0.0, totals.silentConcealedSamples - previous.silentConcealedSamples)
        val audible = maxOf(0.0, totals.concealedSamples - previous.concealedSamples - silent)
        val played = maxOf(0.0, totals.totalSamplesReceived - previous.totalSamplesReceived - silent)
        val report = JSONObject().put("lossPercent", round(100 * lost / (received + lost), 2))
        if (played > 0) report.put("concealedPercent", round(minOf(100.0, 100 * audible / played), 2))
        inbound?.number("jitter")?.let { report.put("jitterMs", round(it * 1000, 1)) }
        return totals to report
    }

    private fun round(value: Double, places: Int): Double {
        val scale = Math.pow(10.0, places.toDouble())
        return Math.round(value * scale) / scale
    }
}

/**
 * The relay over WebRTC (docs/webrtc.md), as an OkHttp [WebSocket]: the session uses it exactly as it uses the
 * WebSocket, and the listener hears what OkHttp would have told it, in order, on one thread. JSON events go over the
 * data channel "events"; binary messages are audio, which goes out on the audio track as the microphone and comes in
 * as the agent's voice, through [RelayAudioDevice].
 *
 * A relay that cannot be reached over WebRTC is reported with [WebRtcUnavailableException]. A refused credential is
 * reported as a refused upgrade would be: a failure with the HTTP response.
 *
 * The Android counterpart of ios/MaxHelmet/Agent/WebRTCRelaySocket.swift.
 */
class WebRtcRelaySocket internal constructor(
    private val request: Request,
    private val listener: WebSocketListener,
    private val client: OkHttpClient,
    private val context: Context,
    private val iceServers: List<PeerConnection.IceServer> = emptyList()
) : WebSocket {

    /** Opens WebRTC sockets with [client]'s TLS settings and connections, for [AgentSession]. */
    class Factory(private val client: OkHttpClient, private val context: Context) : WebSocket.Factory {
        override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket =
            WebRtcRelaySocket(request, listener, client, context).also { it.start() }
    }

    companion object {
        const val CONNECT_TIMEOUT_MS = 8_000L
        const val GATHER_TIMEOUT_MS = 1_500L
        const val DISCONNECT_GRACE_MS = 5_000L
        const val CLOSE_LINGER_MS = 400L
        /** How often the relay is told how the agent's voice reaches the phone. */
        const val QUALITY_INTERVAL_MS = 10_000L

        /** Where the offer goes: the WebSocket's address with /webrtc after it, `/agent/webrtc` for a bare host. */
        fun signallingUrl(url: HttpUrl): HttpUrl {
            val segments = url.pathSegments.filter { it.isNotEmpty() }.ifEmpty { listOf("agent") }
            return url.newBuilder().query(null).fragment(null).encodedPath("/")
                .apply { (segments + "webrtc").forEach { addPathSegment(it) } }
                .build()
        }

        /** The relay's close code and reason, when [text] is its `transport.close`. */
        fun relayClose(text: String): Pair<Int, String>? {
            val event = runCatching { JSONObject(text) }.getOrNull() ?: return null
            if (event.optString("type") != "transport.close") return null
            return event.optInt("code", 1000) to event.optString("reason", "")
        }

        private val JSON = "application/json".toMediaType()
        private const val CLOSE = """{"type":"transport.close"}"""
        private const val CLEAR = """{"type":"transport.clear"}"""

        @Volatile private var initialized = false

        private fun initialize(context: Context) {
            if (initialized) return
            synchronized(this) {
                if (initialized) return
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(context.applicationContext).createInitializationOptions()
                )
                initialized = true
            }
        }
    }

    private enum class State { IDLE, CONNECTING, OPEN, CLOSING, CLOSED }

    /** Everything that changes the socket, and every listener call, happens here, one at a time. Its thread ends
     * when there is nothing to do, so a closed socket leaves none behind, and a late call still finds it working. */
    private val queue = object : ScheduledThreadPoolExecutor(1, { Thread(it, "webrtc-relay-socket") }) {
        // A listener that throws is a bug, and is reported as one, as it would be on OkHttp's thread: the
        // executor would otherwise keep the exception in a future nobody reads.
        override fun afterExecute(task: Runnable?, thrown: Throwable?) {
            super.afterExecute(task, thrown)
            val error = thrown ?: (task as? Future<*>)?.takeIf { it.isDone }?.let {
                try {
                    it.get()
                    null
                } catch (_: CancellationException) {
                    null
                } catch (failure: ExecutionException) {
                    failure.cause
                } catch (_: InterruptedException) {
                    null
                }
            }
            if (error != null) Thread.currentThread().uncaughtExceptionHandler?.uncaughtException(Thread.currentThread(), error)
        }
    }.apply {
        setKeepAliveTime(1, TimeUnit.SECONDS)
        allowCoreThreadTimeOut(true)
        removeOnCancelPolicy = true
    }
    /** Guards [state] and the WebRTC objects against the session's threads. */
    private val lock = Any()

    /** Written under [lock]; read on the queue, and under [lock] elsewhere. */
    @Volatile private var state = State.IDLE
    private var factory: PeerConnectionFactory? = null
    private var peer: PeerConnection? = null
    private var channel: DataChannel? = null
    private var source: org.webrtc.AudioSource? = null
    private var track: org.webrtc.AudioTrack? = null
    /** Made when connecting: a phone that cannot load WebRTC's library falls back to the WebSocket. */
    @Volatile private var audio: RelayAudioDevice? = null
    private var signalling: Call? = null
    private var answer: Response? = null
    private var connectTimer: ScheduledFuture<*>? = null
    private var graceTimer: ScheduledFuture<*>? = null
    private var qualityTimer: ScheduledFuture<*>? = null
    /** What the last quality report was measured against. On the queue. */
    private var received = ReceivedTotals()
    private var gathered: (() -> Unit)? = null
    /** The agent's voice is coming in, or was a moment ago. */
    val agentSpeaking: Boolean get() = audio?.agentSpeaking ?: false

    // ---- WebSocket ------------------------------------------------------------------------------------------------

    override fun request(): Request = request

    override fun queueSize(): Long = synchronized(lock) {
        if (state == State.OPEN) channel?.bufferedAmount() ?: 0 else 0
    }

    override fun send(text: String): Boolean = synchronized(lock) {
        val open = channel?.takeIf { state == State.OPEN && it.state() == DataChannel.State.OPEN } ?: return false
        open.send(DataChannel.Buffer(ByteBuffer.wrap(text.toByteArray()), false))
    }

    /** Microphone audio: it goes out on the track. */
    override fun send(bytes: ByteString): Boolean {
        if (synchronized(lock) { state != State.OPEN }) return false
        audio?.record(bytes.toByteArray())
        return true
    }

    /** Leaving on purpose: the relay is told, so it does not take this for a lost connection. */
    override fun close(code: Int, reason: String?): Boolean {
        val wasOpen = synchronized(lock) {
            if (state == State.CLOSED) return false
            state == State.OPEN
        }
        if (wasOpen) {
            send(CLOSE)
            // The relay closes its side as soon as it reads that: the connection ending now is the goodbye, not a loss.
            synchronized(lock) { if (state == State.OPEN) state = State.CLOSING }
        }
        audio?.stopDelivering()
        // A moment for the goodbye to leave.
        queue.schedule({ finish { listener.onClosed(this, code, reason.orEmpty()) } }, if (wasOpen) 100 else 0, TimeUnit.MILLISECONDS)
        return true
    }

    override fun cancel() {
        queue.execute { finish { listener.onFailure(this, IOException("Canceled"), null) } }
    }

    /** The user silenced the agent: the relay drops the speech it has not sent, and what is already here is not played. */
    fun clearSpeech() {
        audio?.dropPlayout()
        send(CLEAR)
    }

    // ---- connecting -----------------------------------------------------------------------------------------------

    internal fun start() = queue.execute {
        if (state != State.IDLE) return@execute
        synchronized(lock) { state = State.CONNECTING }
        connectTimer = queue.schedule({ unavailable("webrtc connect timeout") }, CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        try {
            initialize(context)
            val audio = RelayAudioDevice { pcm ->
                queue.execute { if (state == State.OPEN || state == State.CLOSING) listener.onMessage(this, pcm.toByteString()) }
            }
            this.audio = audio
            audio.start()
            val factory = PeerConnectionFactory.builder().setAudioDeviceModule(audio).createPeerConnectionFactory()
            this.factory = factory
            val configuration = PeerConnection.RTCConfiguration(iceServers).apply {
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
                bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
                rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
                continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
            }
            val peer = factory.createPeerConnection(configuration, peerObserver)
                ?: return@execute unavailable("webrtc peer connection not created")
            // The app's microphone has the phone's echo canceller and noise suppressor; WebRTC adds nothing.
            val constraints = MediaConstraints().apply {
                for (key in listOf("googEchoCancellation", "googAutoGainControl", "googNoiseSuppression", "googHighpassFilter")) {
                    mandatory.add(MediaConstraints.KeyValuePair(key, "false"))
                }
            }
            val source = factory.createAudioSource(constraints)
            val track = factory.createAudioTrack("microphone", source)
            this.source = source
            this.track = track
            peer.addTransceiver(track, RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_RECV))
            val channel = peer.createDataChannel("events", DataChannel.Init().apply { ordered = true })
            channel.registerObserver(channelObserver(channel))
            synchronized(lock) {
                this.peer = peer
                this.channel = channel
            }
            peer.createOffer(object : Sdp() {
                override fun onCreateSuccess(description: SessionDescription) = queue.execute {
                    // On the queue, like everything else: a socket closed meanwhile has no peer to set it on.
                    if (state != State.CONNECTING) return@execute
                    this@WebRtcRelaySocket.peer?.setLocalDescription(object : Sdp() {
                        override fun onSetSuccess() = queue.execute { whenGathered { signal() } }
                        override fun onSetFailure(error: String) = queue.execute { unavailable("webrtc offer not set: $error") }
                    }, description)
                }
                override fun onCreateFailure(error: String) = queue.execute { unavailable("webrtc offer not created: $error") }
            }, MediaConstraints())
        } catch (error: Throwable) {
            // The native library could not be loaded on this phone, or WebRTC refused: the WebSocket still works.
            unavailable("webrtc not available: ${error.message}")
        }
    }

    /** Runs [then] once the candidates are gathered, or after [GATHER_TIMEOUT_MS]. */
    private fun whenGathered(then: () -> Unit) {
        var ran = false
        val once = {
            if (!ran) {
                ran = true
                gathered = null
                then()
            }
        }
        if (peer?.iceGatheringState() == PeerConnection.IceGatheringState.COMPLETE) return once()
        gathered = once
        queue.schedule({ once() }, GATHER_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    }

    /** Sends the offer to the relay and applies its answer. */
    private fun signal() {
        if (state != State.CONNECTING) return
        val sdp = peer?.localDescription?.description ?: return unavailable("webrtc offer has no description")
        val post = Request.Builder()
            .url(signallingUrl(request.url))
            .apply { request.header("Authorization")?.let { header("Authorization", it) } }
            .post(JSONObject().put("sdp", sdp).toString().toRequestBody(JSON))
            .build()
        val call = client.newBuilder().callTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS).build().newCall(post)
        signalling = call
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = queue.execute { unavailable("webrtc signalling failed") }
            override fun onResponse(call: Call, response: Response) {
                val body = response.use { runCatching { it.body.string() }.getOrNull() }
                queue.execute { answered(response, body) }
            }
        })
    }

    private fun answered(response: Response, body: String?) {
        if (state != State.CONNECTING) return
        when (response.code) {
            // Refused as an upgrade would be: the session asks for a sign-in, exactly as it does for the WebSocket.
            401 -> return finish { listener.onFailure(this, IOException("unauthorized"), response) }
            // The relay itself refuses only browser origins with 403, and the app sends none: this is a proxy or a
            // firewall in front of the WebRTC address. The WebSocket may well get through, and says so if not.
            403 -> return unavailable("webrtc forbidden (403)")
            // Busy: the session backs off and tries again.
            429 -> return finish { listener.onFailure(this, IOException("too many connection attempts"), response) }
        }
        val sdp = body?.let { runCatching { JSONObject(it).optString("sdp") }.getOrNull() }
        if (!response.isSuccessful || sdp.isNullOrEmpty()) {
            // 404: the relay has WebRTC off. 503: it has no room. Either way the WebSocket still works.
            return unavailable("webrtc refused (${response.code})")
        }
        answer = response
        peer?.setRemoteDescription(object : Sdp() {
            override fun onSetFailure(error: String) = queue.execute { unavailable("webrtc answer not accepted: $error") }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    private fun opened() {
        if (state != State.CONNECTING) return
        synchronized(lock) { state = State.OPEN }
        connectTimer?.cancel(false)
        qualityTimer = queue.scheduleWithFixedDelay({ reportQuality() }, QUALITY_INTERVAL_MS, QUALITY_INTERVAL_MS, TimeUnit.MILLISECONDS)
        val response = answer ?: Response.Builder().request(request).protocol(okhttp3.Protocol.HTTP_1_1).code(201).message("").build()
        listener.onOpen(this, response)
    }

    // ---- closing --------------------------------------------------------------------------------------------------

    /** Before the session opened: WebRTC cannot be used here. After: the connection was lost. */
    private fun unavailable(reason: String) {
        if (state == State.OPEN) return lost(reason)
        finish { listener.onFailure(this, WebRtcUnavailableException(reason), null) }
    }

    private fun lost(reason: String) = finish { listener.onFailure(this, IOException(reason), null) }

    /** Ends the socket once, and then tells the listener with [tell]. On the queue. */
    private fun finish(tell: () -> Unit) {
        if (state == State.CLOSED) return
        connectTimer?.cancel(false)
        graceTimer?.cancel(false)
        qualityTimer?.cancel(false)
        signalling?.cancel()
        val audio = audio
        audio?.stopDelivering()
        // The clock first: once it has stopped, WebRTC tears down with nothing inside its callbacks.
        audio?.stop()
        val (peer, channel, factory) = synchronized(lock) {
            state = State.CLOSED
            Triple(peer, channel, factory).also {
                this.peer = null
                this.channel = null
                this.factory = null
            }
        }
        channel?.unregisterObserver()
        channel?.close()
        channel?.dispose()
        peer?.close()
        peer?.dispose()
        // The peer connection disposes only its own wrapper of the track: the app's, and the source, go here.
        track?.dispose()
        source?.dispose()
        track = null
        source = null
        factory?.dispose()
        audio?.release()
        tell()
    }

    /** Tells the relay how the agent's voice reached the phone since the last report (docs/webrtc.md). On the queue. */
    private fun reportQuality() {
        if (state != State.OPEN) return
        val peer = peer ?: return
        peer.getStats { report ->
            val stats = report.statsMap.mapValues { (_, stat) -> stat.members + ("type" to stat.type) }
            queue.execute {
                if (state != State.OPEN) return@execute
                val (totals, measured) = QualityReport.measure(stats, received)
                received = totals
                if (measured != null) send(measured.put("type", "transport.quality").put("platform", "android").toString())
            }
        }
    }

    /** The relay closed with [code]: its last words, still in the jitter buffer, play out first. */
    private fun closedByRelay(code: Int, reason: String) {
        if (state != State.OPEN) return
        synchronized(lock) { state = State.CLOSING }
        graceTimer?.cancel(false)
        queue.schedule({
            finish {
                // As OkHttp reports a close from the other side.
                listener.onClosing(this, code, reason)
                listener.onClosed(this, code, reason)
            }
        }, CLOSE_LINGER_MS, TimeUnit.MILLISECONDS)
    }

    // ---- WebRTC's callbacks, which arrive on its threads: all of them go to the queue ----------------------------------

    private val peerObserver = object : PeerConnection.Observer {
        override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState) {
            if (newState == PeerConnection.IceGatheringState.COMPLETE) queue.execute { gathered?.invoke() }
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) = queue.execute {
            // The relay said goodbye and closes its side: the linger ends the socket.
            if (state == State.CLOSING || state == State.CLOSED) return@execute
            graceTimer?.cancel(false)
            when (newState) {
                PeerConnection.PeerConnectionState.FAILED, PeerConnection.PeerConnectionState.CLOSED ->
                    unavailable("connection ${newState.name.lowercase()}")
                PeerConnection.PeerConnectionState.DISCONNECTED ->
                    graceTimer = queue.schedule({ unavailable("disconnected") }, DISCONNECT_GRACE_MS, TimeUnit.MILLISECONDS)
                else -> {}
            }
        }

        override fun onSignalingChange(newState: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState) {}
        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceCandidate(candidate: IceCandidate) {}
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
        override fun onAddStream(stream: MediaStream) {}
        override fun onRemoveStream(stream: MediaStream) {}
        override fun onDataChannel(channel: DataChannel) {}
        override fun onRenegotiationNeeded() {}
    }

    private fun channelObserver(channel: DataChannel) = object : DataChannel.Observer {
        override fun onStateChange() {
            val now = channel.state()
            queue.execute {
                when (now) {
                    DataChannel.State.OPEN -> opened()
                    DataChannel.State.CLOSED -> if (state != State.CLOSING) unavailable("channel closed")
                    else -> {}
                }
            }
        }

        override fun onMessage(buffer: DataChannel.Buffer) {
            if (buffer.binary) return
            val bytes = ByteArray(buffer.data.remaining()).also { buffer.data.get(it) }
            val text = String(bytes, Charsets.UTF_8)
            queue.execute {
                // The relay's close code and reason, which a peer connection cannot carry.
                val close = relayClose(text)
                when {
                    close != null -> closedByRelay(close.first, close.second)
                    state == State.OPEN -> listener.onMessage(this@WebRtcRelaySocket, text)
                }
            }
        }

        override fun onBufferedAmountChange(previousAmount: Long) {}
    }

    private abstract class Sdp : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(error: String) {}
        override fun onSetFailure(error: String) {}
    }
}
