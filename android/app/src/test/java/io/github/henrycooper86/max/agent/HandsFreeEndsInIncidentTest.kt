package io.github.henrycooper86.max.agent

import android.Manifest
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Looper
import android.os.SystemClock
import android.provider.ContactsContract
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.AppLanguageReset
import io.github.henrycooper86.max.actions.DeviceActivityHost
import io.github.henrycooper86.max.crash.CrashSample
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Hands-free ending during an incident answers a command it cuts short, once, as cancelled. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class HandsFreeEndsInIncidentTest {
    @get:Rule val language = AppLanguageReset()

    /** The phone's contacts, answering only once the test lets them. */
    class SlowContacts : ContentProvider() {
        override fun onCreate() = true
        override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, sort: String?): Cursor {
            asked.countDown()
            release.await(10, TimeUnit.SECONDS)
            return MatrixCursor(arrayOf(ContactsContract.CommonDataKinds.Phone.NUMBER, ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME))
                .apply { addRow(arrayOf("13800000000", "妈妈")) }
        }
        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
        companion object { val asked = CountDownLatch(1); val release = CountDownLatch(1) }
    }

    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val relay = MemoryRelay()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var session: AgentSession
    private val looper get() = shadowOf(Looper.getMainLooper())

    @Before fun start() {
        installAndroidKeyStoreStandIn()
        shadowOf(app).grantPermissions(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.RECORD_AUDIO, Manifest.permission.READ_CONTACTS)
        app.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear().commit()
        Robolectric.buildContentProvider(SlowContacts::class.java).create(ContactsContract.AUTHORITY)
        session = AgentSession(app, scope, navDispatcher = Dispatchers.Main)
        session.socketFactoryForTest = relay
        session.crashPostForTest = { _, _, _, _ -> }
        session.crashLocateForTest = { 31.2 to 121.4 }
        session.deviceActions.host = object : DeviceActivityHost {
            override suspend fun requestPermission(permission: String) = true
            override fun launch(intent: Intent) = true
        }
        session.start("ws://relay.test/agent", allowSelfSignedTls = false)
        val until = System.nanoTime() + 5_000_000_000L
        while (relay.sessionStarts().isEmpty() && System.nanoTime() < until) { looper.idle(); Thread.sleep(1) }
        relay.current!!.sendText(LoopbackRelay.sessionStarted()); looper.idle()
        assertEquals(ConnectionState.READY, session.state.value.connection)
    }

    @After fun end() {
        SlowContacts.release.countDown()
        session.deviceActions.host = null
        session.shutDownForTest(); looper.idle(); scope.cancel(); looper.idle()
    }

    @Test fun `a call still looking up its contact when hands-free ends is answered cancelled, once`() {
        val t = SystemClock.elapsedRealtimeNanos() / 1e9 - .6
        for ((at, speed) in listOf(0.0 to 25.0, .03 to 25.0, .6 to 0.0)) session.crash.controller.sample(CrashSample(t + at, 5.0, 0.0, speed))
        looper.idle()
        relay.current!!.send(JSONObject().put("type", "device.command").put("commandId", "c1").put("action", "call.dial")
            .put("args", JSONObject().put("name", "妈妈")))
        looper.idle()
        assertTrue("looking up the contact", SlowContacts.asked.await(5, TimeUnit.SECONDS))
        session.stop(); looper.idle()
        SlowContacts.release.countDown()
        val until = System.nanoTime() + 2_000_000_000L
        while (System.nanoTime() < until) { looper.idle(); Thread.sleep(5) }
        val answers = relay.deviceResults().filter { it.getString("commandId") == "c1" }
        assertEquals("answered once: $answers", 1, answers.size)
        assertEquals("failed", answers.single().getString("status"))
        assertEquals("action.cancelled", answers.single().getString("reason"))
        session.crash.controller.cancel(); looper.idle()
    }
}
