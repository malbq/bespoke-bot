package chat.bot.app

import java.io.File
import java.time.OffsetDateTime
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/** The name the author of something has now, from [ChatStore.people]. */
fun Map<String, String>.nameOf(author: String) = this[author] ?: if (author == "bot") "Bot" else "Alguém"

/** A message as the app keeps it. [seq] is null while the VM has not confirmed one of this app's messages. */
@Serializable
data class ChatItem(
    val id: String,
    /** A person's id, or `bot`. */
    val author: String,
    val text: String,
    /** When it was written, ISO 8601 with an offset. */
    val at: String,
    val seq: Long? = null,
    val cut: Boolean = false,
    /** The VM refused it (`error` with this id): text too long, for instance. */
    val error: String? = null,
    val files: List<FileInfo> = emptyList(),
) {
    /** [at], read once: the list asks for every message's time each time it changes. */
    val moment: OffsetDateTime by lazy(LazyThreadSafetyMode.PUBLICATION) { OffsetDateTime.parse(at) }
}

/**
 * The chat on the phone: an append-only file of [ChatItem] lines, the last line of an id winning, the last synced
 * `seq` and the people in files of their own. Small enough to read whole at start. Attachments, sent or downloaded,
 * are kept as `files/<id>`: like the VM, the phone keeps what it has seen.
 */
class ChatStore(private val dir: File) : Inbox {
    private val lock = Mutex()
    private val log = File(dir, "messages.jsonl")
    private val seqFile = File(dir, "last-seq")
    private val peopleFile = File(dir, "people.json")
    private val filesDir = File(dir, "files")
    private val peopleSerializer = MapSerializer(String.serializer(), String.serializer())
    private val byId = LinkedHashMap<String, ChatItem>()
    private var last = 0L

    /** Messages are kept that [items] does not show yet. */
    private var held = false

    private val _items = MutableStateFlow<List<ChatItem>>(emptyList())

    /** Confirmed messages by `seq`, then this app's unconfirmed ones in the order they were written. */
    val items: StateFlow<List<ChatItem>> = _items.asStateFlow()

    private val _people = MutableStateFlow<Map<String, String>>(emptyMap())

    /** Each person's name by id, and the bot's by `bot`, as the VM last sent them: offline too, the names they have now. */
    val people: StateFlow<Map<String, String>> = _people.asStateFlow()

    init {
        dir.mkdirs()
        if (log.exists()) {
            // A phone that turns off in the middle of a write leaves a piece of a line, without its end. It was never kept:
            // the VM sends it again, or it was not sent. It goes, or the next line would join it.
            val text = log.readText()
            val whole = text.substringBeforeLast('\n', "")
            for (line in whole.lines()) if (line.isNotBlank()) remember(protocolJson.decodeFromString(ChatItem.serializer(), line))
            if (!text.endsWith('\n')) log.writeAtomically("$whole\n".encodeToByteArray())
        }
        if (peopleFile.exists()) _people.value = protocolJson.decodeFromString(peopleSerializer, peopleFile.readText())
        last = seqFile.takeIf { it.exists() }?.readText()?.trim()?.toLongOrNull() ?: 0L
        publish()
    }

    /** Keeps a message this app is sending, before it goes out; it is resent until the VM confirms it. */
    suspend fun write(
        author: String,
        text: String,
        files: List<FileInfo> = emptyList(),
        now: OffsetDateTime = OffsetDateTime.now(),
    ): ChatItem = lock.withLock {
        val item = ChatItem(UUID.randomUUID().toString(), author, text, now.toString(), files = files)
        save(item)
        item
    }

    /** Where a file is kept on the phone; it may not be there yet. */
    fun file(id: String) = File(filesDir, id)

    fun has(file: FileInfo) = file(file.id).let { it.exists() && it.length() == file.size }

    /** Takes a file this app is about to send: moved into the store, under a new id. */
    fun adopt(source: File, name: String, mime: String): FileInfo {
        val info = FileInfo(UUID.randomUUID().toString(), name, mime, source.length())
        filesDir.mkdirs()
        val target = file(info.id)
        if (!source.renameTo(target)) {
            source.copyTo(target)
            source.delete()
        }
        return info
    }

    /** A downloaded file, written whole elsewhere first. */
    fun keep(id: String, downloaded: File) {
        filesDir.mkdirs()
        check(downloaded.renameTo(file(id))) { "could not keep $id" }
    }

    /** This app's messages the VM has not confirmed, oldest first. */
    suspend fun unconfirmed(): List<ChatItem> = lock.withLock { byId.values.filter { it.seq == null && it.error == null } }

    suspend fun refuse(id: String, error: String) {
        lock.withLock { byId[id]?.let { if (it.seq == null) save(it.copy(error = error)) } }
    }

    override suspend fun lastSeq(): Long = lock.withLock { last }

    override suspend fun store(message: ServerMessage.Msg) {
        lock.withLock {
            if (byId[message.id]?.seq == message.seq) return
            append(ChatItem(message.id, message.author, message.text, message.ts, message.seq, message.cut, files = message.files))
            held = true
        }
    }

    override suspend fun confirm(id: String, seq: Long) {
        lock.withLock { byId[id]?.let { if (it.seq != seq) save(it.copy(seq = seq, error = null)) } }
    }

    override suspend fun setLastSeq(seq: Long) {
        lock.withLock {
            if (held) publish()
            if (seq <= last) return
            last = seq
            seqFile.writeAtomically(seq.toString().encodeToByteArray())
        }
    }

    suspend fun setPeople(people: List<Person>) {
        lock.withLock {
            val byId = people.associate { it.id to it.name }
            if (byId == _people.value) return
            peopleFile.writeAtomically(protocolJson.encodeToString(peopleSerializer, byId).encodeToByteArray())
            _people.value = byId
        }
    }

    private fun save(item: ChatItem) {
        append(item)
        publish()
    }

    private fun append(item: ChatItem) {
        log.appendText(protocolJson.encodeToString(ChatItem.serializer(), item) + "\n")
        remember(item)
    }

    private fun remember(item: ChatItem) {
        byId.remove(item.id)
        byId[item.id] = item
    }

    private fun publish() {
        val (confirmed, pending) = byId.values.partition { it.seq != null }
        _items.value = confirmed.sortedBy { it.seq } + pending
        held = false
    }
}
