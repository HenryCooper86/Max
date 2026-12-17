package io.github.henrycooper86.max.agent

import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import io.github.henrycooper86.max.ui.Str
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import android.speech.tts.TextToSpeech
import java.util.Locale

/** The speaker button in the real session: it never uses the phone's voice, and hands-free keeps it shut. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class AgentSessionReadAloudTest {
    @get:Rule val language = AppLanguageReset()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private lateinit var relay: LoopbackRelay
    private lateinit var session: AgentSession
    private val item = TranscriptItem(id = 3, at = 0, speaker = Speaker.AGENT, text = "Hello", final = true, language = "en")

    private class NoCapture : PcmCapture {
        override fun start() = Unit
        override fun stop() = Unit
    }

    private val said = mutableListOf<String>()

    /** The phone's voice, recording anything it is asked to say. */
    private inner class Voice(context: Context) : TextToSpeech(context, null) {
        override fun speak(text: CharSequence?, queueMode: Int, params: android.os.Bundle?, utteranceId: String?): Int { said += text.toString(); return SUCCESS }
        override fun stop(): Int = SUCCESS
        override fun setLanguage(loc: Locale?): Int = LANG_AVAILABLE
    }

    @Before
    fun setUp() {
        relay = LoopbackRelay()
        installAndroidKeyStoreStandIn()
        session = AgentSession(ApplicationProvider.getApplicationContext<Context>(), scope, captureFactory = { _, _, _ -> NoCapture() }, crashWithInjectedCapture = true)
        session.useVoiceForTest(Voice(ApplicationProvider.getApplicationContext()))
    }

    @After
    fun tearDown() {
        session.readAloud.release()
        session.stop()
        shadowOf(Looper.getMainLooper()).idle()
        scope.cancel()
        relay.close()
    }

    @Test
    fun `an unreachable relay ends loading with a note and the phone's voice never speaks`() {
        val dead = RelayEndpoint("ws://127.0.0.1:1/agent", "t")
        assertTrue(session.speakMessage(item, dead, false))
        val deadline = System.nanoTime() + 10_000_000_000
        while (session.readAloudNote.value == null && System.nanoTime() < deadline) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
        assertEquals(Str.READ_ALOUD_FAILED, session.readAloudNote.value)
        assertNull(session.loadingMessage.value); assertNull(session.speakingMessage.value)
        assertTrue("no fallback to TextToSpeech", said.isEmpty())
    }

    @Test
    fun `it does not start during hands-free`() {
        session.start(relay.agentUrl, allowSelfSignedTls = false)
        val deadline = System.nanoTime() + 10_000_000_000
        while (!session.state.value.handsFree && System.nanoTime() < deadline) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) }
        assertTrue(session.state.value.handsFree)
        assertFalse(session.speakMessage(item, RelayEndpoint(relay.agentUrl, ""), false))
        assertNull(session.loadingMessage.value)
    }
}
