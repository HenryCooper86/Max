package io.github.henrycooper86.max.crash

import io.github.henrycooper86.max.agent.reconnectDelayMs
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import io.github.henrycooper86.max.ui.tr
import io.github.henrycooper86.max.ui.Str

import org.json.JSONObject
import java.util.Locale
import java.util.UUID

/** From check-in to resolution: the phases in which an incident is under way and its screen is on top. */
val CrashPhase.incident: Boolean get() = this == CrashPhase.CHECK_IN || this == CrashPhase.ALARM || this == CrashPhase.ESCALATED

data class CrashSettings(val contact: String = "", val optIn: Boolean = false, val callContact: Boolean = false, val logOnly: Boolean = false)
data class CrashUi(val phase: CrashPhase = CrashPhase.ARMED, val remaining: Int = 0, val message: String? = null, val coordinate: String? = null,
    /** The contact may not know it was a false alarm (a cancel owed to them could not go out): shown until it goes or the rider dismisses it. */
    val notice: String? = null)

/** The relay's HTTP endpoints for a crash event that cannot go over a started voice session (docs/protocol.md). */
enum class CrashPost(val path: String) { ALERT("/crash/alert"), CANCEL("/crash/cancel") }

/** What came of one POST of a crash event. */
sealed interface CrashPostResult {
    /** 200 with a crash.ack body: handled exactly as a crash.ack from the socket. */
    data class Acked(val incidentId: String, val status: String, val detail: String?) : CrashPostResult
    /** 204: the relay took a cancel. */
    data object Taken : CrashPostResult
    /** 400: the body is not a crash event the relay will ever take, so it is not sent again. */
    data object Rejected : CrashPostResult
    /** 401/403: the credential is refused, so it is not presented again. */
    data object Unauthorized : CrashPostResult
    /** 429, 5xx, an unreadable answer or no answer at all: the alert's cadence tries again. */
    data object Retry : CrashPostResult

    companion object {
        /** Reads an answer: [status] is null when the request never got one. */
        fun of(status: Int?, body: String?): CrashPostResult = when (status) {
            200 -> runCatching { JSONObject(body ?: "") }.getOrNull()
                ?.takeIf { it.optString("type") == "crash.ack" && it.optString("incidentId").isNotEmpty() }
                ?.let { Acked(it.optString("incidentId"), it.optString("status"), it.optString("detail").ifEmpty { null }) }
                ?: Retry
            204 -> Taken
            400 -> Rejected
            401, 403 -> Unauthorized
            else -> Retry
        }
    }
}

/** Seconds until an unacknowledged alert is sent again after [attempt] tries: the relay socket's reconnect cadence. */
internal fun crashAlertRetryDelayS(attempt: Int): Double = reconnectDelayMs(attempt) / 1000.0

/** How long a cancel the relay has not taken is sent again before it is given up. */
internal const val CRASH_CANCEL_GIVE_UP_S = 600.0

/**
 * The relay and credential a crash event goes to. An alert keeps the pair it was first sent with,
 * and its cancel follows it there, whatever the rider has set since.
 */
data class CrashRoute(val url: String, val token: String)

/**
 * One incident's delivery: the single record everything about it is read from (where its alert goes,
 * whether the relay took it, whether the rider called it off, whether that cancel landed, and what was
 * said). It is kept after the incident ends while an answer about it can still come.
 */
private class IncidentRecord(val id: String,
    /** The relay and credential the alert was first sent with: everything of the incident goes to that relay. */
    val origin: CrashRoute,
    /** When help began to be called. */
    val startedAt: Double,
    /** The same moment by the wall clock, kept on disk with an owed cancel. */
    val startedWall: Long) {
    /**
     * When the alert first left the phone with [origin], in the order things happened (see [CrashController]'s
     * acceptances): a cancel moves only to a credential its relay accepted after that, even within the same tick.
     */
    var firstUsed: Long? = null
    /** Brought back from disk after the app was gone: its cancel goes with the credential the app has for its relay. */
    var needsCredential = false
    /** Brought back from disk: its notice is already up, so a refusal of its cancel never asks for a sign-in. */
    var restored = false
    /** The alert's body once the location is in; null before that. */
    var alert: String? = null
    /** No more alert attempts: answered, rejected, called off or over (a refusal only pauses it). */
    var alertStopped = false
    /** The alert left the phone (a socket send or a POST), so the relay may have it. */
    var alertSent = false
    /** The relay answered the alert (any status): the contact may have been told. */
    var taken = false
    /** The relay said it will never take this alert (400). */
    var rejected = false
    var alertAttempts = 0
    var alertNextAt: Double? = null
    /** Socket sends of the alert: after two with no answer every attempt is also posted. */
    var alertSocketSends = 0
    /** The alert POST in flight, if any: one at a time. */
    var alertPosting: Any? = null
    /** The line saying how the alert went (the relay's answer, or its refusal of the body) has been said. */
    var outcomeSaid = false
    /** The call-for-help line (signed out, or call by hand) has been said aloud: once per incident, while the crash screen shows it at each refusal. */
    var manualLineSaid = false
    /** When the rider called it off; null while not. */
    var cancelledAt: Double? = null
    var cancelledWall = 0L
    /** The credential the cancel goes with: the origin's, or a newer one its relay accepted after that was refused. */
    var cancelRoute = origin
    /** A cancel POST was taken (204). */
    var cancelLanded = false
    /** The cancel will not be sent again: refused for good (400) or its 10 minutes are over. */
    var cancelEnded = false
    /** Refused while the relay had not answered the alert: dropped, unless an answer turns up after all. */
    var cancelDropped = false
    var cancelAttempts = 0
    var cancelNextAt = 0.0
    /** The cancel POST in flight, if any: one at a time. */
    var cancelPosting: Any? = null
    /** The rider was told the contact may not know it was a false alarm. */
    var riderTold = false
    /** The rider put that notice away. */
    var noticeDismissed = false
    /** Told while another incident was open: its line waits until none is, and only while the notice is up. */
    var toldLineHeld = false
    /** When the incident ended; null while it is open. */
    var endedAt: Double? = null

    val cancelJson: String get() = JSONObject().put("type", "crash.cancel").put("incidentId", id).toString()
    /** Called off while the relay has, or may have, the alert: the cancel must reach it. */
    val cancelOwed: Boolean get() = cancelledAt != null && !cancelLanded && !cancelEnded &&
        (taken || (alertSent && !rejected && !cancelDropped))
    /** The notice that the contact may not know is still up. */
    val noticeUp: Boolean get() = riderTold && !cancelLanded && !noticeDismissed
}

