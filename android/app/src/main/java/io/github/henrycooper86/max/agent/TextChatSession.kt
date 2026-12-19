package io.github.henrycooper86.max.agent

import android.util.Log
import io.github.henrycooper86.max.actions.DeviceResult
import io.github.henrycooper86.max.crash.CrashRoute
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.TimeZone
import java.util.concurrent.TimeUnit

/**
 * A silent text chat with the assistant: the same /agent socket, credential, close codes, `session.start`
 * and resume id as a voice session, but with `modality: "text"`, so there is no microphone, no audio
 * session, no playback, no foreground service and no crash monitoring behind it (docs/protocol.md).
 *
 * It is a small class of its own rather than a mode of [AgentSession]: that class is a hands-free session
 * end to end (its socket lifecycle, reconnect policy and teardown are tied to the microphone, the audio
 * route, the voice service and the crash monitor), and every one of those would have needed a guard to
 * keep a text chat from starting it. What is shared is the protocol code, the relay HTTP client, and the
 * transcript: the words of a text chat go through [Host.pushTranscript] into the one log voice turns use.
 *
 * Only one /agent socket exists at a time: [AgentSession.start] calls [stop] first, and [send] refuses
 * while hands-free is on.
 */
class TextChatSession(
    private val scope: CoroutineScope,
    private val host: Host,
    private val clientInfo: () -> ClientInfo,
    /** Where the grace period before an idle socket closes comes from (a test shortens it). */
    private val graceMs: Long = 30_000,
    private val reconnectDelayMs: Long = 400,
    /** How long a relay may say nothing while an answer is awaited before the link counts as dropped. */
    private val silenceMs: Long = 90_000,
) {
    /** What the text chat needs from the session that owns the transcript and the phone. */
    interface Host {
        /** A chat turn, into the log voice turns use. */
        fun pushTranscript(speaker: Speaker, text: String, final: Boolean, turnId: String, deliveryId: String)
        /** A reply the relay left partial (the link ended, or the turn ended without its final) is kept as it was shown. */
        fun finishTurn(turnId: String)
        /** Hands-free (a voice session) is on or starting: no text socket may be open. */
        fun voiceActive(): Boolean
        /** Typing is locked: moving at walking pace or faster, or a crash check-in. */
        fun typingLocked(): Boolean
        fun memory(): SessionMemory
        /** The rider's chosen voice backend, as a voice session sends it; null when none was picked. */
        fun voiceProvider(): String?
        /**
         * A recent last-known position, good enough for the weather, or null. Never prompts: null when location
         * permission is not already granted.
         */
        fun lastFix(): Pair<Double, Double>?
        /**
         * One current-location request (no stream, no service, no prompt), answered through [onFix] once: with null
         * when the permission is missing, location is off, or no fix comes in time. Returns what cancels it, after
         * which there is no answer.
         */
        fun requestFix(onFix: (Pair<Double, Double>?) -> Unit): () -> Unit
        /** The relay refused the credential this chat presented: the sign-in flow takes over. */
        fun credentialRefused(route: CrashRoute)
        /** A device.command; the host carries it out and answers through [send]. */
        fun deviceCommand(event: AgentEvent.DeviceCommand, isCurrent: () -> Boolean, send: (String) -> Boolean)
    }

    data class ClientInfo(val appVersion: String, val gitCommit: String, val deviceLabel: String)

    enum class Link { IDLE, CONNECTING, READY }
    enum class Delivery {
        /** Waiting for the socket (or for session.started) before it goes. */
        SENDING,
        /** On the wire; the relay's echo of it has not come. */
        SENT,
        /** Not delivered: tap to retry. The text is kept. */
        FAILED
    }
    enum class FailureReason { NETWORK, SIGN_IN, UNAVAILABLE, REFUSED }

    /** A typed message that the relay has not echoed yet. Once echoed it is a turn of the transcript. */
    data class Outgoing(
        val id: Long,
        val text: String,
        val delivery: Delivery,
        val reason: FailureReason? = null,
        /** Times it was put on the wire or tried to; a second drop gives up on it. */
        val attempts: Int = 0
    )

    data class State(
        val link: Link = Link.IDLE,
        val outgoing: List<Outgoing> = emptyList(),
        /** A turn was sent and its answer has not begun: the typing indicator shows. */
        val waiting: Boolean = false,
        /** Something to say in the chat itself: a relay error, or why it cannot be reached. */
        val notice: String? = null,
        /** The last rider turn the relay took but never answered before the link dropped: tap to ask again. */
        val unanswered: String? = null,
        /** A turn is on the wire and its answer has not ended (its final, `ready`, an error or the link's end). */
        val answering: Boolean = false,
        /** This connection's relay takes `reply.stop`, and no stop is under way. */
        val stoppable: Boolean = false
    ) {
        /** The answer under way can be stopped now: the Stop button shows in place of Send. */
        val canStop: Boolean get() = stoppable && answering
    }

    private val _state = MutableStateFlow(State())
    val state: StateFlow<State> = _state.asStateFlow()

    private val lock = Any()
    private var socket: WebSocket? = null
    private var latest: WebSocket? = null
    private var closedSocket: WebSocket? = null
    private var httpClient: OkHttpClient? = null
    private var httpSelfSigned = false
    private var endpoint = RelayEndpoint("", "")
    private var allowSelfSigned = false
    private var resumeId: String? = null
    private var memory: SessionMemory? = null
    private var sequence = 0L
    /** An echoed turn is waiting for its answer. */
    private var awaitingAnswer: String? = null
    /** The one reconnect a drop is given; cleared when the relay echoes a turn or the rider acts. */
    private var reconnected = false
    private var graceJob: Job? = null
    private var reconnectJob: Job? = null
    private var present = false
    /** This connection's one position: [fix] once known, [fixSent] once the relay has it, [started] after session.started. */
    private var fix: Pair<Double, Double>? = null
    private var fixSent = false
    private var started = false
    private var fixRequest: Any? = null
    private var cancelFix: (() -> Unit)? = null
    private val commandIds = linkedSetOf<String>()
    /** This connection's relay takes `reply.stop`. */
    private var replyStop = false
    /** A `reply.stop` was sent and its `ready` has not come; [stopped] are the messages on the wire then. */
    private var stopping = false
    private var stopped = emptySet<Long>()
    /** The reply shown partial (`final: false`) and not yet ended. */
    private var partialTurn: String? = null
    private var watchdogJob: Job? = null

    /** Whether a text socket is open or opening. */
    val connected: Boolean get() = synchronized(lock) { socket != null }

    /**
     * Sends [text] as a typed turn, connecting first when there is no socket. True when the message was
     * taken (the draft then clears); it shows at once as sending. False when it cannot be sent now: a
     * voice session is on, typing is locked, or there is nothing to send.
     */
    fun send(text: String, relay: RelayEndpoint, allowSelfSignedTls: Boolean): Boolean {
        if (host.voiceActive() || host.typingLocked()) return false
        val clean = cleanTypedText(text) ?: return false
        synchronized(lock) {
            // Again under the lock: hands-free may have started since, and its stop() found no socket to close.
            if (host.voiceActive()) return false
            reconnected = false
            useRelay(relay, allowSelfSignedTls)
            val message = Outgoing(++sequence, clean, Delivery.SENDING)
            // A failed copy of the same words is replaced by this one, so asking again never leaves two to send.
            _state.update { it.copy(outgoing = it.outgoing.filterNot { o -> o.delivery == Delivery.FAILED && o.text == clean } + message, notice = null, unanswered = null) }
            flushOrConnect()
        }
        return true
    }

    /** Sends a failed message again, once the rider asks. */
    fun retry(id: Long, relay: RelayEndpoint, allowSelfSignedTls: Boolean) {
        if (host.voiceActive() || host.typingLocked()) return
        synchronized(lock) {
            if (host.voiceActive()) return
            if (_state.value.outgoing.none { it.id == id && it.delivery == Delivery.FAILED }) return
            reconnected = false
            useRelay(relay, allowSelfSignedTls)
            _state.update { s ->
                s.copy(notice = null, outgoing = s.outgoing.map { if (it.id == id) it.copy(delivery = Delivery.SENDING, reason = null, attempts = 0) else it })
            }
            flushOrConnect()
        }
    }

    /** Asks again for a turn the relay took but never answered. */
    fun retryUnanswered(relay: RelayEndpoint, allowSelfSignedTls: Boolean): Boolean {
        val text = _state.value.unanswered ?: return false
        return send(text, relay, allowSelfSignedTls)
    }

    /** Takes a failed message back out of the queue (the rider copied it or gave up). */
    fun discard(id: Long) = synchronized(lock) { _state.update { s -> s.copy(outgoing = s.outgoing.filterNot { it.id == id }) } }

    /**
     * Stops the answer under way ([State.canStop]): sends `reply.stop` once, and the chat is quiet again at once. The
     * relay sends what was shown as the reply's final, then `ready`; neither makes the stopped turn unanswered or failed.
     */
    fun stopReply(): Boolean = synchronized(lock) {
        val current = socket ?: return false
        if (!_state.value.canStop || !started) return false
        if (!current.send(buildReplyStop())) return false
        stopping = true
        stopped = _state.value.outgoing.filter { it.delivery == Delivery.SENT }.map { it.id }.toSet()
        // A stopped turn is not one to ask again.
        awaitingAnswer = null
        _state.update { it.copy(waiting = false, answering = false, stoppable = false) }
        true
    }

    /**
     * The Chat card is open and the app in front ([present]) or not. An open socket is kept only while it is;
     * leaving or backgrounding closes it after a short grace, later if an answer is still on its way.
     */
    fun setPresent(present: Boolean) = synchronized(lock) {
        this.present = present
        graceJob?.cancel()
        graceJob = null
        if (present || socket == null) return
        graceJob = scope.launch {
            delay(graceMs)
            // A reply being written is let finish, for a little longer.
            if (_state.value.waiting || _state.value.answering) delay(graceMs * 2)
            synchronized(lock) { if (!this@TextChatSession.present) closeOwing(failUnsent = true) }
        }
    }

    /** Ends the text chat now: voice starts, the app signs out, the relay changes. Nothing reconnects. */
    fun stop() = synchronized(lock) {
        graceJob?.cancel(); reconnectJob?.cancel()
        closeSocket()
        _state.update { s ->
            s.copy(
                link = Link.IDLE, waiting = false,
                // What never went is kept to be tried again, with its text.
                outgoing = s.outgoing.map { if (it.delivery == Delivery.FAILED) it else it.copy(delivery = Delivery.FAILED, reason = FailureReason.NETWORK) }
            )
        }
    }

    /** The last signed-in account the chat belonged to; null until one signs in. */
    private var lastOwner: String? = null

    /**
     * The account behind the chat changed ([owner] null: signed out). The socket closes and the relay's conversation
     * goes. Unsent text stays only for the same account signing back in, or for words typed signed out before the
     * first sign-in; it never moves from one account to another (A to B, or A to nobody to B).
     */
    fun ownerChanged(owner: String?) = synchronized(lock) {
        stop()
        resumeId = null; memory = null; awaitingAnswer = null
        if (owner == null) return
        val keeps = lastOwner == null || lastOwner == owner
        lastOwner = owner
        if (!keeps) _state.value = State()
    }

    /** The rider chose another voice backend: the open chat ends, and the next message starts a new conversation with it. */
    fun voiceProviderChanged() = synchronized(lock) {
        if (socket == null) { resumeId = null; memory = null; return }
        stop()
        resumeId = null; memory = null; awaitingAnswer = null
    }

    /** The app language changed: the open chat ends and the next message starts a new conversation in it. */
    fun languageChanged() = voiceProviderChanged()

    /** Forgets the conversation's relay-side id and what is unsent: another account, a sign-out, a cleared chat. */
    fun forget() = synchronized(lock) {
        stop()
        resumeId = null; memory = null; awaitingAnswer = null
        _state.value = State()
    }

    // ---- connecting ------------------------------------------------------------------------------

    private fun useRelay(relay: RelayEndpoint, selfSigned: Boolean) {
        if (relay != endpoint || selfSigned != allowSelfSigned) {
            // Another relay or credential is another conversation.
            if (relay.url != endpoint.url || relay.token != endpoint.token) { resumeId = null; memory = null }
            // What has not gone yet goes on the new connection; what is on the wire stays with the old one.
            if (socket != null) closeOwing(failUnsent = false)
        }
        endpoint = relay
        allowSelfSigned = selfSigned
    }

    private fun clientFor(selfSigned: Boolean): OkHttpClient {
        val existing = httpClient
        if (existing != null && httpSelfSigned == selfSigned) return existing
        return relayHttpClient(selfSigned) { pingInterval(20, TimeUnit.SECONDS) }.also { httpClient = it; httpSelfSigned = selfSigned }
    }

    /** Puts every waiting message on the wire if the socket is ready, else opens one. Under [lock]. */
    private fun flushOrConnect() {
        val current = socket
        if (current != null && _state.value.link == Link.READY) {
            // Location may have been off, or not allowed, when the chat connected: each message looks again until it is known.
            lookForFix()
            sendLateFix(current)
            transmitWaiting(current)
            return
        }
        if (current == null) connect()
    }

    private fun connect() {
        val request = runCatching {
            Request.Builder().url(endpoint.url).apply { endpoint.authorization?.let { header("Authorization", it) } }.build()
        }.getOrElse {
            Log.w(TAG, "Invalid relay URL", it)
            failWaiting(FailureReason.REFUSED, tr(Str.STATUS_RELAY_BAD))
            return
        }
        _state.update { it.copy(link = Link.CONNECTING) }
        dropFix()
        fix = null; fixSent = false; started = false
        lookForFix()
        val created = clientFor(allowSelfSigned).newWebSocket(request, listener())
        socket = created
        latest = created
        stopping = false; stopped = emptySet(); replyStop = false
        heard(created)
    }

    private fun listener() = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            synchronized(lock) {
                if (webSocket !== socket) return
                val info = clientInfo()
                if (fix != null) fixSent = true
                webSocket.send(
                    buildSessionStart(
                        voiceGender = VoiceGender.FEMALE,
                        voicePersonality = null,
                        rideMode = RideMode.NAVIGATION,
                        scenario = DemoScenario.COMMUTE,
                        lat = fix?.first, lon = fix?.second,
                        testerId = "android-native",
                        testerRegion = TimeZone.getDefault().id,
                        appVersion = info.appVersion,
                        gitCommit = info.gitCommit,
                        deviceLabel = info.deviceLabel,
                        browserLanguage = java.util.Locale.getDefault().toLanguageTag(),
                        networkType = "android-native",
                        memory = memory ?: host.memory(),
                        voiceProvider = host.voiceProvider(),
                        language = io.github.henrycooper86.max.ui.Localization.language.wire,
                        resume = resumeId,
                        modality = "text"
                    )
                )
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val event = runCatching { parseAgentEvent(text) }.getOrNull() ?: return
            handleEvent(event, webSocket)
        }

        // The relay sends no audio to a text chat; any that arrives is ignored, never played.
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = Unit

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            socketEnded(webSocket, code, null)
            runCatching { webSocket.close(1000, null) }
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = socketEnded(webSocket, code, null)

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            Log.w(TAG, "Text chat socket failure", t)
            socketEnded(webSocket, 0, response?.code)
        }
    }

    // ---- events ----------------------------------------------------------------------------------

    internal fun handleEvent(event: AgentEvent, source: WebSocket) {
        synchronized(lock) {
            if (source !== socket) return
            // Any word from the relay shows the link is alive.
            heard(source)
            when (event) {
                is AgentEvent.SessionStarted -> {
                    // A relay that did not honor the modality has started a voice session: never leave one running.
                    if (event.modality != "text") {
                        failWaiting(FailureReason.UNAVAILABLE, tr(Str.TEXT_CHAT_UNAVAILABLE))
                        closeSocket()
                        return
                    }
                    resumeId = event.resume
                    started = true
                    replyStop = event.capabilities.replyStop
                    sendLateFix(source)
                    _state.update { it.copy(link = Link.READY, stoppable = replyStop) }
                    transmitWaiting(source)
                }
                is AgentEvent.Status -> when (event.state) {
                    // What the relay says before it has the stop does not bring the dots back.
                    "thinking", "hearing" -> if (!stopping) _state.update { it.copy(waiting = true, answering = true) }
                    "ready" -> {
                        // The turn is over: a reply left partial is kept as it was shown.
                        settlePartial()
                        if (stopping) endStop()
                        // A ready at the start of the session, or before the echo of a message just sent, is not the
                        // end of that message's turn: the dots stay while something is still on its way.
                        if (_state.value.outgoing.none { it.delivery == Delivery.SENDING || it.delivery == Delivery.SENT }) {
                            _state.update { it.copy(waiting = false, answering = false) }
                        }
                    }
                }
                is AgentEvent.Transcript -> {
                    // Another reply ends one left partial, as the log does for the turn before a new one.
                    if (event.speaker == Speaker.AGENT && partialTurn != null && partialTurn != event.turnId) settlePartial()
                    host.pushTranscript(event.speaker, event.text, event.final, event.turnId, event.deliveryId)
                    when {
                        event.speaker == Speaker.RIDER && event.final -> {
                            reconnected = false
                            val echoed = echoOf(_state.value.outgoing, event.text)
                            // The echo of a message that was on the wire when the rider stopped: its answer is not awaited.
                            val wasStopped = stopping && echoed != null && echoed.id in stopped
                            if (!wasStopped) awaitingAnswer = event.text
                            _state.update { s ->
                                s.copy(
                                    outgoing = if (echoed == null) s.outgoing else s.outgoing.filterNot { it.id == echoed.id },
                                    waiting = s.waiting || !wasStopped, answering = s.answering || !wasStopped
                                )
                            }
                        }
                        event.speaker == Speaker.AGENT -> {
                            if (event.final) awaitingAnswer = null
                            // A relay marks partials `final: false` and ends the reply with one final; an older one leaves
                            // `final` out, so each part reads as final. The dots go once reply text shows either way.
                            if (!event.final) partialTurn = event.turnId else if (partialTurn == event.turnId) partialTurn = null
                            _state.update { s ->
                                s.copy(
                                    waiting = false, unanswered = null,
                                    answering = if (event.final) s.outgoing.any { it.delivery == Delivery.SENT } else s.answering || !stopping
                                )
                            }
                        }
                    }
                }
                is AgentEvent.ErrorEvent -> {
                    // An echoed turn that got an error instead of an answer is offered to ask again; it is no longer awaited.
                    val echoed = awaitingAnswer
                    awaitingAnswer = null
                    settlePartial()
                    // A refused turn never gets an echo: what was sent for it is given back, to try again. The relay takes
                    // typed turns in order, so it is the oldest on the wire; a newer one may still be taken. Should the
                    // refused one be echoed after all, the echo takes it out of the failed ones (see [echoOf]).
                    val refused = _state.value.outgoing.firstOrNull { it.delivery == Delivery.SENT }?.id
                    _state.update { s ->
                        val outgoing = s.outgoing.map { if (it.id == refused) it.copy(delivery = Delivery.FAILED, reason = FailureReason.REFUSED) else it }
                        s.copy(
                            notice = event.message, waiting = false, unanswered = echoed ?: s.unanswered, outgoing = outgoing,
                            answering = outgoing.any { it.delivery == Delivery.SENT }
                        )
                    }
                }
                is AgentEvent.SessionMemoryUpdate -> memory = event.memory
                is AgentEvent.DeviceCommand -> {
                    val answerTo = source
                    host.deviceCommand(event, isCurrent = { answerTo === socket }, send = { answerTo.send(it) })
                }
                is AgentEvent.ToolCall -> {
                    val reply = unexpectedToolCallReply(event) ?: return
                    if (commandIds.add("tool:${event.callId}")) source.send(reply)
                }
                is AgentEvent.SessionEnded -> {
                    // The relay ended this conversation on purpose: the next message starts a new one.
                    resumeId = null; memory = null; awaitingAnswer = null
                    // It closes with 4001 next, after which nothing reconnects on its own (docs/protocol.md, session.ended):
                    // back to "not connected" now, quietly, and a message it never echoed is given back to retry by tap.
                    closeOwing(failUnsent = true)
                }
                else -> Unit
            }
            if (commandIds.size > 512) commandIds.remove(commandIds.first())
        }
    }

    /**
     * The outgoing message this echo is of: a sent one with its words, else a failed one with its words (marked failed
     * by an error, then taken after all: it must not be sent again), else the oldest sent.
     */
    private fun echoOf(outgoing: List<Outgoing>, echo: String): Outgoing? =
        outgoing.firstOrNull { it.delivery == Delivery.SENT && it.text == echo }
            ?: outgoing.firstOrNull { it.delivery == Delivery.FAILED && it.text == echo }
            ?: outgoing.firstOrNull { it.delivery == Delivery.SENT }

    /** Puts each waiting message on the wire, oldest first. Under [lock]. */
    private fun transmitWaiting(target: WebSocket) {
        val waiting = _state.value.outgoing.filter { it.delivery == Delivery.SENDING }
        for (message in waiting) {
            val payload = buildTextInput(message.text) ?: continue
            val sent = target.send(payload)
            _state.update { s ->
                s.copy(
                    outgoing = s.outgoing.map {
                        if (it.id == message.id) it.copy(delivery = if (sent) Delivery.SENT else Delivery.FAILED, reason = if (sent) null else FailureReason.NETWORK, attempts = it.attempts + 1) else it
                    },
                    waiting = s.waiting || sent, answering = s.answering || sent
                )
            }
            if (!sent) return
            heard(target)
        }
    }

    // ---- ends ------------------------------------------------------------------------------------

    private fun socketEnded(ended: WebSocket, code: Int, httpStatus: Int?) {
        synchronized(lock) {
            if (ended !== socket) return
            if (ended === closedSocket) return
            closedSocket = ended
            dropFix()
            settlePartial()
            watchdogJob?.cancel()
            stopping = false
            socket = null
            latest = null
            _state.update { it.copy(link = Link.IDLE, waiting = false, answering = false, stoppable = false) }
            val refused = CrashRoute(endpoint.url, endpoint.token)
            when {
                code == AgentSession.UNAUTHORIZED_CLOSE_CODE || httpStatus == 401 -> {
                    failWaiting(FailureReason.SIGN_IN, tr(Str.STATUS_LOGIN_REQUIRED))
                    host.credentialRefused(refused)
                }
                code == AgentSession.USAGE_LIMIT_CLOSE_CODE -> failWaiting(FailureReason.REFUSED, tr(Str.STATUS_MINUTES_USED_UP))
                code == AgentSession.IDLE_CLOSE_CODE && nothingOwed() -> Unit // normal: not connected, no error
                httpStatus != null && httpStatus != 101 && !upgradeRefusalIsTemporary(httpStatus) ->
                    failWaiting(FailureReason.REFUSED, tr(Str.STATUS_RELAY_REFUSED, "status" to httpStatus))
                else -> dropped()
            }
        }
    }

    /** No message is on its way and no answer is awaited. */
    private fun nothingOwed(): Boolean = _state.value.outgoing.none { it.delivery != Delivery.FAILED } && awaitingAnswer == null

    /**
     * The link dropped. A message the relay never echoed is sent again once, after a reconnect (it cannot have been
     * taken). A turn it had echoed is not: it is marked to ask again by tap, so no turn is sent twice unseen.
     */
    private fun dropped() {
        val echoed = awaitingAnswer
        awaitingAnswer = null
        val owed = _state.value.outgoing.any { it.delivery == Delivery.SENDING || it.delivery == Delivery.SENT }
        if (echoed != null) _state.update { it.copy(unanswered = echoed) }
        if (!owed) return
        if (reconnected) { failWaiting(FailureReason.NETWORK, null); return }
        reconnected = true
        _state.update { s -> s.copy(outgoing = s.outgoing.map { if (it.delivery == Delivery.SENT) it.copy(delivery = Delivery.SENDING) else it }) }
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(reconnectDelayMs)
            synchronized(lock) { if (socket == null && !host.voiceActive()) connect() else if (host.voiceActive()) failWaiting(FailureReason.NETWORK, null) }
        }
    }

    /** Marks every message not yet delivered as failed (kept, to retry), with an optional line for the chat. */
    private fun failWaiting(reason: FailureReason, notice: String?) {
        _state.update { s ->
            s.copy(
                waiting = false,
                notice = notice ?: s.notice,
                outgoing = s.outgoing.map { if (it.delivery == Delivery.FAILED) it else it.copy(delivery = Delivery.FAILED, reason = reason) }
            )
        }
    }

    /** Looks for this connection's position, unless it is known or already being looked for. Under [lock]. */
    private fun lookForFix() {
        if (fix != null || fixRequest != null) return
        fix = runCatching { host.lastFix() }.getOrNull()
        if (fix != null) return
        // The answer may come before requestFix has returned.
        val asked = Any()
        fixRequest = asked
        val cancel = runCatching { host.requestFix { position -> onFix(position, asked) } }
        if (fixRequest !== asked) return
        if (cancel.isFailure) fixRequest = null else cancelFix = cancel.getOrNull()
    }

    /** The one-shot answered: a position is held until the session has started, then sent once. Under no lock yet. */
    private fun onFix(position: Pair<Double, Double>?, asked: Any) {
        synchronized(lock) {
            if (fixRequest !== asked) return
            fixRequest = null
            cancelFix = null
            if (fix == null) fix = position
            val current = socket ?: return
            if (started) sendLateFix(current)
        }
    }

    private fun sendLateFix(target: WebSocket) {
        val position = fix ?: return
        if (fixSent || !started) return
        fixSent = true
        target.send(buildLocationUpdate(position.first, position.second, null))
    }

    private fun dropFix() {
        fixRequest = null
        cancelFix?.let { runCatching { it() } }
        cancelFix = null
    }

    private fun closeSocket() {
        dropFix()
        val current = socket ?: return
        settlePartial()
        watchdogJob?.cancel()
        stopping = false
        socket = null
        latest = null
        closedSocket = current
        runCatching { current.close(1000, "chat closed") }
        _state.update { it.copy(link = Link.IDLE, waiting = false, answering = false, stoppable = false) }
    }

    /**
     * Closes the socket on purpose while something may be owed on it, and leaves nothing waiting on a socket that is
     * gone. A message on the wire and not echoed is given back to retry by tap: the relay may have taken it, so it
     * never goes again on its own. With [failUnsent] so is one not sent yet; without, it goes on the next connection.
     * An echoed turn still awaiting its answer is offered to ask again. Under [lock].
     */
    private fun closeOwing(failUnsent: Boolean) {
        val echoed = awaitingAnswer
        awaitingAnswer = null
        closeSocket()
        _state.update { s ->
            s.copy(
                unanswered = echoed ?: s.unanswered,
                outgoing = s.outgoing.map {
                    if (it.delivery == Delivery.SENT || (failUnsent && it.delivery == Delivery.SENDING)) it.copy(delivery = Delivery.FAILED, reason = FailureReason.NETWORK) else it
                }
            )
        }
    }

    /** The relay has the stop: a message that was on the wire then and was never taken is given back to retry. Under [lock]. */
    private fun endStop() {
        stopping = false
        awaitingAnswer = null
        val left = stopped
        stopped = emptySet()
        _state.update { s ->
            s.copy(
                stoppable = replyStop,
                outgoing = s.outgoing.map { if (it.id in left && it.delivery == Delivery.SENT) it.copy(delivery = Delivery.FAILED, reason = FailureReason.NETWORK) else it }
            )
        }
    }

    /** A reply left partial is ended in the log as it was shown. Under [lock]. */
    private fun settlePartial() {
        val turn = partialTurn ?: return
        partialTurn = null
        host.finishTurn(turn)
    }

    /**
     * The relay was heard from on [target]: the silence starts over. No event at all for [silenceMs] while an answer is
     * awaited is taken for a dropped link (a relay that stays connected and says nothing) and goes the way of a drop.
     * Under [lock].
     */
    private fun heard(target: WebSocket) {
        watchdogJob?.cancel()
        watchdogJob = scope.launch {
            delay(silenceMs)
            synchronized(lock) {
                if (target !== socket) return@synchronized
                val s = _state.value
                if (!s.waiting && !s.answering && s.outgoing.none { it.delivery == Delivery.SENDING || it.delivery == Delivery.SENT }) return@synchronized
                Log.w(TAG, "No word from the relay for ${silenceMs}ms while an answer is awaited")
                closeSocket()
                dropped()
            }
        }
    }

    private companion object {
        const val TAG = "TextChatSession"
    }
}

/** A device command asked of a text chat that this phone cannot carry out silently: answered, never ignored. */
internal fun textChatUnsupportedCommand(commandId: String): String = DeviceResult.unsupported("text.chat").json(commandId)
