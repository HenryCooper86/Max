package io.github.henrycooper86.max.crash

import org.junit.Assert.assertEquals
import org.junit.Test

class EmergencyNumberTest {
    @Test fun `each region gets its own emergency number`() {
        val table = mapOf(
            "120" to listOf("CN"),
            "911" to listOf("US", "CA", "MX", "PH"),
            "999" to listOf("GB", "HK", "MO", "MY"),
            "995" to listOf("SG"),
            "000" to listOf("AU"),
            "111" to listOf("NZ"),
            "119" to listOf("JP", "KR", "TW"),
            "112" to listOf("DE", "FR", "IN", "BR", "ZA"),
        )
        for ((number, regions) in table) for (region in regions) assertEquals(region, number, emergencyNumber(region))
        // Telephony reports the code in lower case.
        assertEquals("911", emergencyNumber("us"))
        assertEquals("999", emergencyNumber(" gb "))
    }

    @Test fun `an unknown region keeps 120`() {
        for (region in listOf(null, "", "  ", "U", "USA", "1A", "ü1")) assertEquals("$region", "120", emergencyNumber(region))
    }

    @Test fun `only the relay's three numbers follow the region, and only outside China`() {
        assertEquals("911", relayDialNumber("120", "US"))
        assertEquals("911", relayDialNumber("110", "US"))
        assertEquals("911", relayDialNumber("122", "US"))
        assertEquals("112", relayDialNumber("110", "DE"))
        for (number in listOf("110", "120", "122")) {
            assertEquals(number, relayDialNumber(number, "CN"))
            assertEquals(number, relayDialNumber(number, null))
            assertEquals(number, relayDialNumber(number, "??"))
        }
        for (number in listOf("119", "911", "112", "13800000000", "+8613800000000", "1200")) {
            assertEquals(number, relayDialNumber(number, "US"))
        }
    }
}
