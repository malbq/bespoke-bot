package chat.bot.app

import java.io.File
import java.nio.file.Files
import java.time.OffsetDateTime
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatStoreTest {
    private val at = OffsetDateTime.parse("2026-12-21T10:00:00-03:00")

    @Test
    fun ordersKeepsAndReloads() = runBlocking {
        val dir = Files.createTempDirectory("chat").toFile()
        val store = ChatStore(dir)
        val mine = store.write("ana", "Oi.", now = at)
        store.store(ServerMessage.Msg(2, "bot:1", "bot", "Olá.", "2026-12-21T13:00:01Z"))
        // Shown only when everything up to it is here, so a sync does not arrive on the screen piece by piece.
        assertEquals(listOf(mine.id), store.items.value.map { it.id })
        store.setLastSeq(2)
        // Unconfirmed messages stay at the end, after the bot's.
        assertEquals(listOf("bot:1", mine.id), store.items.value.map { it.id })
        assertEquals(listOf(mine.id), store.unconfirmed().map { it.id })

        store.confirm(mine.id, 1)
        // The same message again, from a sync: still one.
        store.store(ServerMessage.Msg(1, mine.id, "ana", "Oi.", "2026-12-21T13:00:00Z"))
        store.store(ServerMessage.Msg(2, "bot:1", "bot", "Olá.", "2026-12-21T13:00:01Z"))
        store.setLastSeq(2)
        assertEquals(listOf(mine.id, "bot:1"), store.items.value.map { it.id })
        assertEquals(emptyList<ChatItem>(), store.unconfirmed())

        val again = ChatStore(dir)
        assertEquals(store.items.value, again.items.value)
        assertEquals(2L, again.lastSeq())
    }

    @Test
    fun aRefusedMessageIsNotResent() = runBlocking {
        val store = ChatStore(Files.createTempDirectory("chat").toFile())
        val mine = store.write("ana", "x".repeat(10), now = at)
        store.refuse(mine.id, "text")
        assertEquals(emptyList<ChatItem>(), store.unconfirmed())
        assertEquals("text", store.items.value.single().error)
    }

    /** The phone turned off in the middle of a write: the chat opens all the same, and what comes next is kept. */
    @Test
    fun opensAfterAWriteCutInTheMiddle() = runBlocking {
        val dir = Files.createTempDirectory("chat").toFile()
        val first = ChatStore(dir).write("ana", "Oi.", now = at)
        val log = File(dir, "messages.jsonl")
        val line = log.readBytes()
        for (cut in listOf(line.copyOf(line.size / 2), line.copyOf(line.size - 1), ByteArray(20))) {
            log.writeBytes(line + cut)
            val store = ChatStore(dir)
            assertEquals(listOf(first), store.items.value)
            val second = store.write("ana", "E aí?", now = at)
            assertEquals(listOf(first, second), ChatStore(dir).items.value)
        }
    }

    @Test
    fun whatIsConfirmedStaysConfirmed() = runBlocking {
        val store = ChatStore(Files.createTempDirectory("chat").toFile())
        val mine = store.write("ana", "Oi.", now = at)
        store.confirm(mine.id, 5)
        store.refuse(mine.id, "text")
        store.confirm("de outro aparelho", 6)
        store.setLastSeq(5)
        store.setLastSeq(3)
        assertEquals(listOf(mine.copy(seq = 5)), store.items.value)
        assertEquals(5L, store.lastSeq())
    }
}
