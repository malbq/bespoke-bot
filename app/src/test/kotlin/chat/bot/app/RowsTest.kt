package chat.bot.app

import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Test

class RowsTest {
    private fun item(id: String, author: String, at: String) = ChatItem(id, author, "Oi.", at, seq = 1)

    private fun shown(vararg items: ChatItem) = rows(items.toList(), LocalDate.of(2026, 12, 23)).map {
        when (it) {
            is Line.Day -> "day"
            is Line.Message -> it.item.id + (if (it.first) "[" else "") + (if (it.last) "]" else "")
        }
    }

    @Test
    fun messagesOfOneAuthorCloseInTimeShareAName() {
        assertEquals(
            listOf("day", "a[", "b", "c]", "d[]", "e[]"),
            shown(
                item("a", "ana", "2026-12-23T12:00:00Z"),
                item("b", "ana", "2026-12-23T12:01:00Z"),
                item("c", "ana", "2026-12-23T12:03:00Z"),
                // Near the one before, but far from the time the group shows.
                item("d", "ana", "2026-12-23T12:04:00Z"),
                item("e", "bot", "2026-12-23T12:04:10Z"),
            ),
        )
    }

    @Test
    fun aNewDayStartsAGroup() {
        val zone = java.time.ZoneId.systemDefault()
        val midnight = LocalDate.of(2026, 12, 23).atStartOfDay(zone).toOffsetDateTime()
        assertEquals(
            listOf("day", "a[]", "day", "b[]"),
            shown(item("a", "ana", midnight.minusMinutes(1).toString()), item("b", "ana", midnight.plusMinutes(1).toString())),
        )
        assertEquals(emptyList<String>(), shown())
    }

    @Test
    fun saysDaysAndTimesAsPeopleDo() {
        val zone = java.time.ZoneId.systemDefault()
        val today = LocalDate.of(2026, 12, 23)
        fun at(day: LocalDate) = day.atTime(9, 5).atZone(zone).toOffsetDateTime().toString()
        fun day(day: LocalDate) = (rows(listOf(item("a", "ana", at(day))), today).first() as Line.Day).label
        assertEquals("Hoje", day(today))
        assertEquals("Ontem", day(today.minusDays(1)))
        assertEquals("21 de dezembro", day(today.minusDays(2)))
        assertEquals("31 de dezembro de 2025", day(LocalDate.of(2025, 12, 31)))
        assertEquals("hoje às 09:05", spoken(at(today), today))
        assertEquals("ontem às 09:05", spoken(at(today.minusDays(1)), today))
        assertEquals("amanhã às 09:05", spoken(at(today.plusDays(1)), today))
        assertEquals("ter. às 09:05", spoken(at(today.plusDays(6)), today))
        // The same weekday as today: the date, or it would be read as today.
        assertEquals("30 de dezembro às 09:05", spoken(at(today.plusDays(7)), today))
    }

    @Test
    fun saysSizesAsPeopleDo() {
        assertEquals(
            listOf("0 B", "1023 B", "1 KB", "2 KB", "1,0 MB", "25,0 MB"),
            listOf(0L, 1023L, 1024L, 1025L, 1024L * 1024, FILE_BYTES).map(::sizeText),
        )
    }

    @Test
    fun linksLeaveThePunctuationOut() {
        fun found(text: String) = links(text).map { text.substring(it) }
        assertEquals(listOf("https://maps.google.com/?q=-23.5,-46.6"), found("Local:\nhttps://maps.google.com/?q=-23.5,-46.6"))
        assertEquals(listOf("https://a.org/x", "http://b.org"), found("Veja https://a.org/x, ou (http://b.org)."))
        assertEquals(listOf("https://pt.wikipedia.org/wiki/Lua_(satélite)"), found("https://pt.wikipedia.org/wiki/Lua_(satélite)!"))
        assertEquals(emptyList<String>(), found("https:// e a.org"))
    }
}
