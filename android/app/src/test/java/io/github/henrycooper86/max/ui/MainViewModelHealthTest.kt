package io.github.henrycooper86.max.ui

import io.github.henrycooper86.max.agent.FreshAgentSession
import android.app.Application
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.agent.AgentSession
import io.github.henrycooper86.max.agent.ComposerMode
import io.github.henrycooper86.max.agent.LocalRelay
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The relay's /health as the view model applies it, against loopback relays. Robolectric stands in
 * for Android; its main looper runs the view model's delays and the delivered answers when idled.
 */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class MainViewModelHealthTest {
    @get:Rule val freshSession = FreshAgentSession()

    private val current = LocalRelay()
    private val replaced = LocalRelay()

    @Before fun prepareDevice() = installAndroidKeyStoreStandIn()

    @After fun stopRelays() {
        current.close()
        replaced.close()
    }

    private fun await(what: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + 10_000_000_000L
        while (!condition() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
            Thread.sleep(10)
        }
        if (!condition()) throw AssertionError("timed out waiting for $what")
    }

    @Test
    fun `an answer from a relay address that has since been replaced is ignored`() {
        current.reply = { LocalRelay.Reply(200, """{"assistant":{"name":"Nova"}}""") }
        val released = CountDownLatch(1)
        val answered = CountDownLatch(1)
        replaced.reply = {
            released.await(10, TimeUnit.SECONDS)
            LocalRelay.Reply(200, """{"assistant":{"name":"Stale"}}""").also { answered.countDown() }
        }
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())

        // The answer for the current address is applied.
        model.updateRelayUrl(current.agentUrl)
        await("the current relay's name") { model.assistantName == "Nova" }

        // The rider moves to another address, whose answer is slow, then back again.
        model.updateRelayUrl(replaced.agentUrl)
        await("the request to the replaced relay") { replaced.requests.isNotEmpty() }
        model.updateRelayUrl(current.agentUrl)
        await("the second request to the current relay") { current.requests.size >= 2 }

        // The replaced relay answers only now, after the address changed back.
        released.countDown()
        assertEquals(true, answered.await(10, TimeUnit.SECONDS))
        repeat(20) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100)); Thread.sleep(10) }
        assertEquals("Nova", model.assistantName)
    }

    private val chatOn = LocalRelay.Reply(200, """{"textChat":true,"readAloud":true}""")
    private val chatOff = LocalRelay.Reply(200, """{"textChat":false,"readAloud":false}""")
    private val down = LocalRelay.Reply(503, "")

    private fun settle() = repeat(10) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(30) }

    /** Moves the main looper's clock on by [ms], then gives the loopback request time to be answered and delivered. */
    private fun pass(ms: Long) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))
        settle()
    }

    @Test
    fun `a failed fetch is retried and a later success turns chat on and stops the retries`() {
        current.reply = { down }
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.updateRelayUrl(current.agentUrl)
        pass(700)
        await("the first request") { current.requests.size >= 1 }
        settle()
        val first = current.requests.size
        assertEquals(false, model.textChatAvailable)
        assertEquals(ComposerMode.UNREACHABLE, model.composerMode(AgentSession.State(), crashActive = false))

        current.reply = { chatOn }
        pass(2_000)
        await("the retry") { model.textChatAvailable }
        assertEquals(true, model.readAloudAvailable)
        assertEquals(ComposerMode.TEXT_CHAT, model.composerMode(AgentSession.State(), crashActive = false))

        // Nothing more is asked once an answer has come.
        val after = current.requests.size
        assertEquals(true, after > first)
        pass(60_000)
        assertEquals(after, current.requests.size)
    }

    @Test
    fun `retries slow down and an explicit refresh starts the sequence again`() {
        current.reply = { down }
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.updateRelayUrl(current.agentUrl)
        pass(700)
        await("the first request") { current.requests.isNotEmpty() }
        settle()
        val n0 = current.requests.size
        pass(2_000); settle()
        val n1 = current.requests.size
        assertEquals(n0 + 1, n1)
        // The next wait is 5 s: 4 s later nothing new, 1 s more and there is.
        pass(4_000)
        assertEquals(n1, current.requests.size)
        pass(1_000)
        assertEquals(n1 + 1, current.requests.size)

        // An explicit refresh asks now and goes back to the 2 s wait.
        val n2 = current.requests.size
        model.refreshHealth()
        pass(0)
        await("the explicit request") { current.requests.size == n2 + 1 }
        settle()
        pass(2_000)
        assertEquals(n2 + 2, current.requests.size)
    }

    @Test
    fun `a failure for a replaced relay address is ignored`() {
        val released = CountDownLatch(1)
        replaced.reply = { released.await(10, TimeUnit.SECONDS); down }
        current.reply = { chatOn }
        val model = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        model.updateRelayUrl(replaced.agentUrl)
        pass(700)
        await("the request to the replaced relay") { replaced.requests.isNotEmpty() }
        model.updateRelayUrl(current.agentUrl)
        pass(700)
        await("chat on at the current relay") { model.textChatAvailable }

        released.countDown()
        pass(500)
        val asked = replaced.requests.size
        pass(60_000)
        assertEquals(true, model.textChatAvailable)
        assertEquals(asked, replaced.requests.size)
        assertEquals(ComposerMode.TEXT_CHAT, model.composerMode(AgentSession.State(), crashActive = false))
    }

    @Test
    fun `the remembered answer is applied at start-up for the same relay only`() {
        current.reply = { chatOn }
        val first = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        first.updateRelayUrl(current.agentUrl)
        await("chat on") { first.textChatAvailable }

        // The relay is now out of reach, but the earlier answer is what the next start shows.
        current.reply = { down }
        val second = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        assertEquals(true, second.textChatAvailable)
        assertEquals(true, second.readAloudAvailable)
        assertEquals(ComposerMode.TEXT_CHAT, second.composerMode(AgentSession.State(), crashActive = false))

        // Another address does not inherit it.
        second.updateRelayUrl(replaced.agentUrl)
        assertEquals(false, second.textChatAvailable)
        assertEquals(false, second.readAloudAvailable)
        second.updateRelayUrl(current.agentUrl)
        assertEquals(true, second.textChatAvailable)
    }

    @Test
    fun `a successful fetch that says no text chat overwrites what was remembered`() {
        current.reply = { chatOn }
        val first = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        first.updateRelayUrl(current.agentUrl)
        await("chat on") { first.textChatAvailable }

        current.reply = { chatOff }
        first.refreshHealth()
        await("chat off") { !first.textChatAvailable }
        assertEquals(false, first.readAloudAvailable)

        current.reply = { down }
        val second = MainViewModel(ApplicationProvider.getApplicationContext<Application>())
        assertEquals(false, second.textChatAvailable)
        assertEquals(false, second.readAloudAvailable)
    }
}
