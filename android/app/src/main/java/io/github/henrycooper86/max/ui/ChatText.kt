package io.github.henrycooper86.max.ui

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

/** A bare http(s) link in a chat message: where it sits in the text, and what it points to. */
internal data class ChatLink(val range: IntRange, val url: String)

// A bare link ends at white space, at a quote or an angle bracket, and at Chinese text or full-width
// punctuation: Chinese is written without a space after a link ("见 https://x.example/a，然后…").
private val BARE_LINK = Regex("""https?://[^\s<>"\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+""", RegexOption.IGNORE_CASE)

/** Punctuation that ends a sentence rather than a link ("see https://x.example/a."). */
private const val LINK_TRAILING = ".,;:!?'\"”’)]}>，。；：！？）】"

/**
 * The bare http(s) links of a reply, for making them tappable. Replies are plain text, so nothing else is
 * interpreted. A closing bracket stays in the link when the link opened one ("…/wiki/A_(b)").
 */
internal fun chatLinks(text: String): List<ChatLink> = BARE_LINK.findAll(text).mapNotNull { match ->
    var end = match.range.last
    while (end > match.range.first && text[end] in LINK_TRAILING) {
        val c = text[end]
        val opener = when (c) { ')' -> '('; ']' -> '['; '}' -> '{'; else -> null }
        if (opener != null && text.substring(match.range.first, end).count { it == opener } >
            text.substring(match.range.first, end).count { it == c }) break
        end--
    }
    val url = text.substring(match.range.first, end + 1)
    // "https://" alone is not a link.
    if (url.substringAfter("://").isEmpty()) null else ChatLink(match.range.first..end, url)
}.toList()

/** How a day separator names its day. */
internal enum class DayKind { TODAY, YESTERDAY, THIS_YEAR, OTHER_YEAR }

/** The caption between messages of two days: which kind it is, and the day itself for the dated kinds. */
internal data class DaySeparator(val kind: DayKind, val date: LocalDate)

/**
 * The day separator before each message, by the message times in order (null where there is none). One comes
 * before a message whose calendar day, in [zone], differs from the one before it; before the first message
 * only when that message is not from today.
 */
internal fun daySeparators(times: List<Long>, now: Long, zone: ZoneId): List<DaySeparator?> {
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    var previous: LocalDate? = null
    return times.map { at ->
        val day = Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
        val show = if (previous == null) day != today else day != previous
        previous = day
        if (!show) null else DaySeparator(
            when {
                day == today -> DayKind.TODAY
                day == today.minusDays(1) -> DayKind.YESTERDAY
                day.year == today.year -> DayKind.THIS_YEAR
                else -> DayKind.OTHER_YEAR
            },
            day
        )
    }
}
