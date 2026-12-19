package io.github.henrycooper86.max.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Cameraswitch
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material.icons.filled.VideocamOff
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.painterResource
import io.github.henrycooper86.max.R
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLocale
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import io.github.henrycooper86.max.agent.ComposerMode
import io.github.henrycooper86.max.agent.ImageRefusal
import io.github.henrycooper86.max.agent.MAX_TEXT_INPUT_CHARS
import io.github.henrycooper86.max.agent.Speaker
import io.github.henrycooper86.max.agent.TURN_FLAG_REASONS
import io.github.henrycooper86.max.agent.TextChatSession
import io.github.henrycooper86.max.agent.TranscriptItem
import io.github.henrycooper86.max.ui.theme.Visor
import io.github.henrycooper86.max.ui.theme.VisorShapes
import io.github.henrycooper86.max.ui.theme.VisorSpace
import io.github.henrycooper86.max.ui.theme.VisorType
import androidx.compose.ui.unit.Dp
import java.text.SimpleDateFormat
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.launch

/** The camera controls for a session that takes live video; null when it does not. */
internal class VideoControls(
    val active: Boolean,
    val canStart: Boolean,
    val front: Boolean,
    val preview: Bitmap?,
    val note: Str?,
    val onStart: () -> Unit,
    val onDenied: () -> Unit,
    val onStop: () -> Unit,
    val onSwitch: () -> Unit
)

/** What the Chat card needs of the model, so the card itself stays a function of plain values. */
internal class ChatActions(
    val onSend: (String) -> Boolean,
    val onRetry: (Long) -> Unit,
    val onRetryUnanswered: () -> Unit,
    val onSpeak: (TranscriptItem) -> Unit,
    val onClear: () -> Unit,
    val onFlag: (TranscriptItem, String) -> Unit,
    val onPicture: (Uri, String, (ImageRefusal?) -> Unit) -> Unit,
    /** Stops the answer under way; offered only while [TextChatSession.State.canStop]. */
    val onStop: () -> Unit = {}
)

/** One line of the chat list: a turn of the log, a message not yet echoed, or something the chat itself says. */
private sealed interface ChatRow {
    val key: String
    data class Turn(val item: TranscriptItem) : ChatRow { override val key get() = "t${item.id}" }
    data class Pending(val message: TextChatSession.Outgoing) : ChatRow { override val key get() = "o${message.id}" }
    /** [before] is the key of the row it stands over: a history whose clock went back can name one day twice. */
    data class Day(val separator: DaySeparator, val before: String) : ChatRow { override val key get() = "d$before" }
    data object Unanswered : ChatRow { override val key get() = "unanswered" }
    data object Typing : ChatRow { override val key get() = "typing" }
    data object Notice : ChatRow { override val key get() = "notice" }
    data object ReadNote : ChatRow { override val key get() = "readnote" }
}

