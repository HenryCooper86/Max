package io.github.henrycooper86.max.agent

import android.os.Handler
import android.os.Looper
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject

/**
 * A relay's socket kept in memory, for [AgentSession.socketFactoryForTest]: nothing goes over the network,
 * and everything happens on the main thread, on the test's clock. A socket opens at the next turn of the
 * main thread; the test then speaks for the relay through [current].
 */
internal class MemoryRelay : WebSocket.Factory {
    /** Everything the phone sent as text, over every socket, in order. */
    val received = mutableListOf<String>()
    /** The same, with the socket each went over. */
    val receivedOn = mutableListOf<Pair<Socket, String>>()
    /** What the next socket opened stands for (the test's name for its relay and credential). */
    var tag: Any? = null

    inner class Socket(private val request: Request, private val listener: WebSocketListener) : WebSocket {
        /** [MemoryRelay.tag] when the phone opened it. */
        val tag: Any? = this@MemoryRelay.tag
        /** Closed by either side: it takes nothing more. */
        var closed = false; private set

        override fun request(): Request = request
        override fun queueSize(): Long = 0
        override fun send(text: String): Boolean { if (closed) return false; received += text; receivedOn += this to text; return true }
        override fun send(bytes: ByteString): Boolean = !closed
        override fun close(code: Int, reason: String?): Boolean { val was = !closed; closed = true; return was }
        override fun cancel() { closed = true }

        fun open() { if (!closed) listener.onOpen(this, response(101)) }
        /** The relay sends [text]. */
        fun send(json: JSONObject) { if (!closed) listener.onMessage(this, json.toString()) }
        fun sendText(text: String) { if (!closed) listener.onMessage(this, text) }
        fun sendBinary(bytes: ByteArray) { if (!closed) listener.onMessage(this, bytes.toByteString()) }
        /** The relay closes with [code], as OkHttp reports it. */
        fun closeFromRelay(code: Int) {
            if (closed) return
            listener.onClosing(this, code, "")
            closed = true
            listener.onClosed(this, code, "")
        }
        /** The upgrade is answered with [status] instead of a socket. */
        /** WebRTC cannot be used here, as [WebRtcRelaySocket] reports it. */
        fun webRtcUnavailable(reason: String = "webrtc connect timeout") { if (closed) return; closed = true; listener.onFailure(this, WebRtcUnavailableException(reason), null) }
        /** The connection is lost, as OkHttp reports it. */
        fun drop() { if (closed) return; closed = true; listener.onFailure(this, java.io.IOException("connection lost"), null) }
        fun refuse(status: Int) { if (closed) return; closed = true; listener.onFailure(this, java.io.IOException("refused"), response(status)) }
        private fun response(code: Int) = Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(code).message("").build()
    }

    private val sockets = mutableListOf<Socket>()

    override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket =
        Socket(request, listener).also { socket -> sockets += socket; Handler(Looper.getMainLooper()).post { socket.open() } }

    /** The socket the phone opened last, while it is open. */
    val current: Socket? get() = sockets.lastOrNull()?.takeUnless { it.closed }

    fun events(type: String): List<JSONObject> = received.mapNotNull { runCatching { JSONObject(it) }.getOrNull() }.filter { it.optString("type") == type }
    fun sessionStarts(): List<JSONObject> = events("session.start")
    fun deviceResults(): List<JSONObject> = events("device.result")
}