/**
 * An owed cancel as kept on disk, so it survives the app: never the credential, never the contact.
 * [relay] is the address the alert went to; the times are the wall clock's. [dismissed]: the rider put
 * its notice away, so it is tried again without showing it. [told]: the rider was told the contact may
 * not know; one past its 10 minutes that was not (a POST of it was still out when they ended) is
 * given up, and told, on the next launch.
 */
data class OwedCancel(val incidentId: String, val relay: String, val startedWall: Long, val cancelledWall: Long,
    val dismissed: Boolean = false, val told: Boolean = true)

/** At most this many crash POSTs go out in any minute, whatever else is going on. */
internal const val CRASH_POSTS_PER_MINUTE = 30

/** The statuses a crash.ack may carry; anything else is not an answer. */
private val ACK_STATUSES = setOf("notified", "failed", "unconfigured")

/**
 * All methods are confined to the main thread by the runtime. Async location uses incident ownership.
 * [send] writes an event to the voice socket and is true only when a session is started on it with
 * the event's [CrashRoute]; [post] sends it to that route's HTTP endpoints, whose answer comes back
 * on the main thread. [route] is the pair the app presents now: a new alert takes it.
 *
 * Delivery (the rule both phone apps follow):
 * - An alert goes on the socket when a session is started there with its pair, and by POST when not,
 *   or once two socket sends have had no crash.ack (a socket can look ready and be dead). It is sent
 *   again on the reconnect cadence until the first answer, which is the incident's ack.
 * - A cancel is POSTed to the relay and credential that took its alert until a POST is taken (204)
 *   or refused for good (400), for up to [CRASH_CANCEL_GIVE_UP_S]; one whose POST is still out then
 *   is waited for, since the relay may yet take it, and given up when it answers otherwise.
 *   A socket gives no answer to a cancel, so a socket send never settles one. Each incident's cancel
 *   runs on its own and never holds up a later alert.
 * - A pair the relay refused (401/403 on a crash post, 401 on the socket upgrade, close 1008) is not
 *   used again until the relay accepts it: a session started on it, a sign-in there, or a crash post
 *   it took. A refusal never un-sends an alert the relay answered: its cancel stays owed, the rider is
 *   told at once that the contact may not know it was a false alarm, and it goes out with the next
 *   credential that relay accepts. An answer that comes after the crash screen said the sign-in was
 *   refused still wins, and one that comes after the rider called the incident off makes its cancel owed.
 * - A cancel that cannot land (given up, or refused for good) after the relay answered the alert is
 *   told to the rider the same way. No more than [CRASH_POSTS_PER_MINUTE] crash POSTs go out in a minute.
 * Neither path starts or keeps a voice session.
 */