/**
 * The Chat card: the conversation log (voice turns and typed turns together), then the composer. The composer is
 * always there; [composer] says whether it can be used and, if not, why.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ChatCard(
    items: List<TranscriptItem>,
    assistantName: String,
    composer: ComposerMode,
    chat: TextChatSession.State,
    handsFree: Boolean,
    speaking: Int?,
    /** The reply whose audio is being fetched, the reply is not yet playing. */
    loading: Int? = null,
    /** Whether the relay reads replies aloud in Max's voice; without it there is no speaker button. */
    readAloud: Boolean = false,
    /** Why a read-aloud did not happen, said in the list for a few seconds. */
    readNote: Str? = null,
    canFlag: (TranscriptItem) -> Boolean,
    actions: ChatActions,
    /** What is typed and not yet sent; kept by the caller so it outlives the card. */
    draft: String = "",
    onDraftChange: (String) -> Unit = {},
    /** Whether the assistant's device is the motorcycle helmet: it decides the suggestions. */
    helmet: Boolean = false,
    pictures: Boolean = false,
    video: VideoControls? = null
) {
    val c = Visor.colors
    val listState = rememberLazyListState()
    val locale = LocalLocale.current.platformLocale
    val timeFormat = remember(locale) { SimpleDateFormat("HH:mm", locale) }
    var confirmClear by remember { mutableStateOf(false) }

    val now = System.currentTimeMillis()
    val dated: List<Pair<ChatRow, Long>> =
        items.map { ChatRow.Turn(it) to it.at } + chat.outgoing.map { ChatRow.Pending(it) to now }
    val separators = daySeparators(dated.map { it.second }, now, ZoneId.systemDefault())
    val rows = buildList {
        dated.forEachIndexed { i, (row, _) ->
            separators[i]?.let { add(ChatRow.Day(it, row.key)) }
            add(row)
        }
        if (chat.unanswered != null && !handsFree) add(ChatRow.Unanswered)
        if (chat.waiting) add(ChatRow.Typing)
        if (chat.notice != null) add(ChatRow.Notice)
        if (readNote != null) add(ChatRow.ReadNote)
    }

    // The list follows the newest message, unless the reader has scrolled up to read earlier ones: only the
    // reader's own drag unpins it, and reaching the end pins it again.
    var pinned by remember { mutableStateOf(true) }
    LaunchedEffect(listState) {
        androidx.compose.runtime.snapshotFlow { listState.isScrollInProgress to !listState.canScrollForward }
            .collect { (scrolling, atEnd) -> if (scrolling || atEnd) pinned = atEnd }
    }
    val newest = (rows.lastOrNull() as? ChatRow.Turn)?.item?.text
    LaunchedEffect(rows.size, newest, chat.outgoing.map { it.delivery }) {
        if (pinned && rows.isNotEmpty()) listState.scrollToItem(rows.lastIndex)
    }
    val scope = rememberCoroutineScope()
    val canJump by remember { derivedStateOf { listState.canScrollForward } }
    val listHeight = chatListHeight()

    VisorCard {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                tr(Str.PILL_CAPTIONS), color = c.text, style = VisorType.title,
                modifier = Modifier.weight(1f).semantics { heading() }
            )
            if (items.isNotEmpty()) {
                Text(
                    tr(Str.CHAT_CLEAR), color = c.textSecondary, style = VisorType.bodySmall,
                    modifier = Modifier
                        .minimumInteractiveComponentSize()
                        .clip(VisorShapes.pill)
                        .clickable(role = Role.Button) { confirmClear = true }
                        .padding(horizontal = VisorSpace.x2)
                )
            }
        }
        Box(Modifier.fillMaxWidth().height(listHeight)) {
            if (rows.isEmpty()) {
                // Said and offered in the same space the list will fill, so the card does not change height.
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(VisorSpace.x2),
                    modifier = Modifier.align(Alignment.Center).fillMaxWidth().verticalScroll(rememberScrollState())
                ) {
                    Text(
                        text = tr(Str.CAPTIONS_EMPTY),
                        color = c.textTertiary,
                        style = VisorType.bodySmall,
                        textAlign = TextAlign.Center
                    )
                    if (composer.enabled) {
                        val suggestions = if (helmet) {
                            listOf(Str.CHAT_SUGGEST_CAN_DO, Str.CHAT_SUGGEST_WEATHER, Str.CHAT_SUGGEST_RIDE_TIPS)
                        } else {
                            listOf(Str.CHAT_SUGGEST_CAN_DO, Str.CHAT_SUGGEST_ABOUT_YOU)
                        }
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(VisorSpace.x2, Alignment.CenterHorizontally),
                            verticalArrangement = Arrangement.spacedBy(VisorSpace.x2),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            suggestions.forEach { suggestion ->
                                val text = tr(suggestion)
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier
                                        .heightIn(min = 48.dp)
                                        .clip(VisorShapes.pill)
                                        .border(Visor.metrics.lineWidth, c.lineStrong, VisorShapes.pill)
                                        .clickable(role = Role.Button) { actions.onSend(text) }
                                        .padding(horizontal = VisorSpace.x4)
                                ) {
                                    Text(text, color = c.text, style = VisorType.bodySmall, textAlign = TextAlign.Center)
                                }
                            }
                        }
                    }
                }
            } else {
                LazyColumn(
                    state = listState,
                    verticalArrangement = Arrangement.spacedBy(VisorSpace.x3),
                    modifier = Modifier.fillMaxSize()
                ) {
                    items(rows, key = { it.key }) { row ->
                        when (row) {
                            is ChatRow.Turn -> ChatBubble(
                                item = row.item,
                                assistantName = assistantName,
                                time = timeFormat.format(Date(row.item.at)),
                                flaggable = canFlag(row.item),
                                onFlag = { reason -> actions.onFlag(row.item, reason) },
                                speakable = readAloud && !handsFree,
                                speaking = speaking == row.item.id,
                                loading = loading == row.item.id,
                                onSpeak = { actions.onSpeak(row.item) }
                            )
                            is ChatRow.Pending -> PendingBubble(row.message, actions.onRetry)
                            is ChatRow.Day -> Text(
                                dayLabel(row.separator),
                                color = c.textTertiary, style = VisorType.caption, textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth()
                            )
                            ChatRow.Unanswered -> StatusLine(
                                tr(Str.CHAT_UNANSWERED, "name" to assistantName), c.danger, onClick = actions.onRetryUnanswered
                            )
                            ChatRow.Typing -> TypingBubble(assistantName)
                            ChatRow.Notice -> StatusLine(relocalize(chat.notice.orEmpty()), c.danger, live = true)
                            ChatRow.ReadNote -> StatusLine(readNote?.let { tr(it, "name" to assistantName) }.orEmpty(), c.textSecondary, live = true)
                        }
                    }
                }
                // The reader has scrolled up: one tap goes back to the newest message and follows it again.
                if (!pinned && canJump) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .minimumInteractiveComponentSize()
                            .clip(CircleShape)
                            .clickable(role = Role.Button) {
                                scope.launch {
                                    listState.animateScrollToItem(rows.lastIndex)
                                    pinned = true
                                }
                            }
                    ) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .background(c.surface3)
                                .border(Visor.metrics.lineWidth, c.line, CircleShape)
                        ) {
                            Icon(
                                Icons.Filled.KeyboardArrowDown,
                                contentDescription = tr(Str.CHAT_JUMP_LATEST),
                                tint = c.text
                            )
                        }
                    }
                }
            }
        }
        ChatComposer(
            composer, draft, onDraftChange, actions.onSend, pictures && composer == ComposerMode.VOICE_TYPED, actions.onPicture, video,
            canStop = chat.canStop && composer == ComposerMode.TEXT_CHAT, onStop = actions.onStop
        )
    }

    if (confirmClear) {
        VisorAlertDialog(
            onDismissRequest = { confirmClear = false },
            title = tr(Str.CHAT_CLEAR_TITLE),
            text = { Text(tr(Str.CHAT_CLEAR_BODY), color = c.textSecondary, style = VisorType.body) },
            confirmButton = {
                VisorButton(tr(Str.CHAT_CLEAR_CONFIRM), onClick = { confirmClear = false; actions.onClear() }, style = VisorButtonStyle.DANGER)
            },
            dismissButton = { VisorButton(tr(Str.CANCEL), onClick = { confirmClear = false }, style = VisorButtonStyle.GHOST) }
        )
    }
}

