package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.ui.AppLanguage
import io.github.henrycooper86.max.ui.Localization
import io.github.henrycooper86.max.ui.MemoryGroup
import io.github.henrycooper86.max.ui.groupMemoryItems
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class AuthClientMemoryTest {
    @get:Rule val language = AppLanguageReset()

    private val relay = LocalRelay()
    private val client = AuthClient(debugBuild = false, deliver = { it() })

    @Before fun english() = Localization.forTest(AppLanguage.EN)
    @After fun cleanUp() { relay.close() }

    private val full = """{"ok":true,"memory":{"enabled":true,"updatedAt":5,"turnCount":3,"factCount":2,"summarized":true,"items":[
        {"id":"a","kind":"name","value":"Sam","said":"my name is Sam","at":9,"source":"said"},
        {"id":"b","kind":"place","label":"work","value":"Pier 4","said":"I work at Pier 4","at":8,"source":"learned"},
        {"id":"c","kind":"place","label":"home","value":"12 Elm St","said":"","at":7,"source":"said"},
        {"id":"","kind":"fact","value":"no id","said":"","at":1,"source":"said"},
        {"id":"d","kind":"fact","value":"likes tea","said":"remember I like tea","at":6,"source":"said"}]}}"""

    private fun fetch(): Pair<AuthClient.Memory?, String?> {
        val done = CountDownLatch(1)
        var result: Pair<AuthClient.Memory?, String?> = null to null
        client.fetchMemory(relay.agentUrl, "tok", false) { memory, error -> result = memory to error; done.countDown() }
        assertTrue(done.await(5, TimeUnit.SECONDS))
        return result
    }

    private fun delete(id: String?): Pair<Boolean, String?> {
        val done = CountDownLatch(1)
        var result: Pair<Boolean, String?> = false to null
        client.deleteMemory(relay.agentUrl, "tok", id, false) { ok, error -> result = ok to error; done.countDown() }
        assertTrue(done.await(5, TimeUnit.SECONDS))
        return result
    }

    @Test
    fun `parses items, source and skips rows that cannot be shown or deleted`() {
        val memory = AuthClient.parseMemory(full)!!
        assertEquals(listOf("a", "b", "c", "d"), memory.items.map { it.id })
        assertTrue(memory.enabled)
        assertEquals(3, memory.turnCount)
        assertEquals(2, memory.factCount)
        assertTrue(memory.summarized)
        assertEquals("work", memory.items[1].label)
        assertTrue(memory.items[1].learned)
        assertFalse(memory.items[0].learned)
        assertNull(memory.items[0].label)
        assertEquals("my name is Sam", memory.items[0].said)
    }

    @Test
    fun `an older server with no items gives an empty list`() {
        val memory = AuthClient.parseMemory("""{"ok":true,"memory":{"enabled":true,"turnCount":1,"factCount":0,"summarized":false}}""")!!
        assertTrue(memory.items.isEmpty())
        assertEquals(1, memory.turnCount)
    }

    @Test
    fun `failures and junk parse to nothing`() {
        assertNull(AuthClient.parseMemory("""{"ok":false,"error":"no"}"""))
        assertNull(AuthClient.parseMemory("""{"ok":true}"""))
        assertNull(AuthClient.parseMemory("not json"))
    }

    @Test
    fun `items are grouped with home and work first among places`() {
        val groups = groupMemoryItems(AuthClient.parseMemory(full)!!.items)
        assertEquals(listOf(MemoryGroup.NAME, MemoryGroup.PLACES, MemoryGroup.OTHER), groups.map { it.first })
        assertEquals(listOf("c", "b"), groups[1].second.map { it.id })
    }

    @Test
    fun `fetch sends the session token and returns the memory`() {
        relay.reply = { LocalRelay.Reply(200, full) }
        val (memory, error) = fetch()
        assertNull(error)
        assertNotNull(memory)
        val request = relay.requests.single()
        assertEquals("GET", request.method)
        assertEquals("/auth/memory", request.path)
        assertEquals("Bearer tok", request.headers["authorization"])
    }

    @Test
    fun `fetch reports a server error and an unreadable answer`() {
        relay.reply = { LocalRelay.Reply(401, """{"ok":false,"error":"Sign in again"}""") }
        assertEquals(null to "Sign in again", fetch())
        relay.reply = { LocalRelay.Reply(200, "oops") }
        val (memory, error) = fetch()
        assertNull(memory)
        assertEquals("Couldn't load what's remembered.", error)
    }

    @Test
    fun `deleting one item and clearing everything use the right requests`() {
        relay.reply = { LocalRelay.Reply(200, """{"ok":true,"removed":1}""") }
        assertEquals(true to null, delete("a/b c"))
        assertEquals(true to null, delete(null))
        val (one, all) = relay.requests
        assertEquals("DELETE", one.method)
        // The id is one path segment, so a slash in it cannot reach another route.
        assertEquals("/auth/memory/items/a%2Fb%20c", one.path)
        assertEquals("Bearer tok", one.headers["authorization"])
        assertEquals("DELETE", all.method)
        assertEquals("/auth/memory", all.path)
    }

    @Test
    fun `a refused delete says so`() {
        relay.reply = { LocalRelay.Reply(404, """{"ok":false,"error":"Not found"}""") }
        assertEquals(false to "Not found", delete("zzz"))
        relay.reply = { LocalRelay.Reply(500, "") }
        assertEquals(false to "Couldn't delete that. Try again.", delete("zzz"))
    }
}
