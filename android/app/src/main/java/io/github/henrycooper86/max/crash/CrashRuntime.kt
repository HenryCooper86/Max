package io.github.henrycooper86.max.crash

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.SystemClock
import android.os.PowerManager
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.math.sqrt

/** Sensors and monotonic timer share the main dispatcher; no microphone is acquired. */
class CrashRuntime(context: Context, private val scope: CoroutineScope, speed: () -> Double?,
    private val gateSpeed: () -> Double? = { null },
    locate: suspend () -> Pair<Double, Double>?, speak: (String) -> Unit,
    send: (String, CrashRoute) -> Boolean, post: (CrashPost, String, CrashRoute, (CrashPostResult) -> Unit) -> Unit,
    /** The relay and credential the app presents now. */
    route: () -> CrashRoute = { CrashRoute("", "") },
    resolved: () -> Unit,
    /** Nothing needs the process any more: no incident is open and no cancel is on its way. */
    private val released: () -> Unit = {},
    /** The relay refused the credential on a delivery still current. */
    refused: (CrashRoute) -> Unit = {},
    /** The relay accepted a relay and credential. */
    accepted: (CrashRoute) -> Unit = {},
    /** A check-in has just begun. */
    checkIn: () -> Unit = {},
    /** The incident was called off: what it is saying stops. */
    hush: () -> Unit = {},
    /** The wall clock, in milliseconds: an owed cancel kept on disk is timed by it across launches. */
    wall: () -> Long = System::currentTimeMillis,
    /** The phone is off-hook in a call: the siren pauses for it, and goes on after it while still due. */
    private val offHook: () -> Boolean = { false }) : SensorEventListener {
    private val prefs = context.getSharedPreferences("max_crash", Context.MODE_PRIVATE)
    /** Not reference counted: taking it again while held only moves its time limit on. */
    private val incidentWakeLock = context.getSystemService(PowerManager::class.java)
        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MaxHelmet:crash-countdown")?.apply { setReferenceCounted(false) }
    /** Cuts a long sleep short; a conflated signal, so any number of changes wake it once. */
    private val wake = Channel<Unit>(Channel.CONFLATED)
    /** The timer is in a sleep longer than a tick (only cancels left), which a change must cut short. */
    private var sleepingLong = false
    private fun publishUi(value: CrashUi) {
        mutableUi.value = value
        keepAlive()
        // Any change (a new incident, a cancel added or settled) may bring the next tick forward.
        wakeTimer()
        // A cancel can become owed with the timer stopped (an answer to an alert that comes after the
        // session ended): it starts again, from a fresh message, not inside the controller's call.
        if (timer == null && keepsAlive) scope.launch(Dispatchers.Main) { if (keepsAlive) startTimer() }
    }
    /** Whether an open incident or a cancel still on its way needs the process (and its service) kept. */
    val keepsAlive: Boolean get() = crashKeepsAlive(controller.active, controller.cancelling)
    private var keptAlive = false
    /**
     * Holds the CPU while an incident is open or a cancel is still on its way, so a screen-off phone
     * keeps counting down and keeps retrying. Each hold lasts at most 10 minutes and is renewed at
     * every tick and change while it is still needed (the timer never sleeps more than 30 s), so it
     * never lapses in between. When the last need ends, [released] lets the voice service go.
     */
    private fun keepAlive() {
        val keep = keepsAlive
        if (keep) incidentWakeLock?.acquire(CRASH_WAKE_LOCK_MS)
        if (!keep && incidentWakeLock?.isHeld == true) incidentWakeLock.release()
        val wasKept = keptAlive
        keptAlive = keep
        if (wasKept && !keep) released()
    }
    private val sensors = context.getSystemService(SensorManager::class.java)
    private val accel = sensors?.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION)
    private val gyro = sensors?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
    private val speedProvider = speed
    private val mutableUi = MutableStateFlow(CrashUi())
    val ui = mutableUi.asStateFlow()
    val available = accel != null && gyro != null
    private var timer: Job? = null
    private var alarm: Job? = null
    private var tone: ToneGenerator? = null
    private var rotation = 0.0
    private var rotationTime = 0L
    private var listening = false
    var settings: CrashSettings
        get() = CrashSettings(prefs.getString("contact", "") ?: "", prefs.getBoolean("optIn", false), prefs.getBoolean("callContact", false), (io.github.henrycooper86.max.BuildConfig.DEBUG && prefs.getBoolean("logOnly", false)))
        set(value) { prefs.edit().putString("contact", value.contact.trim()).putBoolean("optIn", value.optIn && CrashController.validContact(value.contact)).putBoolean("callContact", value.callContact).putBoolean("logOnly", value.logOnly).apply() }
    val controller = CrashController(
        now = { SystemClock.elapsedRealtimeNanos() / 1e9 }, wall = wall,
        settings = { settings }, locate = { callback -> scope.launch { callback(withTimeoutOrNull(2500) { locate() }) } },
        speak = speak, siren = ::setSiren, send = send, publish = ::publishUi, resolved = resolved, post = post, route = route, refused = refused,
        accepted = accepted, checkIn = checkIn, hush = hush,
        restored = readOwedCancels(prefs.getString(KEY_OWED_CANCELS, null)),
        store = { owed -> storeOwedCancels(prefs, owed) })

    init {
        // A cancel owed when the app last went away: its notice shows, and the timer runs for it.
        if (controller.cancelling || prefs.contains(KEY_OWED_CANCELS)) scope.launch(Dispatchers.Main) { controller.restore() }
    }
    fun arm() {
        controller.arm()
        if (!listening && available) {
            rotation = 0.0; rotationTime = 0
            val a = sensors!!.registerListener(this, accel, 10_000)
            val g = sensors.registerListener(this, gyro, 10_000)
            listening = a && g
            if (!listening) sensors.unregisterListener(this)
        }
        startTimer()
        wakeTimer()
    }
    /**
     * Sent from a fresh main-thread message, not inline: the change may be published from inside
     * the controller, and the loop must not tick it again before that call has returned.
     */
    private fun wakeTimer() { if (sleepingLong) scope.launch(Dispatchers.Main) { wake.trySend(Unit) } }
    /**
     * Ticks every 250 ms while the monitor is armed or an incident is open; with only cancels left
     * it sleeps until the next is due, and is woken early by anything that needs the clock sooner.
     */
    private fun startTimer() {
        if (timer == null) timer = scope.launch {
            while (isActive) {
                controller.tick(); keepAlive()
                if (!controller.armed && !controller.active && !controller.cancelling) { timer = null; break }
                val wait = crashTickDelayMs(controller.armed || controller.active, controller.nextCancelDueInS())
                wake.tryReceive()
                sleepingLong = wait > CRASH_TICK_MS
                try { withTimeoutOrNull(wait) { wake.receive() } } finally { sleepingLong = false }
            }
        }
    }
    fun sessionEnded() {
        listening = false; sensors?.unregisterListener(this); controller.sessionEnded()
        if (!controller.active) {
            setSiren(false)
            // A cancel still on its way keeps the timer until the relay takes it or it is given up.
            if (!controller.cancelling) { timer?.cancel(); timer = null }
        }
    }
    override fun onSensorChanged(event: SensorEvent) {
        if (!listening) return
        val magnitude = sqrt(event.values.take(3).sumOf { it.toDouble() * it })
        if (event.sensor.type == Sensor.TYPE_GYROSCOPE) { rotation = magnitude; rotationTime = event.timestamp }
        else if (rotationTime > 0 && event.timestamp - rotationTime in 0..100_000_000L) {
            controller.sample(CrashSample(event.timestamp / 1e9, magnitude / SensorManager.GRAVITY_EARTH, rotation, speedProvider(), gateSpeed()))
        }
    }
    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    private fun setSiren(on: Boolean) {
        alarm?.cancel(); alarm = null
        tone?.release(); tone = null
        if (on) {
            tone = runCatching { ToneGenerator(AudioManager.STREAM_ALARM, 90) }.getOrNull()
            alarm = scope.launch { while (isActive) { if (!offHook()) tone?.startTone(ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD, 800); delay(1000) } }
        }
    }
}

