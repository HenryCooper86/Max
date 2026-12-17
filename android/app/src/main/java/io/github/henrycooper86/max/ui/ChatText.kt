package io.github.henrycooper86.max.ui

/** A bare http(s) link in a chat message: where it sits in the text, and what it points to. */
internal data class ChatLink(val range: IntRange, val url: String)

private val BARE_LINK = Regex("""https?://[^\s<>"]+""", RegexOption.IGNORE_CASE)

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
