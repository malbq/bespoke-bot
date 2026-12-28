package chat.bot.app

import androidx.compose.runtime.Immutable
import java.time.Duration
import java.time.LocalDate
import java.time.ZoneId

// What the chat shows, worked out from its messages: days, groups of messages, and the links inside a text.

/** Messages of one person this close to the first of them share one name; each of the bot's has its own. */
private val GROUP: Duration = Duration.ofMinutes(3)

internal sealed interface Line {
    val key: String

    class Day(val label: String) : Line {
        override val key = "day:$label"
    }

    /**
     * [first] of a group: the one with the name. Immutable, so a new message draws only itself, not all of them.
     */
    @Immutable
    data class Message(val item: ChatItem, val first: Boolean) : Line {
        override val key = item.id
    }
}

/** The [zone] comes from outside, asked once: with thousands of messages, asking for each is most of the time this takes. */
internal fun rows(items: List<ChatItem>, today: LocalDate, zone: ZoneId): List<Line> {
    val out = mutableListOf<Line>()
    val days = items.map { it.moment.atZoneSameInstant(zone).toLocalDate() }
    var start = 0
    for ((i, item) in items.withIndex()) {
        val head = items[start]
        val joins = item.author == head.author && item.author != "bot" && days[i] == days[start] && Duration.between(head.moment, item.moment).abs() <= GROUP
        if (!joins) start = i
        if (i == 0 || days[i] != days[i - 1]) out += Line.Day(dayLabel(days[i], today))
        out += Line.Message(item, first = start == i)
    }
    return out
}

private fun dayLabel(day: LocalDate, today: LocalDate): String = when {
    day == today -> "Hoje"
    day == today.minusDays(1) -> "Ontem"
    day.year == today.year -> day.format(DAY)
    else -> day.format(DAY_YEAR)
}

private val URL = Regex("""https?://\S+""", RegexOption.IGNORE_CASE)

/** Where the links are in a text, without the punctuation of the sentence around them. */
internal fun links(text: String): List<IntRange> = URL.findAll(text).mapNotNull { match ->
    var url = match.value
    while (url.isNotEmpty()) {
        val end = url.last()
        val loose = end in ".,;:!?\"'»”’*_>]" || (end == ')' && url.count { it == ')' } > url.count { it == '(' })
        if (!loose) break
        url = url.dropLast(1)
    }
    (match.range.first until match.range.first + url.length).takeIf { !url.endsWith("://") && url.length > "https://".length }
}.toList()
