package io.github.henrycooper86.max.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

class AgentProtocolTest {
    @Test
    fun `the app's credential goes in the header and the address is left as typed`() {
        val endpoint = relayEndpoint("wss://relay.example/agent#debug", " new token ")
        assertEquals("wss://relay.example/agent#debug", endpoint.url)
        assertEquals("Bearer new token", endpoint.authorization)
    }

    @Test
    fun `a pasted token is stripped from the address and the app's credential wins`() {
        val endpoint = relayEndpoint("wss://relay.example/agent?region=cn&token=stale#debug", "fresh")
        assertEquals("wss://relay.example/agent?region=cn#debug", endpoint.url)
        assertEquals("Bearer fresh", endpoint.authorization)
    }

    @Test
    fun `with no credential set, a pasted token moves from the address to the header`() {
        val endpoint = relayEndpoint("wss://relay.example/agent?token=pasted+one&token=second&x=1", "  ")
        assertEquals("wss://relay.example/agent?x=1", endpoint.url)
        // The relay reads the first token parameter, decoded as a query value.
        assertEquals("Bearer pasted one", endpoint.authorization)
        assertEquals("wss://relay.example/agent", relayEndpoint("wss://relay.example/agent?token=abc", "").url)
    }

    @Test
    fun `replyStop is read from the capabilities and is off when a relay leaves it out`() {
        fun caps(json: String) = (parseAgentEvent("""{"type":"session.started","provider":"live","mode":"live","capabilities":$json}""") as AgentEvent.SessionStarted).capabilities
        assertTrue(caps("""{"replyStop":true}""").replyStop)
        assertFalse(caps("""{"textInput":true}""").replyStop)
        assertEquals("""{"type":"reply.stop"}""", buildReplyStop())
    }

    @Test
    fun `an assistant transcript without final reads as final, and final false as partial`() {
        fun final(json: String) = (parseAgentEvent("""{"type":"transcript","turnId":"t","deliveryId":"d","speaker":"agent","text":"Hi"$json}""") as AgentEvent.Transcript).final
        assertTrue(final(""))
        assertFalse(final(""","final":false"""))
    }

    @Test
    fun `no credential anywhere sends no header`() {
        val endpoint = relayEndpoint("ws://10.0.2.2:8787/agent?tokenish=1", "")
        assertEquals("ws://10.0.2.2:8787/agent?tokenish=1", endpoint.url)
        assertNull(endpoint.authorization)
    }
    @Test
    fun `preserves an actual zero latency sample but excludes zero packet counters`() {
        val realZero = parseAgentEvent("""{"type":"metric","latencyMs":0}""") as AgentEvent.Metric
        assertEquals(0, realZero.latencyMs)
        for (field in listOf("outgoingFps", "droppedFrames")) {
            val counter = parseAgentEvent("""{"type":"metric","latencyMs":0,"$field":0}""") as AgentEvent.Metric
            assertNull("$field is a packet counter, not a new latency measurement", counter.latencyMs)
        }
        val mixed = parseAgentEvent("""{"type":"metric","latencyMs":23,"outgoingFps":50}""") as AgentEvent.Metric
        assertEquals(23, mixed.latencyMs)
    }

    private fun startJson(voiceProvider: String? = null) = org.json.JSONObject(
        buildSessionStart(
            voiceGender = VoiceGender.FEMALE,
            voicePersonality = VoicePersonality.CONCISE,
            rideMode = RideMode.RIDE,
            scenario = DemoScenario.COMMUTE,
            lat = null,
            lon = null,
            voiceProvider = voiceProvider
        )
    )

    @Test
    fun `session start carries voiceProvider only when chosen`() {
        assertEquals("live", startJson("live").getString("voiceProvider"))
        assertEquals(false, startJson(null).has("voiceProvider"))
        assertEquals(false, startJson("  ").has("voiceProvider"))
        assertEquals("female", startJson("live").getString("voiceGender"))
    }

    @Test
    fun `session start declares protocol version 1 for the relay's mismatch log`() {
        val start = startJson()
        assertEquals(1, start.getInt("protocol"))
        assertEquals(PROTOCOL_VERSION, start.getInt("protocol"))
    }

    @Test
    fun `session start omits voicePersonality when no style was picked`() {
        fun start(p: VoicePersonality?) = JSONObject(
            buildSessionStart(VoiceGender.FEMALE, p, RideMode.RIDE, DemoScenario.COMMUTE, null, null)
        )
        assertEquals(false, start(null).has("voicePersonality"))
        assertEquals("coach", start(VoicePersonality.COACH).getString("voicePersonality"))
    }

    @Test
    fun `voice personality has the twelve shared wire ids in order`() {
        assertEquals(
            listOf("concise", "friendly", "technical", "rally", "calm", "cheerful", "professional", "teacher", "storyteller", "caring", "playful", "coach"),
            VoicePersonality.entries.map { it.wire }
        )
        assertEquals(VoicePersonality.CARING, VoicePersonality.fromWire("caring"))
        assertNull(VoicePersonality.fromWire("nope"))
        assertNull(VoicePersonality.fromWire(null))
    }

