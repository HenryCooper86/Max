package io.github.henrycooper86.max.actions

import io.github.henrycooper86.max.crash.CrashPhase
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The incident rule for device commands, row by row, in each incident phase and outside one. */
class IncidentCommandsTest {
    private val rows: List<Triple<String, Map<String, Any?>, IncidentHandling>> = listOf(
        Triple("call.dial", mapOf("number" to "120"), IncidentHandling.CARRY_OUT),
        Triple("call.dial", mapOf("name" to "老婆"), IncidentHandling.CARRY_OUT),
        Triple("sms.compose", mapOf("name" to "老婆", "body" to "我摔车了"), IncidentHandling.CARRY_OUT),
        Triple("torch.set", mapOf("on" to true), IncidentHandling.CARRY_OUT),
        Triple("volume.set", mapOf("direction" to "up"), IncidentHandling.CARRY_OUT),
        Triple("music.control", mapOf("control" to "pause"), IncidentHandling.CARRY_OUT),
        Triple("music.control", mapOf("control" to "stop"), IncidentHandling.CARRY_OUT),
        Triple("music.control", mapOf("control" to "play"), IncidentHandling.REFUSE),
        Triple("music.control", mapOf("control" to "next"), IncidentHandling.REFUSE),
        Triple("music.control", mapOf("control" to "previous"), IncidentHandling.REFUSE),
        Triple("camera.photo", emptyMap(), IncidentHandling.CARRY_OUT),
        Triple("camera.record", mapOf("start" to true), IncidentHandling.CARRY_OUT),
        Triple("camera.record", mapOf("start" to false), IncidentHandling.CARRY_OUT),
        Triple("gallery.describe", emptyMap(), IncidentHandling.CARRY_OUT),
        Triple("gallery.open", emptyMap(), IncidentHandling.REFUSE),
        Triple("destination.show", mapOf("query" to "人民广场"), IncidentHandling.REFUSE),
        Triple("navigation.start", mapOf("query" to "人民广场"), IncidentHandling.REFUSE),
        Triple("navigation.stop", emptyMap(), IncidentHandling.CARRY_OUT),
        Triple("system.shutdown", emptyMap(), IncidentHandling.AS_USUAL),
    )

    @Test
    fun `every command in every incident phase`() {
        for (phase in listOf(CrashPhase.CHECK_IN, CrashPhase.ALARM, CrashPhase.ESCALATED)) {
            for ((action, args, expected) in rows) assertEquals("$phase $action $args", expected, incidentHandling(action, args, phase))
        }
    }

    @Test
    fun `outside an incident nothing here applies`() {
        for (phase in listOf(CrashPhase.ARMED, CrashPhase.CANDIDATE)) {
            for ((action, args, _) in rows) assertEquals("$phase $action", IncidentHandling.AS_USUAL, incidentHandling(action, args, phase))
        }
    }

    @Test
    fun `a message during an incident is refused only at a known speed`() {
        assertNull("unknown speed: the rider who is down often has no reading", incidentSmsSpeedRefusal(null))
        assertNull(incidentSmsSpeedRefusal(0.0))
        assertNull(incidentSmsSpeedRefusal(4.9))
        assertEquals(DeviceResult.denied("unsafe.speed"), incidentSmsSpeedRefusal(5.0))
        assertEquals(DeviceResult.denied("unsafe.speed"), incidentSmsSpeedRefusal(30.0))
    }
}