class CrashController(private val now: () -> Double, private val wall: () -> Long,
    private val settings: () -> CrashSettings, private val locate: ((Pair<Double, Double>?) -> Unit) -> Unit,
    private val speak: (String) -> Unit, private val siren: (Boolean) -> Unit, private val send: (String, CrashRoute) -> Boolean,
    private val publish: (CrashUi) -> Unit, private val resolved: () -> Unit,
    private val tuning: CrashTuning = CrashTuning(),
    private val post: (CrashPost, String, CrashRoute, (CrashPostResult) -> Unit) -> Unit = { _, _, _, _ -> },
    private val route: () -> CrashRoute = { CrashRoute("", "") },
    /** The relay refused, on a crash post, the pair the app still presents: the rider is to sign in again. */
    private val refused: (CrashRoute) -> Unit = {},
    /** The relay accepted a pair (a session started on it, a sign-in there, a crash post it took). */
    private val accepted: (CrashRoute) -> Unit = {},
    /** A check-in has just begun: what was under way gives way to the crash screen. */
    private val checkIn: () -> Unit = {},
    /** The incident was called off: what it is saying stops. */
    private val hush: () -> Unit = {},
    /** Owed cancels kept from before the app last went away. */
    restored: List<OwedCancel> = emptyList(),
    /** Keeps the owed cancels on disk; called whenever the set changes. */
    private val store: (List<OwedCancel>) -> Unit = {}) {
    @Volatile var state = CrashState(); private set
    var armed = false; private set
    /** The open incident once help is being called; null before that and once it is over. */
    private var current: IncidentRecord? = null
    /** Incidents whose cancel, or a late answer about them, may still matter; oldest first. */
    private val records = mutableListOf<IncidentRecord>()
    /** The open incident's alert while it is still being sent. */
    val pending: String? get() = current?.takeIf { !it.alertStopped }?.alert
    val incidentId: String? get() = current?.id
    private var sentAt: Double? = null
    private var message: String? = null
    private var coordinate: String? = null
    /** Pairs refused, not used again until the relay accepts them. */
    private val refusedRoutes = mutableSetOf<CrashRoute>()
    /**
     * When the relay last accepted each pair it has not refused since, in the order things happened (an alert's
     * first send counts in the same order): an owed cancel may go with a newer one at its relay.
     */
    private val acceptedRoutes = mutableMapOf<CrashRoute, Long>()
    private var order = 0L
    /** Pairs the rider signed out of on purpose: a refusal of one never asks for a sign-in. */
    private val endedByRider = mutableSetOf<CrashRoute>()
    private var simulation = false
    /** When each crash POST of the last minute went. */
    private val postTimes = ArrayDeque<Double>()
    /** What is on disk now. */
    private var stored: List<OwedCancel> = restored

    init {
        // A cancel owed when the app went away: its notice is up whatever comes of it, and within its 10
        // minutes it is tried again with the credential the app has for its relay.
        for (owed in restored) {
            val ago = { wallMs: Long -> (wall() - wallMs).coerceAtLeast(0) / 1000.0 }
            val record = IncidentRecord(owed.incidentId, CrashRoute(owed.relay, ""), now() - ago(owed.startedWall), owed.startedWall)
            record.cancelledAt = now() - ago(owed.cancelledWall); record.cancelledWall = owed.cancelledWall
            record.endedAt = record.cancelledAt; record.firstUsed = ++order
            record.alertSent = true; record.taken = true; record.alertStopped = true; record.outcomeSaid = true
            // Within its 10 minutes the notice is up whatever comes of it. Past them, one the rider was not told
            // about yet (a POST of it was still out when they ended) is given up, and told, by the first tick.
            val past = now() - record.cancelledAt!! >= CRASH_CANCEL_GIVE_UP_S
            record.riderTold = owed.told || !past
            record.noticeDismissed = owed.dismissed; record.needsCredential = true; record.restored = true
            if (owed.told && past) record.cancelEnded = true
            records += record
        }
    }
    /** Shows what was brought back from disk; the runtime calls it once it is ready to publish. */
    fun restore() = render()
    val active get() = state.active
    /** A cancel is still on its way: the runtime keeps ticking for it after the session ends. */
    val cancelling get() = records.any { it.cancelOwed }
    /**
     * Seconds until a cancel is next due (sent again or given up), or null when none is on its way. One
     * whose credential is refused waits for its give-up time, or for a credential its relay accepts.
     */
    fun nextCancelDueInS(): Double? = records.filter { it.cancelOwed }.minOfOrNull {
        val giveUp = it.cancelledAt!! + CRASH_CANCEL_GIVE_UP_S
        (if (allows(it.cancelRoute) && !it.needsCredential) minOf(it.cancelNextAt, giveUp) else giveUp) - now()
    }
    fun arm() { armed = true }
    fun sessionEnded() { if (!active) { armed = false; state = CrashState(); render() } }
    /** Whether events may go out with [pair]: false once it was refused, until it is accepted again. */
    fun allows(pair: CrashRoute) = pair !in refusedRoutes
    /** Whether a refusal of [pair] asks the rider to sign in again: only the pair in use, never one the rider signed out of. */
    fun asksForSignIn(pair: CrashRoute) = pair == route() && pair !in endedByRider
    /**
     * The rider signed out of [pair] on purpose. Nothing owed for an alert the relay took is dropped:
     * its cancel is tried with this credential until the relay refuses it, and that refusal never
     * asks for a sign-in.
     */
    fun riderSignedOut(pair: CrashRoute) { endedByRider += pair }
    /**
     * The relay refused [pair]: nothing more goes out with it until it is accepted again. The open
     * incident's alert, when bound to [pair], waits for that (it goes again at once when the relay accepts
     * the pair), and once help is being called the crash screen says so, at this refusal and any later one
     * (the pair may be accepted, and its alert sent unanswered, in between), and says it aloud once.
     * A cancel owed with [pair] goes with another credential its relay
     * accepted, if there is one; if not, and the relay answered the alert, the rider is told at once that
     * the contact may not know it was a false alarm and the cancel waits for such a credential; if the
     * relay never answered the alert, the cancel is dropped. A cancel whose POST is still out is decided
     * when that POST answers. Asking for the sign-in is the caller's (see [asksForSignIn]).
     */
    fun refusedBy(pair: CrashRoute) {
        refusedRoutes += pair; acceptedRoutes.remove(pair)
        current?.takeIf { it.origin == pair }?.let { record -> sentAt = null; announceSignedOut(record) }
        records.toList().forEach(::cancelBlocked)
        render()
    }
    /**
     * The relay accepted [pair] (a session started on it, a sign-in there, a crash post it took): events
     * may go out with it again. What a refusal of [pair] held back goes now: the open incident's alert,
     * and a cancel owed with [pair]. So does a cancel owed on that relay whose credential is refused,
     * and one brought back from disk: both go with [pair]. A session started on a pair nothing held
     * back sends nothing early: an unanswered alert or an owed cancel keeps its cadence.
     */
    fun credentialAccepted(pair: CrashRoute) = accept(pair, sendAlert = pair in refusedRoutes)
    private fun accept(pair: CrashRoute, sendAlert: Boolean) {
        val wasRefused = pair in refusedRoutes
        refusedRoutes -= pair; endedByRider -= pair; acceptedRoutes[pair] = ++order
        val due = records.filter { record ->
            val owed = record.cancelRoute
            when {
                !record.cancelOwed || owed.url != pair.url -> false
                // Brought back from disk, or held by a refusal of its credential: it goes with [pair] now.
                record.needsCredential || owed in refusedRoutes -> { record.cancelRoute = pair; record.needsCredential = false; true }
                // Held back by a refusal of [pair]: it goes now.
                owed == pair -> wasRefused
                // An ordinary session started on the pair it already goes with: it keeps its cadence.
                else -> false
            }
        }
        accepted(pair)
        due.forEach(::deliverCancel)
        if (sendAlert) current?.takeIf { it.origin == pair }?.let(::deliverAlert)
    }
    /** The rider put away the line that a contact may not know it was a false alarm. */
    fun dismissNotice() { if (records.any { it.noticeUp }) { records.forEach { if (it.riderTold) it.noticeDismissed = true }; render() } }
    fun sample(value: CrashSample) { if (armed) apply(CrashEngine.step(state, value, tuning)) }
    fun tick() {
        // A cancel keeps going after the session that armed the monitor has ended: when due it goes again, and
        // the moment its 10 minutes are over it is given up (unless a POST of it is still out: see [giveUp]).
        for (record in records.toList()) {
            if (!record.cancelOwed) continue
            if (now() - record.cancelledAt!! >= CRASH_CANCEL_GIVE_UP_S) giveUp(record)
            // One brought back from disk has no credential yet: it looks for the one in use each time.
            else if ((record.needsCredential || allows(record.cancelRoute)) && now() >= record.cancelNextAt) deliverCancel(record)
        }
        prune()
        if (!armed) return
        apply(CrashEngine.tick(state, now(), tuning))
        current?.let { record -> if (record.alertNextAt?.let { now() >= it } == true) deliverAlert(record) }
        if (sentAt?.let { now() - it >= 10 } == true) message = tr(Str.CRASH_UNCONFIRMED)
        render()
    }
    // A developer drill exercises the UI/siren but can never notify a real contact.
    fun simulate() { if (armed && state.phase == CrashPhase.ARMED) { simulation = true; apply(CrashEngine.simulate(state, now())) } }
    fun cancel() { apply(CrashEngine.cancel(state)) }
    fun transcript(text: String) { if (isCrashCancelReply(text)) cancel() }
    /**
     * A session has started on the socket with [pair], so the relay accepts it (see [credentialAccepted]):
     * what a refusal of [pair] held back goes now, not at its next due time. Events bound to another
     * pair stay on HTTP.
     */
    fun ready(pair: CrashRoute) = credentialAccepted(pair)
    /**
     * The relay's answer to an alert, over either path, at any time. The open incident's first answer is
     * said and shown, even after the crash screen said the sign-in was refused. Every answer marks the
     * alert is taken, so once the rider has called it off a cancel is owed: it goes, or, when it cannot,
     * the rider is told the contact may not know. One over long enough ago is forgotten, whether or not
     * the timer has pruned it yet, unless the answer came on the POST of its own cancel: that was on its
     * way until then.
     */
    fun ack(id: String, status: String, detail: String?) = answered(id, status, detail, ownCancel = null)
    /** [ownCancel], if any: the incident whose cancel's POST brought this answer, which is why it is not forgotten. */
    private fun answered(id: String, status: String, detail: String?, ownCancel: IncidentRecord?) {
        if (status !in ACK_STATUSES) return
        val record = records.lastOrNull { it.id == id }?.takeUnless { it !== ownCancel && forgettable(it) } ?: return
        val wasOwed = record.cancelOwed
        record.taken = true; record.alertStopped = true; record.cancelDropped = false
        if (record === current && state.phase == CrashPhase.ESCALATED && record.cancelledAt == null) {
            sentAt = null
            // The relay answers every copy of a resent alert, over either path: the outcome is said once.
            if (!record.outcomeSaid) {
                record.outcomeSaid = true
                message = when (status) {
                    "notified" -> tr(Str.CRASH_NOTIFIED)
                    "unconfigured" -> tr(Str.CRASH_NO_CHANNEL)
                    else -> tr(Str.CRASH_NOTIFY_FAILED)
                } + (detail?.take(200)?.let { if (Localization.language == AppLanguage.ZH) "（$it）" else " ($it)" } ?: "")
                speak(message!!)
            }
        }
        if (record.cancelOwed && !wasOwed) deliverCancel(record)
        // Called off, and its cancel will not be sent again (refused for good, or its time is over): the rider is told.
        else if (record.cancelledAt != null && !record.cancelLanded && record.cancelEnded) tellCancelUnconfirmed(record)
        render()
    }
    private fun apply(update: CrashUpdate) {
        val wasActive = active
        state = update.state
        for (effect in update.effects) {
            if (settings().logOnly && !simulation && effect == CrashEffect.CHECK_IN) { state = CrashState(); continue }
            when (effect) {
                CrashEffect.CHECK_IN -> { checkIn(); message = if (simulation) tr(Str.CRASH_DRILL_NOTE) else null; speak(tr(Str.CRASH_CHECK_SPOKEN)) }
                CrashEffect.ALARM -> siren(true)
                CrashEffect.ESCALATE -> escalate()
                CrashEffect.DISMISS -> { hush(); siren(false); current?.alertStopped = true; sentAt = null; message = null; coordinate = null }
                // Log-only never holds this up: it stops new incidents, not the end of one under way.
                CrashEffect.CANCEL -> current?.let { record ->
                    record.cancelledAt = now(); record.cancelledWall = wall()
                    // Owed: POSTed until the relay takes it, socket or not. Otherwise the alert never left.
                    if (record.cancelOwed) deliverCancel(record)
                    else if (allows(record.origin)) {
                        // An attempt like any other: if an answer makes the cancel owed later, it keeps the cadence.
                        record.cancelAttempts += 1
                        record.cancelNextAt = now() + crashAlertRetryDelayS(record.cancelAttempts)
                        send(record.cancelJson, record.origin)
                    }
                }
                CrashEffect.NEAR_MISS -> Unit
            }
        }
        render()
        if (wasActive && !active) {
            current?.endedAt = now(); current = null; simulation = false
            // An earlier incident's "may not know" line, held back while this one was open: said once, and only
            // while a notice it was held for is still up (its cancel has not landed, the rider has not put it away).
            val held = records.filter { it.toldLineHeld }
            held.forEach { it.toldLineHeld = false }
            if (held.any { it.noticeUp }) speak(tr(Str.CRASH_CANCEL_UNCONFIRMED))
            resolved()
        }
    }
    private fun escalate() {
        sentAt = null
        if (simulation) { message = tr(Str.CRASH_DRILL_OVER); return }
        val pair = route()
        val record = IncidentRecord(UUID.randomUUID().toString(), pair, now(), wall()).also { current = it; records += it }
        // Already refused: the same line as a refusal during the incident, said now that help would be called.
        // The alert is still made, to go once the relay accepts the credential again.
        if (!allows(pair)) sayManualLine(record, tr(Str.CRASH_SIGNED_OUT))
        val config = settings(); val speed = state.peakSpeed
        locate { point ->
            if (current !== record || state.phase != CrashPhase.ESCALATED || record.alertStopped) return@locate
            val json = JSONObject().put("type", "crash.alert").put("incidentId", record.id)
                .put("contactOptIn", config.optIn).put("detectedAt", wall())
            point?.takeIf { it.first.isFinite() && it.second.isFinite() && it.first in -90.0..90.0 && it.second in -180.0..180.0 }?.let {
                json.put("lat", it.first).put("lon", it.second); coordinate = "%.5f, %.5f".format(it.first, it.second)
            }
            speed?.let { json.put("speedKmhRecent", it) }
            if (config.optIn && validContact(config.contact)) json.put("contactNumber", config.contact.trim())
            record.alert = json.toString(); if (allows(pair)) sentAt = now(); deliverAlert(record); render()
        }
    }
    /**
     * The crash screen's line that the sign-in was refused and help must be called by hand: shown at each
     * refusal while help is being called (a later one may find another line there, see [tick]), said aloud once.
     */
    private fun sayManualLine(record: IncidentRecord, line: String) {
        message = line
        if (record.manualLineSaid) return
        record.manualLineSaid = true; speak(line)
    }
    /** Once help is being called and the relay has not answered: the sign-in was refused, so call now. */
    private fun announceSignedOut(record: IncidentRecord) {
        if (state.phase != CrashPhase.ESCALATED || record.taken || record.outcomeSaid) return
        sayManualLine(record, tr(Str.CRASH_SIGNED_OUT))
    }
    /**
     * Says once per incident, aloud and on screen, that the contact may not know the rider is safe. The
     * notice shows at once; while another incident is open the line waits for it to end, so it never
     * talks over that incident nor is heard back as the rider's answer to it.
     */
    private fun tellCancelUnconfirmed(record: IncidentRecord) {
        if (record.riderTold) return
        record.riderTold = true
        if (active) record.toldLineHeld = true else speak(tr(Str.CRASH_CANCEL_UNCONFIRMED))
        render()
    }
    /**
     * An owed cancel whose credential is refused, with no POST of it out: it goes, when next due, with a
     * credential its relay accepted after the alert first went out, if there is one; otherwise the rider
     * is told when the relay answered the alert, and it is dropped when the relay never did.
     */
    private fun cancelBlocked(record: IncidentRecord) {
        if (!record.cancelOwed || allows(record.cancelRoute) || record.cancelPosting != null) return
        val firstUsed = record.firstUsed ?: return
        val newer = acceptedRoutes.entries.filter { (pair, at) -> pair.url == record.cancelRoute.url && at > firstUsed && allows(pair) }
            .maxByOrNull { it.value }?.key
        if (newer != null) { record.cancelRoute = newer; if (now() >= record.cancelNextAt) deliverCancel(record); return }
        if (record.taken) tellCancelUnconfirmed(record) else record.cancelDropped = true
    }
    /**
     * The cancel's 10 minutes are over: if the relay answered the alert, the rider is told the contact may not
     * know. A POST of it still out is waited for: the relay may yet take it, and then there is nothing to tell.
     * Until it answers the cancel stays owed, so it is on disk and a later launch gives it up; once it has
     * answered, its own callback or the next tick gives up.
     */
    private fun giveUp(record: IncidentRecord) {
        if (record.cancelPosting != null) return
        record.cancelEnded = true
        if (record.taken && !record.cancelLanded) tellCancelUnconfirmed(record)
        render()
    }
    /** Whether a crash POST may go now: no more than [CRASH_POSTS_PER_MINUTE] in any minute. */
    private fun mayPost(): Boolean {
        while (postTimes.isNotEmpty() && now() - postTimes.first() >= 60) postTimes.removeFirst()
        if (postTimes.size >= CRASH_POSTS_PER_MINUTE) return false
        postTimes.addLast(now()); return true
    }
    /** One attempt at the alert: the socket when a session is started on it with the alert's pair, else (or as well) HTTP. */
    private fun deliverAlert(record: IncidentRecord) {
        val json = record.alert ?: return
        val pair = record.origin
        if (record.alertStopped || !allows(pair)) return
        val onSocket = send(json, pair)
        if (onSocket) { record.firstUsed = record.firstUsed ?: ++order; record.alertSent = true }
        // A socket can look ready and be dead: after two sends with no answer every attempt is posted too.
        val posts = (!onSocket || ++record.alertSocketSends > 2) && record.alertPosting == null && mayPost()
        // Nothing went (its POST still out, or the minute's POSTs used up): not an attempt, so the cadence
        // does not run on while nothing is sent; it is tried again at the next tick.
        if (!onSocket && !posts) return
        record.alertAttempts += 1
        record.alertNextAt = now() + crashAlertRetryDelayS(record.alertAttempts)
        if (!posts) return
        record.firstUsed = record.firstUsed ?: ++order; record.alertSent = true
        val request = Any().also { record.alertPosting = it }
        post(CrashPost.ALERT, json, pair) { result ->
            if (record.alertPosting === request) record.alertPosting = null
            // An answer counts whenever it comes, for whichever incident it was.
            when (result) {
                // An answer to the open incident's alert ends it, so that alert is not sent again first.
                is CrashPostResult.Acked -> {
                    accept(pair, sendAlert = pair in refusedRoutes && result.incidentId != current?.id)
                    ack(result.incidentId, result.status, result.detail)
                }
                CrashPostResult.Taken -> credentialAccepted(pair)
                // The relay will never take this alert, so there is nothing for a cancel to call off.
                CrashPostResult.Rejected -> if (!record.taken) {
                    record.rejected = true; record.alertStopped = true
                    if (record === current && state.phase == CrashPhase.ESCALATED && !record.outcomeSaid) {
                        record.outcomeSaid = true; sentAt = null
                        message = tr(Str.CRASH_NOTIFY_FAILED); speak(message!!)
                    }
                    render()
                }
                CrashPostResult.Unauthorized -> { refusedBy(pair); if (asksForSignIn(pair)) refused(pair) }
                CrashPostResult.Retry -> Unit
            }
        }
    }
    /**
     * One attempt at a cancel: POSTed every time, and on the socket too when a session is started
     * there with its pair. Only a POST settles it: taken (204), refused for good (400), or given up.
     */
    private fun deliverCancel(record: IncidentRecord) {
        if (!record.cancelOwed) return
        if (now() - record.cancelledAt!! >= CRASH_CANCEL_GIVE_UP_S) { giveUp(record); return }
        if (record.needsCredential) {
            // Brought back from disk: the credential the app has for that relay, once it has one the relay has not
            // refused (signed out, it has none; a relay that needs none accepts the empty one when a session starts there).
            val inUse = route()
            if (inUse.url != record.origin.url || inUse.token.isEmpty() || !allows(inUse)) return
            record.cancelRoute = inUse; record.needsCredential = false
        }
        val pair = record.cancelRoute
        // Refused: it goes with another credential its relay accepted, or waits for one (or its give-up time).
        if (!allows(pair)) { cancelBlocked(record); return }
        // Kept back by the 30-a-minute cap: not an attempt, so it goes at the next tick with room for it rather
        // than a whole step of its cadence later (the socket gives no answer, so only a POST settles a cancel).
        val posts = record.cancelPosting == null
        if (posts && !mayPost()) return
        // The relay handles a repeated cancel once, so the socket copy is never in the way.
        val onSocket = send(record.cancelJson, pair)
        // Nothing went: not an attempt (see deliverAlert).
        if (!onSocket && !posts) return
        record.cancelAttempts += 1
        record.cancelNextAt = now() + crashAlertRetryDelayS(record.cancelAttempts)
        if (!posts) return
        val request = Any().also { record.cancelPosting = it }
        post(CrashPost.CANCEL, record.cancelJson, pair) { result ->
            if (record.cancelPosting === request) record.cancelPosting = null
            when (result) {
                CrashPostResult.Taken -> { record.cancelLanded = true; credentialAccepted(pair) }
                // The relay answers a cancel with 204 only. A 200 says something about the alert, and is just that:
                // the cancel stays owed. The answer counts however long ago the incident ended (see [answered]):
                // past the cancel's 10 minutes it is given up (with the taking of the credential, or below), the
                // rider told only if the relay answered the alert.
                is CrashPostResult.Acked -> {
                    credentialAccepted(pair)
                    answered(result.incidentId, result.status, result.detail, ownCancel = record)
                }
                // A body the relay will never take: sending it again cannot change that.
                CrashPostResult.Rejected -> if (!record.cancelLanded) {
                    record.cancelEnded = true
                    if (record.taken) tellCancelUnconfirmed(record)
                }
                CrashPostResult.Unauthorized -> { refusedBy(pair); if (!record.restored && asksForSignIn(pair)) refused(pair) }
                // A refusal that came while this POST was out is decided now.
                CrashPostResult.Retry -> cancelBlocked(record)
            }
            // Past its 10 minutes while this POST was out: given up now that it has answered.
            if (record.cancelOwed && now() - record.cancelledAt!! >= CRASH_CANCEL_GIVE_UP_S) giveUp(record)
            render()
        }
    }
    /** Over more than 11 minutes ago with nothing owed, shown or on its way: nothing about it can matter any more. */
    private fun forgettable(record: IncidentRecord): Boolean {
        val ended = record.endedAt ?: return false
        return !record.cancelOwed && !record.noticeUp && record.cancelPosting == null && record.alertPosting == null &&
            now() - ended > CRASH_CANCEL_GIVE_UP_S + 60
    }
    /** Forgets incidents over long enough ago that nothing about them can matter any more. */
    private fun prune() {
        records.removeAll(::forgettable)
        while (records.size > 32) records.firstOrNull { !it.cancelOwed && it !== current }?.let { records.remove(it) } ?: break
    }
    private fun render() {
        val owed = records.filter { it.cancelOwed }
            .map { OwedCancel(it.id, it.origin.url, it.startedWall, it.cancelledWall, it.noticeDismissed, it.riderTold) }
        if (owed != stored) { stored = owed; store(owed) }
        val duration = when (state.phase) { CrashPhase.CHECK_IN -> tuning.checkInS; CrashPhase.ALARM -> tuning.alarmS; else -> 0.0 }
        val notice = if (records.any { it.noticeUp }) tr(Str.CRASH_CANCEL_UNCONFIRMED) else null
        publish(CrashUi(state.phase, kotlin.math.ceil((duration - (now() - state.since)).coerceAtLeast(0.0)).toInt(), message, coordinate, notice))
    }
    companion object { fun validContact(value: String) = Regex("^\\+?[0-9]{5,20}$").matches(value.trim()) }
}

