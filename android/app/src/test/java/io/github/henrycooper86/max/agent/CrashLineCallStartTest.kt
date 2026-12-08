package io.github.henrycooper86.max.agent

import android.Manifest
import android.app.Application
import android.content.Context
import android.media.AudioManager
import android.os.Bundle
import android.os.Looper
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.crash.CrashSample
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.ui.Str
import io.github.henrycooper86.max.ui.tr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToneGenerator
import java.time.Duration
import java.util.Locale

/**
 * Hands-free that starts while another app's call already has the phone's communication mode: that mode is the
 * call's, not Max's own, so the crash lines are held and the siren is silent until the call is over, and ending
 * hands-free leaves the call's mode alone.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashLineCallStartTest {
    @get:Rule val language = AppLanguageReset()
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val audio = app.getSystemService(AudioManager::class.java)
    private val relay = MemoryRelay()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var session: AgentSession
    private val said = mutableListOf<String>()
    private val looper get() = shadowOf(Looper.getMainLooper())

    /** Only what the phone's voice was asked to say; nothing finishes a line by itself. */
    private inner class Voice(context: Context) : TextToSpeech(context, null) {
        override fun speak(text: CharSequence?, queueMode: Int, params: Bundle?, utteranceId: String?): Int {
            said += text.toString(); return SUCCESS
        }
        override fun stop(): Int = SUCCESS
        override fun setLanguage(loc: Locale?): Int = LANG_AVAILABLE
    }

    @Before fun start() {
        installAndroidKeyStoreStandIn()
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.RECORD_AUDIO)
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        session = AgentSession(app, scope, navDispatcher = Dispatchers.Main)
        session.socketFactoryForTest = relay
        session.crashPostForTest = { _, _, _, _ -> }
        session.crashLocateForTest = { 31.2 to 121.4 }
        session.useVoiceForTest(Voice(app))
        session.start("ws://relay.test/agent", allowSelfSignedTls = false)
        val until = System.nanoTime() + 5_000_000_000L
        while (relay.sessionStarts().isEmpty() && System.nanoTime() < until) { looper.idle(); Thread.sleep(1) }
        relay.current!!.sendText(LoopbackRelay.sessionStarted()); looper.idle()
        assertEquals(ConnectionState.READY, session.state.value.connection)
    }

    @After fun end() { audio.mode = AudioManager.MODE_NORMAL; session.shutDownForTest(); looper.idle(); scope.cancel(); looper.idle() }

    private fun crash() {
        val t = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) session.crash.controller.sample(CrashSample(t + at, 5.0, 0.0, speed))
        looper.idle()
    }

    @Test fun `a call already in the communication mode holds the crash lines and the siren`() {
        crash()
        looper.idleFor(Duration.ofSeconds(1))
        assertTrue("nothing said into the call: $said", said.isEmpty())
        ShadowToneGenerator.reset()
        looper.idleFor(Duration.ofSeconds(16))
        assertTrue("no siren during the call", ShadowToneGenerator.getPlayedTones().isEmpty())
        audio.mode = AudioManager.MODE_NORMAL
        looper.idleFor(Duration.ofSeconds(1))
        assertEquals("the check-in once the call is over", listOf(tr(Str.CRASH_CHECK_SPOKEN)), said)
        looper.idleFor(Duration.ofSeconds(16))
        assertTrue("the siren is back", ShadowToneGenerator.getPlayedTones().isNotEmpty())
        session.crash.controller.cancel(); looper.idle()
    }

    @Test fun `hands-free ending leaves the other app's call its mode`() {
        session.stop(); looper.idle()
        assertEquals(AudioManager.MODE_IN_COMMUNICATION, audio.mode)
    }
}