/**
 * The height of the list area, empty or filled, from the window: a fraction of its height between a floor and a
 * ceiling, less in landscape where the card shares the screen with little else. The card sits in a scrolling
 * column, so it cannot take what is left.
 */
@Composable
private fun chatListHeight(): Dp {
    val configuration = LocalConfiguration.current
    val height = configuration.screenHeightDp.toFloat()
    val landscape = configuration.screenWidthDp > configuration.screenHeightDp
    return if (landscape) (height * 0.4f).coerceIn(140f, 300f).dp else (height * 0.36f).coerceIn(220f, 400f).dp
}

/** How long the copy button shows that it has copied. */
private const val COPIED_SHOWN_MS = 1600L

/** Puts [text] on the clipboard as plain text. */
internal fun copyChatText(context: Context, text: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("Max", text))
}

/** Copies a reply, and shows for a moment that it has. */
@Composable
private fun CopyButton(text: String) {
    val c = Visor.colors
    val context = LocalContext.current
    // Counted, so a second tap while the tick shows starts its time again.
    var copies by remember { mutableStateOf(0) }
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copies) {
        if (copies == 0) return@LaunchedEffect
        copied = true
        kotlinx.coroutines.delay(COPIED_SHOWN_MS)
        copied = false
    }
    IconButton(onClick = { copyChatText(context, text); copies += 1 }) {
        Icon(
            if (copied) Icons.Filled.Check else Icons.Filled.ContentCopy,
            contentDescription = tr(if (copied) Str.CHAT_COPIED else Str.CHAT_COPY),
            tint = if (copied) c.accent else c.textSecondary,
            modifier = Modifier.size(20.dp)
        )
    }
}