private val NOT_LETTER_OR_DIGIT = Regex("[^\\p{L}\\p{N}]+")
private val CRASH_NOT_CANCEL = listOf(
    "不要取消", "别取消", "不取消", "不用取消", "不能取消", "不是没事", "不算没事", "没事吗", "没事吧",
    "not ok", "not okay", "not fine", "not all right", "not alright",
    // The check-in line itself, heard back through the microphone, is not the rider's answer.
    "没事请回答", "say im ok",
)
/** Words that turn a following "cancel" into its opposite ("I don't want to cancel"). */
private val CRASH_NEGATORS = setOf("not", "never", "dont", "cant", "cannot", "wont", "didnt", "shouldnt")
/** How many words back from "cancel" a negator still governs it. */
private const val CRASH_NEGATION_REACH = 4
/** Apostrophes as speech recognisers write them; "I'm" is one word however it is spelt. */
private val CRASH_APOSTROPHES = Regex("['\u2018\u2019\u02BC`]")
private val CRASH_CANCEL_ANYWHERE = listOf("没事", "取消")
/** English cancel phrases, normalised ("okay" is already "ok" by then). */
private val CRASH_CANCEL_WORDS = listOf(
    "im ok", "i am ok", "im fine", "i am fine", "im all right", "im alright",
    "i am all right", "i am alright", "cancel", "false alarm", "no crash",
)
/** The answers on their own, compacted. The check-in line contains some of them, yet said alone they still cancel. */
private val CRASH_BARE_ANSWERS by lazy { (listOf("我没事") + CRASH_CANCEL_ANYWHERE + CRASH_CANCEL_WORDS).map(::compactCrashReply).toSet() }
/** The never-cancel phrases written in Chinese: matched in the compact form too, so a space or comma inside one does not hide it. */
private val CRASH_NOT_CANCEL_ZH by lazy { CRASH_NOT_CANCEL.filter { phrase -> phrase.any { it.code > 0x7F } }.map(::compactCrashReply) }
private val CRASH_OKAY = Regex("\\bokay\\b")

