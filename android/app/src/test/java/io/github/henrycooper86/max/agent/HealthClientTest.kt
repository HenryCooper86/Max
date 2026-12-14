package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.BuildConfig
import io.github.henrycooper86.max.ui.HealthInfo
import org.junit.Assume.assumeTrue
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class HealthClientTest {
    private val relay = LocalRelay()
    private val client = HealthClient(debugBuild = false, deliver = { it() })

    @After fun stop() = relay.close()

    /** Fetches /health and waits for the relay to answer; null means the callback stayed silent. */
    private fun fetch(): HealthInfo? {
        val answered = CountDownLatch(1)
        val requestsBefore = relay.requests.size
        val previous = relay.reply
        relay.reply = { request -> previous(request).also { answered.countDown() } }
        var info: HealthInfo? = null
        val delivered = CountDownLatch(1)
        client.fetch(relay.agentUrl, allowSelfSignedTls = false) { info = it; delivered.countDown() }
        assertTrue("relay never asked", answered.await(5, TimeUnit.SECONDS))
        delivered.await(500, TimeUnit.MILLISECONDS)
        assertEquals(requestsBefore + 1, relay.requests.size)
        return info
    }

    /** /health is public: any typed address is asked for it, so it never carries a credential. */
    @Test
    fun `health is a GET on the relay root with no credential`() {
        relay.reply = { LocalRelay.Reply(200, """{"assistant":{"name":"Nova"}}""") }

        val info = fetch()

        val request = relay.requests.single()
        assertEquals("GET", request.method)
        assertEquals("/health", request.path)
        assertNull(request.headers["authorization"])
        assertEquals("Nova", info!!.assistant!!.name)
    }

    @Test
    fun `failures stay silent so the bundled branding is kept`() {
        relay.reply = { LocalRelay.Reply(503, """{"assistant":{"name":"Nova"}}""") }
        assertNull(fetch())
        relay.reply = { LocalRelay.Reply(200, "not json", "text/plain") }
        assertNull(fetch())
    }

    @Test
    fun `an invalid relay address sends nothing`() {
        var called = false
        client.fetch("relay.example.com", allowSelfSignedTls = false) { called = true }
        Thread.sleep(100)
        assertFalse(called)
        assertTrue(relay.requests.isEmpty())
    }

    private fun fetchLogo(relayUrl: String = relay.agentUrl, path: String = "/brand/logo?v=1"): LogoAnswer? {
        val done = CountDownLatch(1)
        var answer: LogoAnswer? = null
        client.fetchLogo(relayUrl, allowSelfSignedTls = false, path = path) { answer = it; done.countDown() }
        assertTrue("no answer", done.await(5, TimeUnit.SECONDS))
        return answer
    }

    @Test
    fun `an svg logo is reported as unsupported without decoding or a credential`() {
        relay.reply = { LocalRelay.Reply(200, "<svg/>", "image/svg+xml") }
        assertEquals(LogoAnswer.None, fetchLogo(path = "/brand/logo.svg"))
        assertEquals("/brand/logo.svg", relay.requests.single().path)
        assertNull(relay.requests.single().headers["authorization"])
    }

    @Test
    fun `max's own svg is recognised, and only that one`() {
        val hummingbird = java.io.File("../../brand/hummingbird.svg").readText()
        relay.reply = { LocalRelay.Reply(200, hummingbird, "image/svg+xml") }
        assertEquals(LogoAnswer.Hummingbird, fetchLogo())
        relay.reply = { LocalRelay.Reply(200, hummingbird.replace("#1C7FD0", "#FF0000"), "image/svg+xml") }
        assertEquals(LogoAnswer.None, fetchLogo())
    }

    /** Only "there is no logo" is remembered; a failure on the way is asked again on the next refresh. */
    @Test
    fun `a missing logo is final and a failed request is tried again`() {
        // What the relay sends when it has no logo.
        relay.reply = { LocalRelay.Reply(404, """{"ok":false}""") }
        assertEquals(LogoAnswer.None, fetchLogo())
        relay.reply = { LocalRelay.Reply(503, "") }
        assertEquals(LogoAnswer.Retry, fetchLogo())
        relay.reply = { LocalRelay.Reply(401, "") }
        assertEquals(LogoAnswer.Retry, fetchLogo())
        val gone = LocalRelay().also { it.close() }
        assertEquals("no connection", LogoAnswer.Retry, fetchLogo(relayUrl = gone.agentUrl))
    }

    @Test
    fun `the status and type alone settle every answer but an image to read`() {
        assertEquals(LogoAnswer.None, logoAnswerFor(404, "application/json"))
        assertNull(logoAnswerFor(200, "image/svg+xml"))
        assertEquals(LogoAnswer.None, logoAnswerFor(200, "text/html"))
        assertEquals(LogoAnswer.Retry, logoAnswerFor(500, "image/png"))
        assertEquals(LogoAnswer.Retry, logoAnswerFor(429, null))
        assertNull(logoAnswerFor(200, "image/png; charset=binary"))
    }

    @Test
    fun `a release client ignores the development trust preference`() {
        val client = HealthClient(debugBuild = false, deliver = { it() })
        val original = client.clientFor(false)
        assertSame(original, client.clientFor(true))
        original.assertRejectsUninstalledRelay()
    }

    @Test
    fun `switching the debug trust preference replaces the cached client`() {
        assumeTrue(BuildConfig.DEBUG)
        val client = HealthClient(debugBuild = true, deliver = { it() })
        val original = client.clientFor(false)
        val configured = client.clientFor(true)
        assertNotSame(original, configured)
        assertSame(configured, client.clientFor(true))
        assertNotSame(configured, client.clientFor(false))
        configured.assertRejectsUninstalledRelay()
    }
}
