package io.github.henrycooper86.max.actions

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.agent.AgentEvent
import io.github.henrycooper86.max.agent.PcmPlayer
import io.github.henrycooper86.max.capture.CaptureStore
import io.github.henrycooper86.max.capture.CameraController
import io.github.henrycooper86.max.crash.CrashPhase
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.music.MusicController
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.atomic.AtomicInteger

/**
 * [DeviceActions.execute] as the session calls it. Robolectric stands in for Android: no activity
 * host is attached unless a test attaches one, so there is nothing to ask for a permission or to
 * open an app with.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class DeviceActionsExecuteTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    @Before
    fun prepareDevice() {
        installAndroidKeyStoreStandIn()
    }

    @After
    fun finish() {
        shadowOf(Looper.getMainLooper()).idle()
        scope.cancel()
    }

    private fun deviceActions(region: String? = null, phase: CrashPhase = CrashPhase.ARMED, speedKmh: Double? = null,
        phaseNow: () -> CrashPhase = { phase }) = DeviceActions(
        ApplicationProvider.getApplicationContext<Context>(),
        PcmPlayer(),
        MusicController(ApplicationProvider.getApplicationContext<Context>(), scope),
        CameraController(ApplicationProvider.getApplicationContext<Context>(), CaptureStore(ApplicationProvider.getApplicationContext<Context>()), scope),
        speed = { speedKmh },
        region = { region },
        crashPhase = phaseNow
    )

    /** A screen that records what it was asked to open and every permission prompt. */
    private class RecordingHost : DeviceActivityHost {
        val launched = mutableListOf<Intent>()
        val prompts = mutableListOf<String>()
        override suspend fun requestPermission(permission: String): Boolean { prompts += permission; return true }
        override fun launch(intent: Intent): Boolean { launched += intent; return true }
    }

    /** After a crash the call or message the rider asks for by voice goes through, number mapping included. */
    @Test
    fun `during an incident a call or a message the rider asks for is carried out`() = runBlocking {
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            val screen = RecordingHost()
            val actions = deviceActions(region = "US", phase = phase, speedKmh = 0.0).apply { host = screen }
            assertEquals("$phase", DeviceResult.OK, actions.outcome("call.dial", mapOf("number" to "120")))
            assertEquals("$phase: the region's number", "tel:911", screen.launched.last().data.toString())
            assertEquals("$phase", DeviceResult.OK, actions.outcome("call.dial", mapOf("number" to "13800000000")))
            assertEquals("tel:13800000000", screen.launched.last().data.toString())
            assertEquals("$phase", DeviceResult.OK, actions.outcome("sms.compose", mapOf("name" to "老婆", "number" to "13800000000", "body" to "我摔车了")))
            assertEquals("smsto:13800000000", screen.launched.last().data.toString())
            assertEquals("我摔车了", screen.launched.last().getStringExtra("sms_body"))
            assertTrue("$phase: nothing was prompted", screen.prompts.isEmpty())
        }
    }

    /** A contact name needs the contacts permission; during an incident it is not asked for, and the dialer opens empty. */
    @Test
    fun `during an incident a missing permission is not asked for and the dialer opens instead`() = runBlocking {
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            val screen = RecordingHost()
            val actions = deviceActions(phase = phase, speedKmh = 0.0).apply { host = screen }
            assertEquals("$phase", DeviceResult.denied("permission.contacts"), actions.outcome("call.dial", mapOf("name" to "老婆")))
            assertEquals("$phase: the dialer, empty", Intent.ACTION_DIAL, screen.launched.single().action)
            assertEquals(null, screen.launched.single().data)
            assertEquals("$phase", DeviceResult.denied("permission.contacts"), actions.outcome("sms.compose", mapOf("name" to "老婆", "body" to "我摔车了")))
            assertEquals("smsto:", screen.launched.last().data.toString())
            assertTrue("$phase: no prompt", screen.prompts.isEmpty())
        }
        // Outside an incident the prompt is asked for as before.
        val screen = RecordingHost()
        deviceActions(phase = CrashPhase.ARMED).apply { host = screen }.outcome("call.dial", mapOf("name" to "老婆"))
        assertEquals(listOf(android.Manifest.permission.READ_CONTACTS), screen.prompts)
    }

    /** Music that would sound over the check-in and siren is refused; pausing it is not. A message at unknown speed goes. */
    @Test
    fun `during an incident music cannot start and a message at unknown speed is sent`() = runBlocking {
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            val screen = RecordingHost()
            val actions = deviceActions(phase = phase, speedKmh = null).apply { host = screen }
            // The app's own player, so a pause that reaches it answers ok.
            actions.music.setAppForeground(true); actions.music.launchPicker = {}; actions.music.chooseLocalMusic()
            for (control in listOf("play", "next", "previous")) {
                assertEquals("$phase $control", DeviceResult.denied(CRASH_INCIDENT), actions.outcome("music.control", mapOf("control" to control)))
            }
            assertEquals("$phase: pause is carried out", DeviceResult.OK, actions.outcome("music.control", mapOf("control" to "pause")))
            assertFalse("$phase: nothing plays", actions.music.state.value.playing)
            assertEquals("$phase: unknown speed", DeviceResult.OK,
                actions.outcome("sms.compose", mapOf("name" to "13800000000", "body" to "我摔车了")))
            val moving = deviceActions(phase = phase, speedKmh = 20.0).apply { host = screen }
            assertEquals("$phase: a known speed still refuses", DeviceResult.denied("unsafe.speed"),
                moving.outcome("sms.compose", mapOf("name" to "13800000000", "body" to "我摔车了")))
        }
        // Outside an incident an unknown speed still refuses, and music plays.
        val calm = deviceActions(speedKmh = null).apply { host = RecordingHost() }
        assertEquals("denied", calm.outcome("sms.compose", mapOf("name" to "13800000000", "body" to "hi")).status)
        assertTrue(calm.outcome("music.control", mapOf("control" to "play")).reason != CRASH_INCIDENT)
    }

    /** What would cover the crash screen is refused during an incident: the gallery, and any permission prompt. */
    @Test
    fun `during an incident the gallery and permission prompts are refused`() = runBlocking {
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            val screen = RecordingHost()
            val actions = deviceActions(phase = phase).apply { host = screen }
            assertEquals("$phase", DeviceResult.denied(CRASH_INCIDENT), actions.outcome("gallery.open"))
            assertFalse(actions.takeGalleryRequest())
            assertEquals("$phase", DeviceResult.denied("permission.camera"), actions.outcome("torch.set", mapOf("on" to true)))
            assertEquals("$phase", DeviceResult.denied("permission.camera"), actions.outcome("camera.photo"))
            assertTrue("$phase: no prompt, nothing opened", screen.prompts.isEmpty() && screen.launched.isEmpty())
        }
    }

    private suspend fun DeviceActions.outcome(action: String, args: Map<String, Any?> = emptyMap()) = execute(
        AgentEvent.DeviceCommand("c", action, args["query"] as? String, args), isCurrent = { true }, send = { true }
    )

    /**
     * The relay counts a command with no answer as a failure after 8 s, so one this app cannot carry
     * out is refused as sent before anything is unlocked, asked for or switched. A torch with no `on`
     * must not switch off; a recording with no `start` must not stop.
     */
    @Test
    fun `unknown and malformed commands are answered before anything is unlocked or asked for`() = runBlocking {
        val actions = deviceActions()

        assertEquals(DeviceResult("unsupported", "action.unknown"), actions.outcome("camera.look", mapOf("on" to true)))
        assertEquals(DeviceResult("unsupported", "action.unknown"), actions.outcome("system.shutdown"))
        assertEquals(DeviceResult("unsupported", "action.invalid"), actions.outcome("torch.set"))
        assertEquals(DeviceResult("unsupported", "action.invalid"), actions.outcome("camera.record", mapOf("start" to "false")))
        assertEquals(DeviceResult("unsupported", "action.invalid"), actions.outcome("music.control", mapOf("control" to "play", "app" to 3)))
    }

    /**
     * Only a command the app cannot carry out is answered before the lock. A valid one on a locked
     * phone is still refused as it always was, and nothing is asked for or opened.
     */
    @Test
    fun `a valid command on a locked phone is still refused with device locked`() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        shadowOf(context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager).setKeyguardLocked(true)
        val asked = AtomicInteger()
        val actions = deviceActions().apply {
            host = object : DeviceActivityHost {
                override suspend fun requestPermission(permission: String): Boolean {
                    asked.incrementAndGet()
                    return true
                }

                override fun launch(intent: Intent): Boolean {
                    asked.incrementAndGet()
                    return true
                }
            }
        }

        val locked = DeviceResult("failed", "device.locked")
        assertEquals(locked, actions.outcome("torch.set", mapOf("on" to true)))
        assertEquals(locked, actions.outcome("camera.record", mapOf("start" to true)))
        assertEquals(locked, actions.outcome("camera.photo"))
        assertEquals(locked, actions.outcome("call.dial", mapOf("number" to "120")))
        assertEquals(locked, actions.outcome("music.control", mapOf("control" to "play")))
        assertEquals("nothing is asked for or opened while locked", 0, asked.get())
        // What cannot run anywhere is still said so, locked or not.
        assertEquals(DeviceResult("unsupported", "action.unknown"), actions.outcome("camera.look", mapOf("on" to true)))
        assertEquals(0, asked.get())
    }

    /** A blank number is no number: the contact name is what is dialled or looked up. */
    @Test
    fun `an empty number does not shadow the name`() = runBlocking {
        val launched = mutableListOf<Intent>()
        val actions = deviceActions().apply {
            host = object : DeviceActivityHost {
                override suspend fun requestPermission(permission: String) = true
                override fun launch(intent: Intent): Boolean { launched += intent; return true }
            }
        }
        // A name that is itself dialable needs no contact lookup, so it shows which of the two was read.
        assertEquals(DeviceResult.OK, actions.outcome("call.dial", mapOf("number" to "", "name" to "10086")))
        assertEquals("tel:10086", launched.single().data.toString())
    }

    /** The relay asks for China's 110/120/122; abroad the dialler opens on the region's own number. */
    @Test
    fun `the relay's emergency numbers follow the phone's region and other numbers never change`() = runBlocking {
        suspend fun dialled(region: String?, args: Map<String, Any?>): String {
            val launched = mutableListOf<Intent>()
            val actions = deviceActions(region).apply {
                host = object : DeviceActivityHost {
                    override suspend fun requestPermission(permission: String) = true
                    override fun launch(intent: Intent): Boolean { launched += intent; return true }
                }
            }
            assertEquals(DeviceResult.OK, actions.outcome("call.dial", args))
            return launched.single().data.toString()
        }
        assertEquals("tel:911", dialled("US", mapOf("number" to "120")))
        assertEquals("tel:999", dialled("gb", mapOf("number" to "110")))
        assertEquals("tel:112", dialled("FR", mapOf("number" to "122")))
        assertEquals("China keeps the number asked for", "tel:110", dialled("CN", mapOf("number" to "110")))
        assertEquals("an unknown region keeps it too", "tel:122", dialled(null, mapOf("number" to "122")))
        assertEquals("the rider's own number is never changed", "tel:10086", dialled("US", mapOf("number" to "10086")))
        assertEquals("a name that reads as a number is the rider's own", "tel:120", dialled("US", mapOf("number" to "", "name" to "120")))
    }

    /** With no screen (the service alone), the relay hears it could not open, and nothing waits for the next launch. */
    @Test
    fun `a gallery request with no screen is refused and not kept`() = runBlocking {
        val actions = deviceActions()
        assertEquals(DeviceResult("failed", "device.locked"), actions.outcome("gallery.open"))
        assertFalse(actions.galleryRequest.value)
        assertFalse(actions.takeGalleryRequest())
    }

    /** The request outlives the activity, so a screen that is recreated must not open the gallery again. */
    @Test
    fun `a spoken gallery request is taken once`() = runBlocking {
        val actions = deviceActions().apply { host = RecordingHost() }
        assertFalse(actions.takeGalleryRequest())
        val first = async { actions.outcome("gallery.open") }
        yield()
        assertTrue(actions.galleryRequest.value)
        assertTrue(actions.takeGalleryRequest())
        actions.galleryShown(true)
        assertEquals(DeviceResult.OK, first.await())
        assertFalse("a recreated screen finds nothing waiting", actions.galleryRequest.value)
        assertFalse(actions.takeGalleryRequest())
        val second = async { actions.outcome("gallery.open") }
        yield()
        assertTrue("a second request opens it again", actions.takeGalleryRequest())
        actions.galleryShown(true)
        assertEquals(DeviceResult.OK, second.await())
    }

    /** The answer is what the screen did: it refuses the gallery once the crash screen is up, and nothing is kept when no screen takes it. */
    @Test
    fun `a gallery request is answered with what the screen did`() = runBlocking {
        var phase = CrashPhase.ARMED
        val actions = deviceActions(phaseNow = { phase }).apply { host = RecordingHost() }
        val refused = async { actions.outcome("gallery.open") }
        yield()
        // A check-in begins before the screen takes it; the screen refuses to open.
        phase = CrashPhase.CHECK_IN
        assertTrue(actions.takeGalleryRequest())
        actions.galleryShown(false)
        assertEquals(DeviceResult.denied(CRASH_INCIDENT), refused.await())

        phase = CrashPhase.ARMED
        val untaken = async { actions.outcome("gallery.open") }
        assertEquals("no screen took it", DeviceResult("failed", "device.locked"), untaken.await())
        assertFalse("and it is not kept for the next screen", actions.galleryRequest.value)
    }

    /** A screen whose permission prompt is left unanswered. */
    private class PromptLeftOpen : DeviceActivityHost {
        val prompts = mutableListOf<String>()
        val launched = mutableListOf<Intent>()
        override suspend fun requestPermission(permission: String): Boolean { prompts += permission; awaitCancellation() }
        override fun launch(intent: Intent): Boolean { launched += intent; return true }
    }

    /**
     * A command that began before the crash waits on a permission prompt: once the check-in begins
     * the prompt counts as refused, so the call the rider asks for does not wait behind it.
     */
    @Test
    fun `a prompt left open when the check-in begins does not hold up the call`() = runBlocking {
        var phase = CrashPhase.ARMED
        val screen = PromptLeftOpen()
        val actions = deviceActions(region = "US", phaseNow = { phase }, speedKmh = 0.0).apply { host = screen }
        val torch = async { actions.outcome("torch.set", mapOf("on" to true)) }
        repeat(20) { if (screen.prompts.isEmpty()) yield() }
        assertEquals("the torch asked for the camera", listOf(android.Manifest.permission.CAMERA), screen.prompts)
        phase = CrashPhase.CHECK_IN
        val call = withTimeout(5_000) { actions.outcome("call.dial", mapOf("number" to "120")) }
        assertEquals(DeviceResult.OK, call)
        assertEquals("tel:911", screen.launched.single().data.toString())
        assertEquals("the stale command is refused", DeviceResult.denied("permission.camera"), torch.await())
    }

    /** The session tells the actions a check-in began: a prompt still open is refused at once. */
    @Test
    fun `a check-in refuses a prompt still open`() = runBlocking {
        var phase = CrashPhase.ARMED
        val screen = PromptLeftOpen()
        val actions = deviceActions(phaseNow = { phase }).apply { host = screen }
        val torch = async { actions.outcome("torch.set", mapOf("on" to true)) }
        repeat(20) { if (screen.prompts.isEmpty()) yield() }
        assertEquals(1, screen.prompts.size)
        phase = CrashPhase.CHECK_IN
        actions.incidentStarted()
        assertEquals(DeviceResult.denied("permission.camera"), withTimeout(5_000) { torch.await() })
    }

    /** A refused command that waited its turn behind another is checked again once it has the turn. */
    @Test
    fun `a command that waited its turn is checked against the incident again`() = runBlocking {
        var phase = CrashPhase.ARMED
        val screen = PromptLeftOpen()
        val actions = deviceActions(phaseNow = { phase }).apply { host = screen }
        val torch = async { actions.outcome("torch.set", mapOf("on" to true)) }
        repeat(20) { if (screen.prompts.isEmpty()) yield() }
        val gallery = async { actions.outcome("gallery.open") }
        repeat(5) { yield() }
        assertFalse("the gallery waits its turn", gallery.isCompleted || actions.galleryRequest.value)
        phase = CrashPhase.CHECK_IN
        actions.incidentStarted()
        assertEquals(DeviceResult.denied("permission.camera"), withTimeout(5_000) { torch.await() })
        // Refused as soon as it has the turn, before the screen is asked (which would wait for the screen's answer).
        assertEquals(DeviceResult.denied(CRASH_INCIDENT), withTimeout(GALLERY_ANSWER_MS / 3) { gallery.await() })
        assertFalse("the screen was never asked to open it", actions.galleryRequest.value)
    }

    /**
     * On a locked phone during an incident, what the table refuses is refused for the incident, and
     * what it carries out meets the lock as at any other time.
     */
    @Test
    fun `on a locked phone during an incident the table's refusals come first`() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        shadowOf(context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager).setKeyguardLocked(true)
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            val screen = RecordingHost()
            val actions = deviceActions(phase = phase, speedKmh = 0.0).apply { host = screen }
            assertEquals("$phase", DeviceResult.denied(CRASH_INCIDENT), actions.outcome("gallery.open"))
            assertEquals("$phase", DeviceResult.denied(CRASH_INCIDENT), actions.outcome("music.control", mapOf("control" to "play")))
            val locked = DeviceResult("failed", "device.locked")
            assertEquals("$phase", locked, actions.outcome("music.control", mapOf("control" to "pause")))
            assertEquals("$phase", locked, actions.outcome("torch.set", mapOf("on" to true)))
            assertEquals("$phase", locked, actions.outcome("call.dial", mapOf("number" to "120")))
            assertEquals("$phase", locked, actions.outcome("camera.photo"))
            assertTrue("$phase: nothing asked for or opened", screen.prompts.isEmpty() && screen.launched.isEmpty())
        }
    }
}
