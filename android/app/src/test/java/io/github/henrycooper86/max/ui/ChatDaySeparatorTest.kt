package io.github.henrycooper86.max.ui

import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Where the chat list puts a day caption, and what it calls the day. */
class ChatDaySeparatorTest {
    private val zone = ZoneId.of("Asia/Shanghai")
    private fun at(y: Int, m: Int, d: Int, h: Int = 12, min: Int = 0) =
        LocalDateTime.of(y, m, d, h, min).atZone(zone).toInstant().toEpochMilli()

    private val now = at(2026, 12, 19, 15)

    @Test
    fun `messages of one day have no separator after the first`() {
        val result = daySeparators(listOf(at(2026, 12, 19, 9), at(2026, 12, 19, 10)), now, zone)
        assertEquals(listOf(null, null), result)
    }

    @Test
    fun `a first message from today has no separator`() {
        assertEquals(listOf<DaySeparator?>(null), daySeparators(listOf(at(2026, 12, 19, 8)), now, zone))
    }

    @Test
    fun `a first message from yesterday is named yesterday and today follows with its own`() {
        val result = daySeparators(listOf(at(2026, 12, 18, 20), at(2026, 12, 19, 8)), now, zone)
        assertEquals(DaySeparator(DayKind.YESTERDAY, LocalDate.of(2026, 12, 18)), result[0])
        assertEquals(DaySeparator(DayKind.TODAY, LocalDate.of(2026, 12, 19)), result[1])
    }

    @Test
    fun `an older day of this year and a day of another year are told apart`() {
        val result = daySeparators(listOf(at(2025, 12, 17), at(2026, 12, 17), at(2026, 12, 19)), now, zone)
        assertEquals(DaySeparator(DayKind.OTHER_YEAR, LocalDate.of(2025, 12, 17)), result[0])
        assertEquals(DaySeparator(DayKind.THIS_YEAR, LocalDate.of(2026, 12, 17)), result[1])
        assertEquals(DayKind.TODAY, result[2]?.kind)
    }

    @Test
    fun `a minute before and after midnight are two days`() {
        val result = daySeparators(listOf(at(2026, 12, 18, 23, 59), at(2026, 12, 19, 0, 1)), now, zone)
        assertEquals(DayKind.YESTERDAY, result[0]?.kind)
        assertEquals(DayKind.TODAY, result[1]?.kind)
    }

    @Test
    fun `the day is the one in the given zone`() {
        // 2026-12-18 17:00 UTC is already the 19th in Shanghai but still the 18th in New York.
        val instant = at(2026, 12, 19, 1)
        val shanghai = daySeparators(listOf(instant), now, zone)
        val newYork = daySeparators(listOf(instant), now, ZoneId.of("America/New_York"))
        assertNull(shanghai[0])
        assertEquals(DayKind.YESTERDAY, newYork[0]?.kind)
    }

    @Test
    fun `no messages give no separators`() {
        assertEquals(emptyList<DaySeparator?>(), daySeparators(emptyList(), now, zone))
    }
}