/** The text of a day separator: Today, Yesterday, or the date in the app's language. */
@Composable
private fun dayLabel(separator: DaySeparator): String {
    val zh = Localization.language == AppLanguage.ZH
    return when (separator.kind) {
        DayKind.TODAY -> tr(Str.CHAT_DAY_TODAY)
        DayKind.YESTERDAY -> tr(Str.CHAT_DAY_YESTERDAY)
        DayKind.THIS_YEAR -> separator.date.format(
            if (zh) DateTimeFormatter.ofPattern("M月d日", Locale.CHINESE) else DateTimeFormatter.ofPattern("MMM d", Locale.ENGLISH)
        )
        DayKind.OTHER_YEAR -> separator.date.format(
            if (zh) DateTimeFormatter.ofPattern("yyyy年M月d日", Locale.CHINESE) else DateTimeFormatter.ofPattern("MMM d, yyyy", Locale.ENGLISH)
        )
    }
}

/** The composer: multi-line, growing to about five lines, 2000 characters. Typed turns for voice or text chat. */
@Composable
private fun ChatComposer(
    mode: ComposerMode,
    draft: String,
    onDraftChange: (String) -> Unit,
    onSend: (String) -> Boolean,
    pictures: Boolean,
    onPicture: (Uri, String, (ImageRefusal?) -> Unit) -> Unit,
    video: VideoControls?,
    /** The answer under way can be stopped: Stop stands in place of Send. */
    canStop: Boolean = false,
    onStop: () -> Unit = {}
) {
    val c = Visor.colors
    val context = LocalContext.current
    // The camera permission is asked when the video is first turned on; a refusal is a note, not an error.
    val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) video?.onStart?.invoke() else video?.onDenied?.invoke()
    }
    // The draft lives with the caller; the picture's answer, which can come after a recomposition, reads the newest.
    val currentDraft by rememberUpdatedState(draft)
    val ready = mode.enabled
    val canSend = ready && draft.isNotBlank()
    val send = { if (canSend && onSend(draft)) onDraftChange("") }
    // What became of the last picture, said under the field until the next one. Not kept when the screen is
    // made again (a new language, a new font size): a picture on its way then could not take "Sending…" away.
    var pictureNote by remember { mutableStateOf<Str?>(null) }
    var sendingPicture by remember { mutableStateOf(false) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) {
            sendingPicture = true
            pictureNote = Str.PICTURE_SENDING
            // What is typed goes with the picture, as one turn. It leaves the field now, so that it cannot be
            // sent a second time, and comes back if the picture does not go.
            val words = draft
            onDraftChange("")
            onPicture(uri, words) { refusal ->
                sendingPicture = false
                if (refusal != null && words.isNotBlank()) {
                    onDraftChange((if (currentDraft.isBlank()) words else "$words $currentDraft").take(MAX_TEXT_INPUT_CHARS))
                }
                pictureNote = when (refusal) {
                    // With words the assistant answers at once: nothing more to say here.
                    null -> if (words.isBlank()) Str.PICTURE_SENT else null
                    ImageRefusal.NOT_READY -> Str.PICTURE_NOT_READY
                    ImageRefusal.TOO_FAST -> Str.PICTURE_TOO_FAST
                    ImageRefusal.TOO_MANY -> Str.PICTURE_TOO_MANY
                    ImageRefusal.TOO_LARGE -> Str.PICTURE_UNREADABLE
                }
            }
        }
    }
    val hint = when (mode) {
        ComposerMode.TEXT_CHAT, ComposerMode.VOICE_TYPED -> tr(Str.TYPE_HINT)
        ComposerMode.END_HANDS_FREE -> tr(Str.CHAT_END_HF_TO_TYPE)
        ComposerMode.NO_TEXT_CHAT -> tr(Str.CHAT_NO_TEXT_CHAT)
        ComposerMode.UNREACHABLE -> tr(Str.CHAT_UNREACHABLE)
        ComposerMode.STOP_TO_TYPE -> tr(Str.TYPE_STOP_FIRST)
        ComposerMode.CRASH_LOCKED -> tr(Str.CHAT_CRASH_LOCKED)
    }
    Column(modifier = Modifier.fillMaxWidth()) {
        Row(
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(VisorSpace.x1),
            modifier = Modifier.fillMaxWidth().padding(top = VisorSpace.x3)
        ) {
            VisorTextField(
                value = draft,
                onValueChange = { onDraftChange(it.take(MAX_TEXT_INPUT_CHARS)) },
                label = hint,
                enabled = ready,
                maxLines = 5,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Default),
                modifier = Modifier.weight(1f)
            )
            if (pictures) {
                IconButton(
                    onClick = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    enabled = ready && !sendingPicture
                ) {
                    Icon(
                        Icons.Filled.Image,
                        contentDescription = tr(Str.PICTURE_SHOW),
                        tint = if (ready && !sendingPicture) c.textSecondary else c.textTertiary
                    )
                }
            }
            if (video != null && mode == ComposerMode.VOICE_TYPED) {
                // Like the field and the picture button, it is not turned on while the bike moves; off always works.
                val usable = video.active || (video.canStart && ready)
                IconButton(
                    onClick = {
                        when {
                            video.active -> video.onStop()
                            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED ->
                                video.onStart()
                            else -> cameraPermission.launch(Manifest.permission.CAMERA)
                        }
                    },
                    enabled = usable
                ) {
                    Icon(
                        if (video.active) Icons.Filled.Videocam else Icons.Filled.VideocamOff,
                        contentDescription = tr(if (video.active) Str.VIDEO_STOP else Str.VIDEO_START),
                        tint = if (video.active) c.accent else if (usable) c.textSecondary else c.textTertiary
                    )
                }
            }
            if (canStop) {
                // While the answer comes, Stop stands where Send was; the field stays usable for the next message.
                IconButton(onClick = onStop, modifier = Modifier.padding(bottom = 4.dp)) {
                    Icon(Icons.Filled.Stop, contentDescription = tr(Str.CHAT_STOP_ANSWER), tint = c.textSecondary, modifier = Modifier.size(28.dp))
                }
            } else {
                IconButton(onClick = send, enabled = canSend, modifier = Modifier.padding(bottom = 4.dp)) {
                    // Max's hummingbird, the mark in the top bar, is the send button; dimmed when there is nothing to send.
                    androidx.compose.foundation.Image(
                        painterResource(R.drawable.ic_hummingbird),
                        contentDescription = tr(Str.TYPE_SEND),
                        modifier = Modifier.size(28.dp).alpha(if (canSend) 1f else 0.35f)
                    )
                }
            }
        }
        // Near the limit the count is shown: the field cuts what is over it without a word.
        if (draft.length >= MAX_TEXT_INPUT_CHARS * 9 / 10) {
            Text(
                "${draft.length} / $MAX_TEXT_INPUT_CHARS",
                color = c.textSecondary, style = VisorType.caption, textAlign = TextAlign.End,
                modifier = Modifier.fillMaxWidth().padding(top = VisorSpace.x1)
            )
        }
        if (video != null && mode == ComposerMode.VOICE_TYPED) {
            if (video.active) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(VisorSpace.x2),
                    modifier = Modifier.padding(top = VisorSpace.x1).semantics { liveRegion = LiveRegionMode.Polite }
                ) {
                    val preview = video.preview
                    Box(
                        modifier = Modifier.size(width = 96.dp, height = 72.dp).clip(RoundedCornerShape(8.dp)).background(c.surface2),
                        contentAlignment = Alignment.Center
                    ) {
                        if (preview != null) Image(
                            bitmap = preview.asImageBitmap(),
                            contentDescription = tr(Str.LIVE_VIDEO_SEEN),
                            contentScale = ContentScale.Crop,
                            // The front camera shows as a mirror does; what is sent is not turned.
                            modifier = Modifier.fillMaxSize().graphicsLayer { scaleX = if (video.front) -1f else 1f }
                        )
                    }
                    IconButton(onClick = video.onSwitch) {
                        Icon(Icons.Filled.Cameraswitch, contentDescription = tr(Str.VIDEO_SWITCH), tint = c.textSecondary)
                    }
                    Text(tr(Str.VIDEO_ON), color = c.textSecondary, style = VisorType.caption, modifier = Modifier.weight(1f))
                }
            } else video.note?.let { note ->
                Text(
                    tr(note),
                    color = c.textSecondary,
                    style = VisorType.caption,
                    modifier = Modifier.padding(top = VisorSpace.x1).semantics { liveRegion = LiveRegionMode.Polite }
                )
            }
        }
        pictureNote?.let { note ->
            Text(
                tr(note),
                color = c.textSecondary,
                style = VisorType.caption,
                modifier = Modifier.padding(top = VisorSpace.x1).semantics { liveRegion = LiveRegionMode.Polite }
            )
        }
    }
}