/** Whether the process (its wake lock and running voice service) is still needed for crash work. */
internal fun crashKeepsAlive(incidentActive: Boolean, cancelling: Boolean): Boolean = incidentActive || cancelling

/**
 * How long the crash timer sleeps: 250 ms while the detector or an incident needs the clock, else
 * until the next cancel is due (at least 250 ms, at most 30 s).
 */
internal fun crashTickDelayMs(ticking: Boolean, nextCancelDueInS: Double?): Long =
    if (ticking || nextCancelDueInS == null) CRASH_TICK_MS else (nextCancelDueInS * 1000).toLong().coerceIn(CRASH_TICK_MS, 30_000L)

/** The crash timer's tick while the detector or an incident needs the clock. */
internal const val CRASH_TICK_MS = 250L

/** How long one hold of the crash wake lock lasts; it is renewed long before that while still needed. */
internal const val CRASH_WAKE_LOCK_MS = 10 * 60_000L

private const val KEY_OWED_CANCELS = "owedCancels"

/** Keeps [owed] on disk, written through before it returns: a process killed just after a cancel was called off still has it. */
internal fun storeOwedCancels(prefs: android.content.SharedPreferences, owed: List<OwedCancel>): Boolean =
    prefs.edit().putString(KEY_OWED_CANCELS, writeOwedCancels(owed)).commit()

/** The owed cancels as kept on disk: incident, relay address, times, whether the notice was put away and whether the rider was told; nothing else. */
internal fun writeOwedCancels(owed: List<OwedCancel>): String = org.json.JSONArray(owed.map {
    org.json.JSONObject().put("incidentId", it.incidentId).put("relay", it.relay).put("startedWall", it.startedWall).put("cancelledWall", it.cancelledWall)
        .put("dismissed", it.dismissed).put("told", it.told)
}).toString()

/** Reads what [writeOwedCancels] wrote; anything unreadable is nothing owed. A record from before the rider was kept says told. */
internal fun readOwedCancels(text: String?): List<OwedCancel> = runCatching {
    val array = org.json.JSONArray(text ?: return emptyList())
    (0 until array.length()).map { i ->
        val o = array.getJSONObject(i)
        OwedCancel(o.getString("incidentId"), o.getString("relay"), o.getLong("startedWall"), o.getLong("cancelledWall"), o.optBoolean("dismissed"),
            o.optBoolean("told", true))
    }
}.getOrDefault(emptyList())