    private fun started(fields: String) = parseAgentEvent(
        """{"type":"session.started","provider":"openai","mode":"live","capabilities":{},$fields}"""
    ) as AgentEvent.SessionStarted

    @Test
    fun `session start sends the resume id only when reconnecting`() {
        fun startJson(resume: String?) = JSONObject(
            buildSessionStart(
                voiceGender = VoiceGender.FEMALE,
                voicePersonality = VoicePersonality.CONCISE,
                rideMode = RideMode.RIDE,
                scenario = DemoScenario.COMMUTE,
                lat = null,
                lon = null,
                resume = resume
            )
        )
        // A new conversation leaves it out; only a reconnect sends the relay's id back.
        assertEquals(false, startJson(null).has("resume"))
        assertEquals(false, startJson("").has("resume"))
        assertEquals("rsm_Zk3p0xT1q8mYVw2n5HcA9rUe7LdJbG4s", startJson("rsm_Zk3p0xT1q8mYVw2n5HcA9rUe7LdJbG4s").getString("resume"))
    }

    @Test
    fun `session started keeps the resume id and the relay's protocol version`() {
        val current = started(""""protocol":2,"resume":"rsm_abc"""")
        assertEquals("rsm_abc", current.resume)
        assertEquals(2, current.relayProtocol)
        // A relay older than resumption and the version handshake says neither.
        val older = started("")
        assertNull(older.resume)
        assertNull(older.relayProtocol)
    }

    @Test
    fun `session started keeps only a resume id that can be sent back and a version that is a number`() {
        assertNull(started(""""resume":""""").resume)
        assertNull(started(""""resume":17""").resume)
        assertEquals(2, started(""""protocol":2.0""").relayProtocol)
        assertNull(started(""""protocol":"2"""").relayProtocol)
    }

    @Test
    fun `session ended and agent changed are parsed instead of dropped`() {
        assertEquals(AgentEvent.SessionEnded("max_duration"), parseAgentEvent("""{"type":"session.ended","reason":"max_duration"}"""))
        assertEquals(AgentEvent.SessionEnded("agent"), parseAgentEvent("""{"type":"session.ended","reason":"agent"}"""))
        assertEquals(AgentEvent.AgentChanged("billing"), parseAgentEvent("""{"type":"agent.changed","agent":"billing"}"""))
        // A reason that is not a string still ends the conversation, without a named cause.
        assertEquals(AgentEvent.SessionEnded("ended"), parseAgentEvent("""{"type":"session.ended","reason":null}"""))
        // An agent that is not a name is no event.
        assertEquals(AgentEvent.Unhandled, parseAgentEvent("""{"type":"agent.changed","agent":""}"""))
        assertEquals(AgentEvent.Unhandled, parseAgentEvent("""{"type":"agent.changed","agent":7}"""))
    }

    @Test
    fun `only a final rider transcript is heard as a reply to the crash check-in`() {
        fun transcript(speaker: String, text: String, final: Boolean) = parseAgentEvent(
            org.json.JSONObject().put("type", "transcript").put("turnId", "t").put("deliveryId", "d")
                .put("speaker", speaker).put("text", text).put("final", final).toString()
        ) as AgentEvent.Transcript
        // Partial hypotheses of the check-in line heard back start with the bare answer.
        for (partial in listOf("我没事", "I'm OK", "没事", "取消")) {
            org.junit.Assert.assertNull(partial, crashReplyText(transcript("rider", partial, final = false)))
        }
        org.junit.Assert.assertNull(crashReplyText(transcript("agent", "我没事", final = true)))
        org.junit.Assert.assertEquals("我没事", crashReplyText(transcript("rider", "我没事", final = true)))
    }

    @Test
    fun `the rider's speech stops the agent's speech but not a crash line being said`() {
        assertTrue("the agent's own reply is cut", speechStopCutsTts(sparingCrashLines = true, crashLineSpeaking = false))
        assertFalse("a crash line is said to the end", speechStopCutsTts(sparingCrashLines = true, crashLineSpeaking = true))
        assertTrue("a stop that spares nothing cuts it too", speechStopCutsTts(sparingCrashLines = false, crashLineSpeaking = true))
    }

    @Test
    fun `a device result names its command, and anything else names none`() {
        assertEquals("c-1", deviceResultCommandId(JSONObject().put("type", "device.result").put("commandId", "c-1").toString()))
        assertNull(deviceResultCommandId("not json"))
    }

    @Test
    fun `while an incident is open the phone's voice says only crash lines`() {
        assertTrue(crashLineSpoken("max-tts-4", crashLinesOnly = false))
        assertTrue(crashLineSpoken("${CRASH_UTTERANCE_PREFIX}2", crashLinesOnly = true))
        assertFalse("a hazard, heat or focus note is dropped, not queued", crashLineSpoken("max-tts-4", crashLinesOnly = true))
    }
}
