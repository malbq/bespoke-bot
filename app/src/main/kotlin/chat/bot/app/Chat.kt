package chat.bot.app

import java.io.File
import java.io.RandomAccessFile
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeoutOrNull

/**
 * The chat as the screen sees it: what is kept on the phone, the connection, and what the VM says besides messages.
 * A message is written to the [store] first and sent when the connection is up, again after each reconnect until
 * the VM confirms it: the VM keeps one message per `id`. Its files go up before it, in parts, from wherever the VM
 * says it stopped.
 */
class Chat(val store: ChatStore, val connection: Connection, private val scope: CoroutineScope, val me: () -> String) {
    private val _answering = MutableStateFlow(false)
    val answering: StateFlow<Boolean> = _answering.asStateFlow()

    private val _plan = MutableStateFlow<ServerMessage.Plan?>(null)

    /** The subscription's usage windows, as the VM last sent them. */
    val plan: StateFlow<ServerMessage.Plan?> = _plan.asStateFlow()

    private val _instructions = MutableStateFlow<ServerMessage.Instructions?>(null)

    /** The group's instructions to the bot, as the VM last sent them; null until it does, or if nobody wrote any. */
    val instructions: StateFlow<ServerMessage.Instructions?> = _instructions.asStateFlow()

    private val _notices = MutableSharedFlow<String>(extraBufferCapacity = 8)

    /** Errors about no message: `name` and `bot_name` (a rename refused), `conflict` and `instructions` (an edit refused). */
    val notices: SharedFlow<String> = _notices.asSharedFlow()

    private val _downloading = MutableStateFlow<Set<String>>(emptySet())

    /** Files on their way down. */
    val downloading: StateFlow<Set<String>> = _downloading.asStateFlow()

    /** Answers about one file, `uploaded`, `part` or `error`, for whoever is moving it. */
    private val waiting = ConcurrentHashMap<String, Channel<ServerMessage>>()

    /** Messages sent on this connection, whose `ok` may still be on the way: not sent again until the next one. */
    private val sent = ConcurrentHashMap.newKeySet<String>()
    private val delivering = Mutex()

    @Volatile private var again = false

    init {
        scope.launch {
            connection.state.collect {
                if (it is ConnectionState.Online) {
                    sent.clear()
                    deliver()
                }
            }
        }
        scope.launch {
            connection.events.collect { event ->
                when (event) {
                    is ServerMessage.Answering -> _answering.value = event.on
                    is ServerMessage.Plan -> _plan.value = event
                    is ServerMessage.Instructions -> _instructions.value = event
                    is ServerMessage.People -> store.setPeople(event.people)
                    is ServerMessage.Uploaded -> waiting[event.id]?.trySend(event)
                    is ServerMessage.Part -> waiting[event.id]?.trySend(event)
                    is ServerMessage.Error -> {
                        val id = event.id
                        when {
                            id == null -> _notices.tryEmit(event.error)
                            waiting[id] != null -> waiting[id]?.trySend(event)
                            else -> store.refuse(id, event.error)
                        }
                    }
                    else -> {}
                }
            }
        }
    }