/** A line the chat says about itself (a relay error, a turn to ask again); tappable when it offers a retry. */
@Composable
private fun StatusLine(text: String, color: androidx.compose.ui.graphics.Color, live: Boolean = false, onClick: (() -> Unit)? = null) {
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Text(
            text, color = color, style = VisorType.caption, textAlign = TextAlign.Center,
            modifier = Modifier
                .then(if (onClick != null) Modifier.minimumInteractiveComponentSize().clip(VisorShapes.pill).clickable(role = Role.Button, onClick = onClick) else Modifier)
                .then(if (live) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier)
                .padding(horizontal = VisorSpace.x2)
        )
    }
}

/** A message the relay has not echoed yet: shown at once as the rider's, with whether it is on its way or must be tried again. */
@Composable
private fun PendingBubble(message: TextChatSession.Outgoing, onRetry: (Long) -> Unit) {
    val c = Visor.colors
    val failed = message.delivery == TextChatSession.Delivery.FAILED
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Box(
            modifier = Modifier
                .padding(start = 40.dp)
                .clip(VisorShapes.card)
                .background(c.userSoft)
                .alpha(if (failed) 1f else 0.6f)
                .padding(horizontal = VisorSpace.x3, vertical = VisorSpace.x2)
        ) {
            Text(message.text, color = c.text, style = VisorType.body)
        }
        if (failed) {
            val line = tr(if (message.reason == TextChatSession.FailureReason.SIGN_IN) Str.CHAT_NOT_SENT_SIGN_IN else Str.CHAT_NOT_SENT)
            Text(
                line, color = c.danger, style = VisorType.caption.copy(fontWeight = FontWeight.SemiBold),
                modifier = Modifier
                    .minimumInteractiveComponentSize()
                    .clip(VisorShapes.pill)
                    .clickable(role = Role.Button) { onRetry(message.id) }
                    .padding(horizontal = VisorSpace.x2)
            )
        } else {
            Text(
                tr(Str.CHAT_SENDING), color = c.textTertiary, style = VisorType.caption,
                modifier = Modifier.padding(top = VisorSpace.x1)
            )
        }
    }
}

