package io.github.henrycooper86.max.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NavDetailsPresentationTest {
    @Test
    fun `a closed sheet stays closed when the card is drawn again for the same route`() {
        val details = NavDetailsPresentation()
        details.follow("人民广场", null)
        assertTrue("a route that needs no approval opens its details", details.showing)
        details.close()
        // Turning the phone builds a new card, which follows the same guidance again.
        details.follow("人民广场", null)
        assertFalse(details.showing)
    }

    @Test
    fun `a new destination opens its details again`() {
        val details = NavDetailsPresentation()
        details.follow("人民广场", null)
        details.close()
        details.follow("外滩", null)
        assertTrue(details.showing)
    }

    @Test
    fun `the same destination after navigation ended opens again`() {
        val details = NavDetailsPresentation()
        details.follow("人民广场", null)
        details.close()
        details.follow(null, null)
        assertFalse(details.showing)
        details.follow("人民广场", null)
        assertTrue(details.showing)
    }

    @Test
    fun `a route awaiting approval opens once it is approved`() {
        val details = NavDetailsPresentation()
        details.follow("人民广场", "confirm-1")
        assertFalse(details.showing)
        details.follow("人民广场", "confirm-1")
        assertFalse(details.showing)
        details.follow("人民广场", null)
        assertTrue(details.showing)
        details.close()
        details.follow("人民广场", null)
        assertFalse(details.showing)
        details.open()
        assertTrue(details.showing)
    }

    @Test
    fun `nothing opens while the crash screen is up, and nothing comes back after`() {
        var crash = true
        val details = NavDetailsPresentation(blocked = { crash })
        details.follow("人民广场", null)
        assertFalse("a new route does not open over the crash screen", details.showing)
        details.open()
        assertFalse(details.showing)
        details.follow("外滩", "confirm-1"); details.follow("外滩", null)
        assertFalse("nor an approval", details.showing)
        crash = false
        details.follow("外滩", null)
        assertFalse("not reopened for what came during the incident", details.showing)
        details.open()
        assertTrue(details.showing)
    }
}
