package io.github.henrycooper86.max.ui

import android.content.ClipboardManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The copy button under a reply puts the whole reply on the clipboard, as plain text. */
@RunWith(AndroidJUnit4::class)
@Config(sdk = [35])
class ChatCopyTest {
    @Test fun `a reply is copied whole and as it is, in place of what was copied before`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val reply = "见 https://example.com/a，然后继续。\n\n1. First line\n2. Second line"
        copyChatText(context, "an earlier reply")
        copyChatText(context, reply)
        val clip = (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip!!
        assertEquals(1, clip.itemCount)
        assertEquals(reply, clip.getItemAt(0).text.toString())
    }
}
