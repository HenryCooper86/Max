package io.github.henrycooper86.max.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BrandingTest {
    @Test
    fun `parses assistant branding and voice backends from health`() {
        val info = parseHealth(
            """{"ok":true,
              "assistant":{"name":"Aria","device":"glasses","wakePhrase":"hey aria","accentColor":"#3366FF"},
              "voice":{"active":"live","switching":true,"providers":[
                {"id":"demo","label":"Demo","kind":"demo","configured":true},
                {"id":"live","label":"Live","kind":"live","configured":false,"description":"Realtime"}]}}"""
        )!!
        assertEquals("Aria", info.assistant?.name)
        assertEquals(DeviceKind.GLASSES, info.assistant?.device)
        assertEquals("hey aria", info.assistant?.wakePhrase)
        assertEquals("#3366FF", info.assistant?.accentHex)
        val voice = info.voice!!
        assertTrue(voice.switching)
        assertEquals("Live", voice.activeLabel)
        assertEquals(2, voice.providers.size)
        assertFalse(voice.providers[1].configured)
        assertEquals("Realtime", voice.providers[1].description)
        assertNull(voice.providers[0].description)
    }

    @Test
    fun `health keeps a valid owner voiceStyle and drops an unknown one`() {
        assertEquals(
            io.github.henrycooper86.max.agent.VoicePersonality.STORYTELLER,
            parseHealth("""{"assistant":{"voiceStyle":"storyteller"}}""")!!.assistant?.voiceStyle
        )
        assertNull(parseHealth("""{"assistant":{"voiceStyle":"shouty"}}""")!!.assistant?.voiceStyle)
        assertNull(parseHealth("""{"assistant":{"name":"A"}}""")!!.assistant?.voiceStyle)
    }

    @Test
    fun `provider descriptionZh is read when present and null when absent or empty`() {
        val providers = parseHealth(
            """{"voice":{"providers":[
                {"id":"live","kind":"live","description":"Realtime","descriptionZh":"实时"},
                {"id":"demo","kind":"demo","description":"Demo"},
                {"id":"pipeline","kind":"pipeline","description":"Queued","descriptionZh":""}]}}"""
        )!!.voice!!.providers
        assertEquals("实时", providers[0].descriptionZh)
        assertNull(providers[1].descriptionZh)
        assertNull(providers[2].descriptionZh)
    }

    @Test
    fun `provider description follows the interface language and falls back to English`() {
        val both = VoiceProviderInfo("live", "Live", "live", true, description = "Realtime", descriptionZh = "实时")
        val englishOnly = VoiceProviderInfo("demo", "Demo", "demo", true, description = "Demo")
        assertEquals("实时", both.localizedDescription(AppLanguage.ZH))
        assertEquals("Realtime", both.localizedDescription(AppLanguage.EN))
        assertEquals("Demo", englishOnly.localizedDescription(AppLanguage.ZH))
        assertEquals("Demo", englishOnly.localizedDescription(AppLanguage.EN))
    }

    @Test
    fun `provider local flag is true when sent and false when absent`() {
        val providers = parseHealth(
            """{"voice":{"providers":[
                {"id":"local","kind":"local","local":true},
                {"id":"live","kind":"live"}]}}"""
        )!!.voice!!.providers
        assertTrue(providers[0].local)
        assertFalse(providers[1].local)
    }

    @Test
    fun `unconfigured local backend shows not set up instead of needs key`() {
        val local = VoiceProviderInfo("local", "Local", "local", configured = false, local = true)
        val remote = VoiceProviderInfo("live", "Live", "live", configured = false)
        assertEquals(Str.NEEDS_SETUP, local.missingLine())
        assertEquals(Str.NEEDS_KEY, remote.missingLine())
    }

    @Test
    fun `absent optional parts leave defaults alone`() {
        val info = parseHealth("""{"ok":true}""")!!
        assertNull(info.assistant)
        assertNull(info.voice)
        assertNotNull(parseHealth("{}"))
        assertNull(parseHealth("not json"))
    }

    @Test
    fun `voice block without switching is read only and bad providers are dropped`() {
        val voice = parseHealth("""{"voice":{"active":"demo","providers":[{"label":"no id"},{"id":"demo","kind":"demo"}]}}""")!!.voice!!
        assertFalse(voice.switching)
        assertEquals(1, voice.providers.size)
        assertEquals("demo", voice.activeLabel)
    }

    @Test
    fun `the visor's spoken state uses the assistant name`() {
        val state = io.github.henrycooper86.max.agent.AgentSession.State(
            handsFree = true,
            connection = io.github.henrycooper86.max.agent.ConnectionState.READY,
            turnState = io.github.henrycooper86.max.agent.TurnState.THINKING
        )
        assertEquals("Aria 思考中…", visorSpokenState(state, "Aria"))
        assertEquals("Max 思考中…", visorSpokenState(state))
    }
}