/** The assistant's typing indicator: three pulsing dots in an assistant bubble. Read out as "{name} is thinking…". */
@Composable
private fun TypingBubble(assistantName: String) {
    val c = Visor.colors
    val description = tr(Str.TURN_THINKING, "name" to assistantName)
    val transition = rememberInfiniteTransition(label = "typing")
    Box(
        modifier = Modifier
            .clip(VisorShapes.card)
            .background(c.surface2)
            .padding(horizontal = VisorSpace.x3, vertical = VisorSpace.x3)
            .semantics(mergeDescendants = true) { contentDescription = description; liveRegion = LiveRegionMode.Polite }
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.clearAndSetSemantics { }) {
            repeat(3) { index ->
                val alpha by transition.animateFloat(
                    initialValue = 0.25f, targetValue = 0.25f, label = "dot$index",
                    animationSpec = infiniteRepeatable(
                        keyframes {
                            durationMillis = 1200
                            0.25f at index * 160
                            1f at index * 160 + 280
                            0.25f at index * 160 + 560
                        },
                        RepeatMode.Restart
                    )
                )
                Box(Modifier.size(7.dp).alpha(alpha).clip(CircleShape).background(c.textSecondary))
            }
        }
    }
}

/** The message with its bare http(s) links tappable. Replies are plain text: nothing else is interpreted. */
@Composable
private fun linkedText(text: String): AnnotatedString {
    val c = Visor.colors
    val links = chatLinks(text)
    if (links.isEmpty()) return AnnotatedString(text)
    val style = TextLinkStyles(SpanStyle(color = c.accent, textDecoration = TextDecoration.Underline))
    return buildAnnotatedString {
        var at = 0
        for (link in links) {
            append(text.substring(at, link.range.first))
            withLink(LinkAnnotation.Url(link.url, style)) { append(link.url) }
            at = link.range.last + 1
        }
        append(text.substring(at))
    }
}

