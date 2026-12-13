package io.github.henrycooper86.max.ui

import androidx.compose.ui.graphics.Color
import io.github.henrycooper86.max.agent.AgentSession
import io.github.henrycooper86.max.agent.ConnectionState
import io.github.henrycooper86.max.agent.TurnState
import io.github.henrycooper86.max.ui.theme.VisorColors
import io.github.henrycooper86.max.ui.theme.parseAccentHex
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class VisorThemeTest {
    @Test
    fun `default tokens match the Visor spec`() {
        val c = VisorColors()
        assertEquals(Color(0xFF0B0C0E), c.bg)
        assertEquals(Color(0xFF131518), c.surface1)
        assertEquals(Color(0xFF1A1D21), c.surface2)
        assertEquals(Color(0xFF23272C), c.surface3)
        assertEquals(Color(0xFFF2F4F5), c.text)
        assertEquals(Color(0xFFA3ABB3), c.textSecondary)
        assertEquals(Color(0xFF6B737C), c.textTertiary)
        assertEquals(Color(0xFFC6F432), c.accent)
        assertEquals(Color(0xFFFF7A45), c.user)
        assertEquals(Color(0xFFFF5A4D), c.danger)
        assertEquals(Color(0xFFFFC53D), c.warn)
        assertEquals(Color(0xFF3DDC97), c.ok)
        assertEquals(0.08f, c.line.alpha, 0.005f)
        assertEquals(0.14f, c.lineStrong.alpha, 0.005f)
    }

    @Test
    fun `accent is a runtime value and accentSoft follows it at 14 percent`() {
        val branded = VisorColors(accent = Color(0xFF3366FF))
        assertEquals(Color(0xFF3366FF), branded.accent)
        assertEquals(0.14f, branded.accentSoft.alpha, 0.005f)
        assertEquals(branded.accent.copy(alpha = 0.14f), branded.accentSoft)
    }

    @Test
    fun `accent hex parsing accepts RRGGBB only`() {
        assertEquals(Color(0xFF112233), parseAccentHex("#112233"))
        assertEquals(Color(0xFFAABBCC), parseAccentHex(" aabbcc "))
        assertNull(parseAccentHex("#12345"))
        assertNull(parseAccentHex("#GGHHII"))
        assertNull(parseAccentHex(null))
    }

    private fun state(handsFree: Boolean = true, connection: ConnectionState = ConnectionState.READY,
                      turn: TurnState = TurnState.IDLE, muted: Boolean = false) =
        AgentSession.State(handsFree = handsFree, connection = connection, turnState = turn, micMuted = muted)

    @Test
    fun `visor mode follows session state`() {
        assertEquals(VisorMode.IDLE, visorMode(state(handsFree = false, connection = ConnectionState.OFFLINE)))
        assertEquals(VisorMode.OFFLINE, visorMode(state(connection = ConnectionState.OFFLINE)))
        assertEquals(VisorMode.OFFLINE, visorMode(state(connection = ConnectionState.DEGRADED)))
        assertEquals(VisorMode.CONNECTING, visorMode(state(connection = ConnectionState.CONNECTING)))
        assertEquals(VisorMode.CONNECTING, visorMode(state(connection = ConnectionState.PROVIDER)))
        assertEquals(
            "socket open, the assistant's session not started: still connecting",
            VisorMode.CONNECTING, visorMode(state(connection = ConnectionState.RELAY, turn = TurnState.LISTENING))
        )
        assertEquals(VisorMode.LISTENING, visorMode(state(turn = TurnState.LISTENING)))
        assertEquals(VisorMode.LISTENING, visorMode(state(turn = TurnState.HEARING)))
        assertEquals(VisorMode.THINKING, visorMode(state(turn = TurnState.THINKING)))
        assertEquals(VisorMode.SPEAKING, visorMode(state(turn = TurnState.SPEAKING)))
        assertEquals(VisorMode.IDLE, visorMode(state(turn = TurnState.LISTENING, muted = true)))
    }

    @Test
    fun `a tool at work shows as thinking unless the wearer is speaking`() {
        val working = io.github.henrycooper86.max.agent.ToolStatus("find_fuel", failed = false)
        assertEquals(VisorMode.THINKING, visorMode(state(turn = TurnState.LISTENING).copy(toolStatus = working)))
        assertEquals(VisorMode.THINKING, visorMode(state(turn = TurnState.IDLE).copy(toolStatus = working)))
        assertEquals(VisorMode.LISTENING, visorMode(state(turn = TurnState.HEARING).copy(toolStatus = working)))
        assertEquals(VisorMode.SPEAKING, visorMode(state(turn = TurnState.SPEAKING).copy(toolStatus = working)))
        val failed = io.github.henrycooper86.max.agent.ToolStatus("find_fuel", failed = true)
        assertEquals(VisorMode.LISTENING, visorMode(state(turn = TurnState.LISTENING).copy(toolStatus = failed)))
    }

    @Test
    fun `thinking dots take turns and hold still with animations off`() {
        assertEquals(0f, thinkingDotLift(0, 0f, still = false), 1e-5f)
        assertEquals("at the top 40% in", 1f, thinkingDotLift(0, 0.4f, still = false), 1e-5f)
        assertEquals("the next dot follows 0.15 s later", 1f, thinkingDotLift(1, 0.4f + 0.15f / 1.1f, still = false), 1e-4f)
        assertEquals("at rest for the last fifth", 0f, thinkingDotLift(0, 0.9f, still = false), 1e-5f)
        for (index in 0..2) {
            assertEquals(1f, thinkingDotLift(index, 0.7f, still = true), 0f)
            for (step in 0..40) assertTrue(thinkingDotLift(index, step / 40f, still = false) in 0f..1f)
        }
    }

    @Test
    fun `the connecting sweep rests mid-lens with animations off`() {
        assertEquals(0.5f, sweepHead(0f, still = true), 0f)
        assertEquals(-0.2f, sweepHead(0f, still = false), 1e-6f)
        assertEquals(1.2f, sweepHead(1f, still = false), 1e-6f)
    }

    @Test
    fun `idle wave is flat and listening energy tracks the mic level`() {
        val flat = (0..20).maxOf { abs(visorWave(it / 20f, visorEnergy(VisorMode.IDLE, 0f), 0.3f)) }
        assertTrue("idle should be nearly flat, was $flat", flat < 0.05f)
        assertEquals(0f, visorEnergy(VisorMode.CONNECTING, 0.9f), 0f)
        assertTrue(visorEnergy(VisorMode.LISTENING, 0.9f) > visorEnergy(VisorMode.LISTENING, 0.1f))
        assertTrue(visorEnergy(VisorMode.SPEAKING, 0f) > visorEnergy(VisorMode.THINKING, 0f))
        // Ends always taper to the baseline.
        assertEquals(0f, visorWave(0f, 1f, 0.4f), 1e-4f)
        assertEquals(0f, visorWave(1f, 1f, 0.4f), 1e-4f)
    }
}
