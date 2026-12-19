package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.ui.ChatLink
import io.github.henrycooper86.max.ui.chatLinks
import io.github.henrycooper86.max.ui.parseHealth
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Chat composer's state for each case of the contract, and the small pure parts of text chat. */
class TextChatComposerTest {
    private val voiceTyped = ProviderCapabilities(textInput = true)

    private fun state(handsFree: Boolean = false, ready: Boolean = true, caps: ProviderCapabilities = ProviderCapabilities(), speed: Double? = null) =
        AgentSession.State(
            handsFree = handsFree,
            connection = if (ready) ConnectionState.READY else ConnectionState.CONNECTING,
            capabilities = caps, speedKmh = speed
        )

    @Test
    fun `an unknown relay whose last health request failed is unreachable not without text chat`() {
        assertEquals(ComposerMode.UNREACHABLE, composerMode(state(), false, false, relayKnown = false, lastHealthFailed = true))
        assertFalse(ComposerMode.UNREACHABLE.enabled)
        // Before the first answer, or once the relay has said so, it is the old message.
        assertEquals(ComposerMode.NO_TEXT_CHAT, composerMode(state(), false, false, relayKnown = false, lastHealthFailed = false))
        assertEquals(ComposerMode.NO_TEXT_CHAT, composerMode(state(), false, false, relayKnown = true, lastHealthFailed = true))
        // A remembered yes still types, whatever the latest request did.
        assertEquals(ComposerMode.TEXT_CHAT, composerMode(state(), true, false, relayKnown = true, lastHealthFailed = true))
    }

    @Test
    fun `a crash check-in and hands-free still come before an unreachable relay`() {
        assertEquals(ComposerMode.CRASH_LOCKED, composerMode(state(), false, true, relayKnown = false, lastHealthFailed = true))
        assertEquals(ComposerMode.VOICE_TYPED, composerMode(state(handsFree = true, caps = voiceTyped), false, false, relayKnown = false, lastHealthFailed = true))
        assertEquals(ComposerMode.END_HANDS_FREE, composerMode(state(handsFree = true), false, false, relayKnown = false, lastHealthFailed = true))
    }

    @Test
    fun `no voice session and a relay with text chat enables the composer`() {
        val mode = composerMode(state(), textChatAvailable = true, crashActive = false)
        assertEquals(ComposerMode.TEXT_CHAT, mode)
        assertTrue(mode.enabled)
    }

    @Test
    fun `a voice session that accepts typed turns types into it`() {
        val mode = composerMode(state(handsFree = true, caps = voiceTyped), textChatAvailable = false, crashActive = false)
        assertEquals(ComposerMode.VOICE_TYPED, mode)
        assertTrue(mode.enabled)
    }

    @Test
    fun `a voice session without typed turns shows a disabled composer`() {
        val mode = composerMode(state(handsFree = true), textChatAvailable = true, crashActive = false)
        assertEquals(ComposerMode.END_HANDS_FREE, mode)
        assertFalse(mode.enabled)
    }

    @Test
    fun `a relay without text chat and no voice session shows a disabled composer`() {
        val mode = composerMode(state(), textChatAvailable = false, crashActive = false)
        assertEquals(ComposerMode.NO_TEXT_CHAT, mode)
        assertFalse(mode.enabled)
    }

    @Test
    fun `typing locks at walking pace in both kinds of chat, and an unknown speed stays open`() {
        assertEquals(ComposerMode.STOP_TO_TYPE, composerMode(state(speed = 5.0), true, false))
        assertEquals(ComposerMode.TEXT_CHAT, composerMode(state(speed = 4.9), true, false))
        assertEquals(ComposerMode.TEXT_CHAT, composerMode(state(speed = null), true, false))
        assertEquals(ComposerMode.STOP_TO_TYPE, composerMode(state(handsFree = true, caps = voiceTyped, speed = 12.0), true, false))
    }

    @Test
    fun `a crash check-in locks every composer`() {
        assertEquals(ComposerMode.CRASH_LOCKED, composerMode(state(), true, crashActive = true))
        assertEquals(ComposerMode.CRASH_LOCKED, composerMode(state(handsFree = true, caps = voiceTyped), true, crashActive = true))
        assertFalse(ComposerMode.CRASH_LOCKED.enabled)
    }

    @Test
    fun `health says whether the relay takes text chats`() {
        assertTrue(parseHealth("""{"ok":true,"textChat":true}""")!!.textChat)
        assertFalse(parseHealth("""{"ok":true,"textChat":false}""")!!.textChat)
        assertFalse(parseHealth("""{"ok":true}""")!!.textChat)
    }

    @Test
    fun `session start carries the modality only when asked, and session started reports it`() {
        val base = { modality: String? ->
            JSONObject(buildSessionStart(VoiceGender.FEMALE, null, RideMode.NAVIGATION, DemoScenario.COMMUTE, null, null, modality = modality))
        }
        assertEquals("text", base("text").getString("modality"))
        assertFalse(base(null).has("modality"))
        val started = { extra: String ->
            parseAgentEvent("""{"type":"session.started","provider":"p","mode":"live","capabilities":{"textInput":true}$extra}""") as AgentEvent.SessionStarted
        }
        assertEquals("text", started(""","modality":"text"""").modality)
        assertEquals(null, started("").modality)
    }

    @Test
    fun `bare links are found, without the punctuation that ends the sentence`() {
        assertEquals(
            listOf(ChatLink(4..24, "https://example.com/a")),
            chatLinks("see https://example.com/a, ok")
        )
        assertEquals("https://en.wikipedia.org/wiki/A_(b)", chatLinks("(https://en.wikipedia.org/wiki/A_(b))").single().url)
        assertEquals(listOf("http://a.example", "https://b.example/x?y=1"), chatLinks("http://a.example and https://b.example/x?y=1.").map { it.url })
        assertTrue(chatLinks("no links, just www.example.com and https://").isEmpty())
        // Chinese goes on after a link without a space.
        assertEquals("https://example.com/a", chatLinks("见 https://example.com/a，然后继续。").single().url)
        assertEquals("https://example.com/b", chatLinks("打开https://example.com/b看看").single().url)
    }
}