/** Lower case, no apostrophes, every run of anything but letters and digits one space, "okay" as "ok". */
private fun normalizeCrashReply(text: String): String = text.lowercase(Locale.ROOT).replace(CRASH_APOSTROPHES, "")
    .replace(NOT_LETTER_OR_DIGIT, " ").trim().replace(CRASH_OKAY, "ok")

private fun compactCrashReply(text: String): String = normalizeCrashReply(text).replace(" ", "")

/**
 * Every line the phone itself says or shows during or about an incident: the check-in, the signed-out line,
 * the relay's answers, the line for no answer, the failed-notification line and the "may not know" line.
 * Heard back through the microphone, whole or in part, none of them is the rider's answer.
 */
internal val CRASH_OWN_LINES = listOf(Str.CRASH_CHECK_SPOKEN, Str.CRASH_SIGNED_OUT, Str.CRASH_NOTIFIED, Str.CRASH_NO_CHANNEL,
    Str.CRASH_NOTIFY_FAILED, Str.CRASH_CANCEL_UNCONFIRMED, Str.CRASH_UNCONFIRMED)
/** Those lines in both languages, whatever the app's language, compacted. */
private val CRASH_OWN_ZH by lazy { CRASH_OWN_LINES.map { compactCrashReply(it.zh) } }
private val CRASH_OWN_EN by lazy { CRASH_OWN_LINES.map { compactCrashReply(it.en) } }
/** How long a run of one of those lines a reply may share before it counts as the line heard back. */
private const val CRASH_ECHO_RUN_ZH = 5
private const val CRASH_ECHO_RUN_EN = 12