@Composable
private fun ChatBubble(
    item: TranscriptItem,
    assistantName: String,
    time: String,
    flaggable: Boolean = false,
    onFlag: (String) -> Unit = {},
    speakable: Boolean = false,
    speaking: Boolean = false,
    loading: Boolean = false,
    onSpeak: () -> Unit = {}
) {
    val c = Visor.colors
    val isUser = item.speaker == Speaker.RIDER
    val speakerColor = if (isUser) c.user else c.textSecondary
    val canSpeak = speakable && !isUser && item.final
    // A whole reply is copied with one tap, as on the web; a part of one by selecting it in the bubble.
    val canCopy = !isUser && item.final

    Box(
        modifier = Modifier.fillMaxWidth(),
        contentAlignment = if (isUser) Alignment.CenterEnd else Alignment.CenterStart
    ) {
        Column(
            horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
            modifier = Modifier.padding(start = if (isUser) 40.dp else 0.dp, end = if (isUser) 0.dp else 40.dp)
        ) {
            Box(
                modifier = Modifier
                    .clip(VisorShapes.card)
                    .background(if (isUser) c.userSoft else c.surface2)
                    .padding(horizontal = VisorSpace.x3, vertical = VisorSpace.x2)
            ) {
                // Selectable, so a reply can be copied.
                SelectionContainer { Text(linkedText(item.text), color = c.text, style = VisorType.body) }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(VisorSpace.x2),
                modifier = Modifier.padding(top = VisorSpace.x1)
            ) {
                Text(
                    text = if (isUser) tr(Str.SPEAKER_YOU) else assistantName,
                    color = speakerColor,
                    style = VisorType.caption.copy(fontWeight = FontWeight.SemiBold)
                )
                Text(time, color = c.textTertiary, style = VisorType.monoCaption)
                if (!item.final) Text("…", color = c.textTertiary, style = VisorType.caption)
                if (canSpeak) {
                    // On request only, in Max's own voice from the relay; tapping again, while it loads or plays, ends it.
                    IconButton(onClick = onSpeak) {
                        if (loading) {
                            androidx.compose.material3.CircularProgressIndicator(
                                modifier = Modifier.size(20.dp), strokeWidth = 2.dp, color = c.accent,
                                // The button's own label says it; the spinner is not a second thing to read.
                                trackColor = androidx.compose.ui.graphics.Color.Transparent
                            )
                        }
                        Icon(
                            if (speaking) Icons.Filled.Stop else Icons.AutoMirrored.Filled.VolumeUp,
                            contentDescription = tr(if (speaking || loading) (if (loading) Str.CHAT_READ_LOADING else Str.CHAT_STOP_READING) else Str.CHAT_READ_ALOUD, "name" to assistantName),
                            tint = if (speaking) c.accent else c.textSecondary,
                            modifier = Modifier.alpha(if (loading) 0f else 1f)
                        )
                    }
                }
                if (canCopy) CopyButton(item.text)
                if (item.feedback != null) {
                    Text(tr(Str.CHAT_FLAGGED, "reason" to flagReasonLabel(item.feedback)), color = c.danger, style = VisorType.caption.copy(fontWeight = FontWeight.SemiBold))
                } else if (flaggable) {
                    // One tap opens the preset reasons: no typing mid-ride.
                    var reasonsOpen by remember { mutableStateOf(false) }
                    val crashCovers = LocalCrashCovers.current
                    LaunchedEffect(crashCovers) { if (crashCovers) reasonsOpen = false }
                    Box {
                        Text(
                            text = tr(Str.FLAG_ISSUE),
                            color = c.danger,
                            style = VisorType.caption.copy(fontWeight = FontWeight.SemiBold),
                            modifier = Modifier
                                .minimumInteractiveComponentSize()
                                .clip(VisorShapes.pill)
                                .background(c.dangerSoft)
                                .clickable(role = Role.Button) { reasonsOpen = !crashCovers }
                                .padding(horizontal = VisorSpace.x2, vertical = 2.dp)
                        )
                        DropdownMenu(
                            expanded = reasonsOpen && !crashCovers,
                            onDismissRequest = { reasonsOpen = false },
                            containerColor = c.surface2
                        ) {
                            TURN_FLAG_REASONS.forEach { reason ->
                                DropdownMenuItem(
                                    text = { Text(flagReasonLabel(reason), color = c.text, style = VisorType.body) },
                                    onClick = {
                                        reasonsOpen = false
                                        onFlag(reason)
                                    }
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
