package io.github.henrycooper86.max.ui

import io.github.henrycooper86.max.agent.FreshAgentSession
import android.app.Application
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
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
}
