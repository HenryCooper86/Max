package io.github.henrycooper86.max.agent

import io.github.henrycooper86.max.crash.CrashPost
import io.github.henrycooper86.max.crash.CrashPostResult
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class CrashRelayClientTest {
    private val relay = LocalRelay()
    private val client = CrashRelayClient(debugBuild = false, deliver = { it() })

    @After fun stop() = relay.close()

    private fun post(endpoint: RelayEndpoint, kind: CrashPost, json: String): CrashPostResult {
        val done = CountDownLatch(1)
        var result: CrashPostResult? = null
        client.post(endpoint, allowSelfSignedTls = false, kind, json) { result = it; done.countDown() }
        assertTrue("no answer was delivered", done.await(5, TimeUnit.SECONDS))
        return result!!
    }

    @Test
    fun `an alert is a JSON POST on the relay origin with the socket's credential and its 200 is the ack`() {
        relay.reply = { LocalRelay.Reply(200, """{"type":"crash.ack","incidentId":"i1","status":"notified"}""") }
        val alert = """{"type":"crash.alert","incidentId":"i1","contactOptIn":false,"detectedAt":1}"""

        val result = post(relayEndpoint(relay.agentUrl + "?token=pasted", " secret "), CrashPost.ALERT, alert)

        assertEquals(CrashPostResult.Acked("i1", "notified", null), result)
        val request = relay.requests.single()
        assertEquals("POST", request.method)
        assertEquals("/crash/alert", request.path)
        assertEquals("Bearer secret", request.headers["authorization"])
        assertTrue(request.headers["content-type"]!!.startsWith("application/json"))
        assertEquals("the event exactly as the socket would carry it", alert, request.body)
    }

    @Test
    fun `a cancel goes to its own path and no credential sends no header`() {
        relay.reply = { LocalRelay.Reply(204, "") }

        val result = post(relayEndpoint(relay.agentUrl, ""), CrashPost.CANCEL, """{"type":"crash.cancel","incidentId":"i1"}""")

        assertEquals(CrashPostResult.Taken, result)
        assertEquals("/crash/cancel", relay.requests.single().path)
        assertNull(relay.requests.single().headers["authorization"])
    }

    @Test
    fun `a busy relay, a refusal and no relay at all are each told apart`() {
        relay.reply = { LocalRelay.Reply(503, "") }
        assertEquals(CrashPostResult.Retry, post(relayEndpoint(relay.agentUrl, "t"), CrashPost.ALERT, "{}"))
        relay.reply = { LocalRelay.Reply(401, "") }
        assertEquals(CrashPostResult.Unauthorized, post(relayEndpoint(relay.agentUrl, "t"), CrashPost.ALERT, "{}"))
        relay.reply = { LocalRelay.Reply(400, "") }
        assertEquals(CrashPostResult.Rejected, post(relayEndpoint(relay.agentUrl, "t"), CrashPost.ALERT, "{}"))

        val gone = LocalRelay().run { agentUrl.also { close() } }
        assertEquals(CrashPostResult.Retry, post(relayEndpoint(gone, "t"), CrashPost.ALERT, "{}"))
        assertEquals(CrashPostResult.Retry, post(relayEndpoint("not a relay", "t"), CrashPost.ALERT, "{}"))
    }
}
