package io.github.henrycooper86.max.ui

import android.content.Context
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.henrycooper86.max.MainActivity
import io.github.henrycooper86.max.agent.FreshAgentSession
import io.github.henrycooper86.max.crash.OwedCancel
import io.github.henrycooper86.max.crash.writeOwedCancels
import io.github.henrycooper86.max.installAndroidKeyStoreStandIn
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration

/** The main screen's "may not know" notice goes only by its own labelled button; its text does nothing when tapped. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class CrashCancelNoticeTest {
    @get:Rule val freshSession = FreshAgentSession()

    @Before fun prepare() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        Settings.Global.putFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
        installAndroidKeyStoreStandIn()
        // A cancel owed when the app last went away: the next launch shows the notice.
        val now = System.currentTimeMillis()
        context.getSharedPreferences("max_crash", Context.MODE_PRIVATE).edit().clear()
            .putString("owedCancels", writeOwedCancels(listOf(OwedCancel("i1", "wss://a.example/agent", now - 1_000_000, now - 900_000)))).commit()
    }

    private fun idle() = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(500))

    private fun composeRoot(view: View): ViewRootForTest? {
        if (view is ViewRootForTest) return view
        if (view is ViewGroup) for (i in 0 until view.childCount) composeRoot(view.getChildAt(i))?.let { return it }
        return null
    }

    private fun nodes(root: ViewRootForTest): List<SemanticsNode> {
        val all = mutableListOf<SemanticsNode>()
        fun walk(n: SemanticsNode) { all += n; n.children.forEach(::walk) }
        walk(root.semanticsOwner.unmergedRootSemanticsNode)
        return all
    }

    private fun SemanticsNode.texts() = config.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }

    @Test
    fun `the notice is put away by its labelled button, not by a tap on its text`() {
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            idle()
            scenario.onActivity { activity ->
                val model = ViewModelProvider(activity)[MainViewModel::class.java]
                assertEquals(tr(Str.CRASH_CANCEL_UNCONFIRMED), model.crash.ui.value.notice)
                val root = composeRoot(activity.window.decorView)!!
                val all = nodes(root)
                val text = all.single { tr(Str.CRASH_CANCEL_UNCONFIRMED) in it.texts() }
                assertNull("the text does nothing when tapped", text.config.getOrNull(SemanticsActions.OnClick))
                val button = all.filter { it.config.getOrNull(SemanticsActions.OnClick) != null }
                    .single { candidate -> nodes(root).any { it.id != candidate.id && tr(Str.CRASH_NOTICE_DISMISS) in it.texts() &&
                        generateSequence(it.parent) { p -> p.parent }.any { p -> p.id == candidate.id } } }
                assertEquals("read out as a button", Role.Button, button.config.getOrNull(SemanticsProperties.Role))
                assertNotNull(button.config.getOrNull(SemanticsActions.OnClick)?.action)
                button.config[SemanticsActions.OnClick].action!!.invoke()
            }
            idle()
            scenario.onActivity { activity ->
                assertNull("put away", ViewModelProvider(activity)[MainViewModel::class.java].crash.ui.value.notice)
            }
        }
    }
}