/** The length of the longest run of characters [a] and [b] have in common. */
internal fun longestCommonRun(a: String, b: String): Int {
    var best = 0
    var previous = IntArray(b.length + 1)
    for (i in 1..a.length) {
        val current = IntArray(b.length + 1)
        for (j in 1..b.length) if (a[i - 1] == b[j - 1]) { current[j] = previous[j - 1] + 1; best = maxOf(best, current[j]) }
        previous = current
    }
    return best
}

/**
 * Whether what the rider said during the crash check-in calls the alarm off. The same rule as the iOS
 * app, in this order:
 * - nothing said, a negation ("I'm not OK", "I don't want to cancel", "不是没事") or a question
 *   ("没事吧") never cancels: calling off help by mistake costs far more than asking once more;
 * - a bare answer on its own ("我没事", "取消", "I'm OK") cancels, however it is punctuated;
 * - the phone's own lines heard back through the microphone never cancel (the check-in, and every other
 *   line it says about an incident, in both languages): a reply a line contains, or one that shares a run
 *   of 5 characters with a Chinese line or 12 with an English one (spaces and punctuation ignored), is its echo;
 * - otherwise a Chinese cancel word anywhere, or an English cancel phrase as whole words, cancels.
 */
internal fun isCrashCancelReply(text: String): Boolean {
    val normalized = normalizeCrashReply(text)
    val compact = normalized.replace(" ", "")
    if (compact.isEmpty()) return false
    if (CRASH_NOT_CANCEL.any { normalized.contains(it) } || CRASH_NOT_CANCEL_ZH.any { compact.contains(it) }) return false
    val words = normalized.split(" ")
    for ((index, word) in words.withIndex()) {
        if (word != "cancel") continue
        if (words.subList(maxOf(0, index - CRASH_NEGATION_REACH), index).any { it in CRASH_NEGATORS }) return false
    }
    if (compact in CRASH_BARE_ANSWERS) return true
    if ((CRASH_OWN_ZH + CRASH_OWN_EN).any { it.contains(compact) }) return false
    if (CRASH_OWN_ZH.any { longestCommonRun(compact, it) >= CRASH_ECHO_RUN_ZH } || CRASH_OWN_EN.any { longestCommonRun(compact, it) >= CRASH_ECHO_RUN_EN }) return false
    if (CRASH_CANCEL_ANYWHERE.any { compact.contains(it) }) return true
    val padded = " $normalized "
    return CRASH_CANCEL_WORDS.any { padded.contains(" $it ") }
}