    /** Writes a message, with files already in the [store] (from [ChatStore.adopt]), and sends it when it can. */
    fun send(text: String, files: List<FileInfo> = emptyList()) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() && files.isEmpty()) return
        scope.launch {
            store.write(me(), trimmed, files)
            deliver()
        }
    }

    /** False without a connection. The VM answers with the new names, or a notice. */
    suspend fun rename(name: String) = connection.send(ClientMessage.Name(name))

    /** The bot's name, for everyone. False without a connection. */
    suspend fun renameBot(name: String) = connection.send(ClientMessage.BotName(name))

    /** [version]: the one the person opened to edit, 0 if there was none. The VM answers with the new version. */
    fun saveInstructions(version: Int, text: String) {
        scope.launch {
            if (!connection.send(ClientMessage.Instructions(version, text))) _notices.tryEmit("offline")
        }
    }

    /** Brings a file down, unless it is here or on its way. */
    fun fetch(file: FileInfo) {
        if (store.has(file)) return
        var mine = false
        _downloading.update { if (file.id in it) it else it.plus(file.id).also { mine = true } }
        if (!mine) return
        scope.launch {
            try {
                download(file)
            } finally {
                _downloading.update { it - file.id }
            }
        }
    }

    /** Sends what the VM has not confirmed, in order, while online. One at a time; a call meanwhile runs it again. */
    private fun deliver() {
        scope.launch {
            if (!delivering.tryLock()) {
                again = true
                return@launch
            }
            try {
                do {
                    again = false
                    deliverPending()
                } while (again)
            } finally {
                delivering.unlock()
            }
        }
    }

    private suspend fun deliverPending() {
        for (item in store.unconfirmed()) {
            if (connection.state.value !is ConnectionState.Online) return
            if (item.id in sent) continue
            // A refused upload goes on to `send`: the message may be at the VM already, and the VM's answer decides.
            for (file in item.files) if (upload(file) == Moved.OFFLINE) return
            val files = item.files.map { it.id }.ifEmpty { null }
            if (!connection.send(ClientMessage.Send(item.id, item.text, item.at, files))) return
            sent += item.id
        }
    }

    private enum class Moved { DONE, OFFLINE, REFUSED }

    /** Sends the file in windows of parts, each from where the VM says it holds. */
    private suspend fun upload(file: FileInfo): Moved = moving(file.id) { answers ->
        RandomAccessFile(store.file(file.id), "r").use { local ->
            var held = 0L
            // The first part also asks how much the VM holds, after a drop.
            var window = 1
            while (held < file.size) {
                var offset = held
                var parts = 0
                while (parts < window && offset < file.size) {
                    val bytes = ByteArray(minOf(PART_BYTES.toLong(), file.size - offset).toInt())
                    local.seek(offset)
                    local.readFully(bytes)
                    val part = ClientMessage.Upload(file.id, file.name, file.mime, file.size, offset, base64(bytes))
                    if (!connection.send(part)) return@moving Moved.OFFLINE
                    offset += bytes.size
                    parts++
                }
                repeat(parts) {
                    when (val answer = withTimeoutOrNull(ANSWER_MS) { answers.receive() }) {
                        is ServerMessage.Uploaded -> held = maxOf(held, answer.size)
                        is ServerMessage.Error -> return@moving Moved.REFUSED
                        else -> return@moving Moved.OFFLINE
                    }
                }
                window = WINDOW
            }
            Moved.DONE
        }
    }

    /** Asks for the file in windows of parts and writes each where it goes; kept only when whole. */
    private suspend fun download(file: FileInfo): Moved = moving(file.id) { answers ->
        val temp = File(store.file(file.id).path + ".down")
        temp.parentFile?.mkdirs()
        val done = RandomAccessFile(temp, "rw").use { local ->
            local.setLength(file.size)
            var next = 0L
            while (next < file.size) {
                val offsets = generateSequence(next) { it + PART_BYTES }.takeWhile { it < file.size }.take(WINDOW).toList()
                for (offset in offsets) {
                    if (!connection.send(ClientMessage.Download(file.id, offset))) return@use Moved.OFFLINE
                }
                repeat(offsets.size) {
                    when (val answer = withTimeoutOrNull(ANSWER_MS) { answers.receive() }) {
                        is ServerMessage.Part -> {
                            local.seek(answer.offset)
                            local.write(Base64.getDecoder().decode(answer.data))
                        }
                        is ServerMessage.Error -> return@use Moved.REFUSED
                        else -> return@use Moved.OFFLINE
                    }
                }
                next = offsets.last() + PART_BYTES
            }
            Moved.DONE
        }
        if (done == Moved.DONE) store.keep(file.id, temp) else temp.delete()
        done
    }

    private suspend fun moving(id: String, block: suspend (Channel<ServerMessage>) -> Moved): Moved {
        val answers = Channel<ServerMessage>(Channel.UNLIMITED)
        if (waiting.putIfAbsent(id, answers) != null) return Moved.OFFLINE
        try {
            return block(answers)
        } finally {
            waiting.remove(id)
        }
    }

    private fun base64(bytes: ByteArray) = Base64.getEncoder().encodeToString(bytes)

    companion object {
        /** Parts sent before waiting for the answers. */
        private const val WINDOW = 8

        /** Without an answer by then, the connection is taken as gone; the next one goes on from there. */
        private const val ANSWER_MS = 30_000L
    }
}
