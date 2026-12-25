package chat.bot.app

import com.southernstorm.noise.protocol.Noise
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** Where the VM is and the public key that proves it is the VM: both come from the pairing QR Code. */
class Server(val url: String, val publicKey: ByteArray)

/** X25519 keys for Noise, 32 raw bytes each. */
object X25519 {
    fun generatePrivate(): ByteArray {
        val dh = Noise.createDH("25519")
        dh.generateKeyPair()
        return ByteArray(32).also { dh.getPrivateKey(it, 0) }
    }

    fun publicOf(privateKey: ByteArray): ByteArray {
        val dh = Noise.createDH("25519")
        dh.setPrivateKey(privateKey, 0)
        return ByteArray(32).also { dh.getPublicKey(it, 0) }
    }
}

/**
 * What the app has kept of the chat. The connection stores each message before it confirms it with `ack`.
 *
 * The VM does not send people's own messages back to them: the app keeps what it sends and the VM answers `ok` with
 * the `seq`. A sync from scratch brings them as `msg`, with the same `id`.
 */
interface Inbox {
    /** The last `seq` the app has everything up to: it goes in `sync` and `ack`. */
    suspend fun lastSeq(): Long

    /** Keeps the message; the same `seq` or `id` twice is one message. It shows with the next [setLastSeq]. */
    suspend fun store(message: ServerMessage.Msg)

    /** The VM has the message this app sent with [id], as [seq]. */
    suspend fun confirm(id: String, seq: Long)

    /** Everything up to [seq] is here: after a sync, what was missed shows all at once. */
    suspend fun setLastSeq(seq: Long)
}

/** What a person is told of the connection, not each attempt: showing those flickers. */
sealed interface ConnectionState {
    /** Not online, but only just: nothing to tell yet. Stopped counts as this, so opening the app starts quiet. */
    data object Connecting : ConnectionState

    /** Trying for a while without success. Stays so through every attempt until one works. */
    data object Offline : ConnectionState

    /** [person] is this person's id in the chat. */
    data class Online(val person: String, val device: String) : ConnectionState

    /** The VM said no (`version`, `unknown_device`, `bad_code`, `name`, `try_later`): no retry until started again. */
    data class Refused(val error: String) : ConnectionState
}

/**
 * One device's link to the VM: Noise IK over a WebSocket, reconnecting when it drops (Cloudflare closes connections
 * now and then) and asking for what it missed from the last `seq` it has.
 *
 * [hello] is read on every connection: it carries the pairing code until the device is paired.
 */
class Connection(
    private val server: Server,
    private val deviceKey: ByteArray,
    private val inbox: Inbox,
    private val scope: CoroutineScope,
    private val hello: () -> Hello,
    /** Why each connection ended, for logcat. */
    private val log: (String) -> Unit = {},
    private val client: OkHttpClient = defaultClient(),
    /** Other waits, for the tests. */
    private val quietMs: Long = 3_000,
    private val minBackoffMs: Long = 1_000,
) {
    private val _state = MutableStateFlow<ConnectionState>(ConnectionState.Connecting)
    val state: StateFlow<ConnectionState> = _state.asStateFlow()

    private val _events = MutableSharedFlow<ServerMessage>(extraBufferCapacity = 64)

    /** Everything the VM sends except `msg`, `ok` and `synced`, which go to the [Inbox]. */
    val events: SharedFlow<ServerMessage> = _events.asSharedFlow()

    private val sending = Mutex()
    private var session: Session? = null
    private var job: Job? = null

    fun start() {
        if (job?.isActive == true) return
        job = scope.launch {
            val patience = launch {
                _state.collectLatest {
                    if (it != ConnectionState.Connecting) return@collectLatest
                    delay(quietMs) // a usual connection, or a reconnection after a drop, fits in this
                    _state.compareAndSet(ConnectionState.Connecting, ConnectionState.Offline)
                }
            }
            var wait = minBackoffMs
            while (isActive) {
                val online = runSession()
                if (_state.value is ConnectionState.Refused) {
                    patience.cancel()
                    return@launch
                }
                if (online) {
                    _state.value = ConnectionState.Connecting
                    wait = minBackoffMs
                }
                delay(wait + (0..wait / 4).random())
                wait = (wait * 2).coerceAtMost(MAX_BACKOFF_MS)
            }
        }
    }

    fun stop() {
        job?.cancel()
        session?.ws?.close(1000, null)
        _state.value = ConnectionState.Connecting
    }

    /** Sends when online; false otherwise, and the caller keeps the message to send later. */
    suspend fun send(message: ClientMessage): Boolean {
        val current = session ?: return false
        return current.send(message)
    }

    private sealed interface Event {
        data object Open : Event

        class Frame(val bytes: ByteArray) : Event

        data object Closed : Event
    }

    private inner class Session(val ws: WebSocket, val transport: Transport) {
        suspend fun send(message: ClientMessage): Boolean = sending.withLock {
            val json = protocolJson.encodeToString(ClientMessage.serializer(), message)
            ws.send(transport.encrypt(json.encodeToByteArray()).toByteString())
        }
    }

    /** One WebSocket, from opening to closing. True if it got online. */
    private suspend fun runSession(): Boolean {
        val events = Channel<Event>(Channel.UNLIMITED)
        val ws = client.newWebSocket(
            Request.Builder().url(server.url).build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    events.trySend(Event.Open)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    events.trySend(Event.Frame(bytes.toByteArray()))
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    log("closed by the VM: $code $reason")
                    webSocket.close(code, null)
                    events.trySend(Event.Closed)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    events.trySend(Event.Closed)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    log("failed: $t")
                    events.trySend(Event.Closed)
                }
            },
        )
        val initiator = Initiator(deviceKey, server.publicKey)
        var current: Session? = null
        // Until a `synced` without `more`, messages are stored but the last seq does not move.
        var syncing = true
        var highest = 0L
        try {
            for (event in events) {
                when (event) {
                    Event.Open -> {
                        val payload = protocolJson.encodeToString(Hello.serializer(), hello())
                        ws.send(initiator.writeMessage(payload.encodeToByteArray()).toByteString())
                    }

                    Event.Closed -> break

                    is Event.Frame -> {
                        if (current == null) {
                            val (welcomeBytes, transport) = initiator.readMessage(event.bytes)
                            val welcome = protocolJson.decodeFromString(Welcome.serializer(), welcomeBytes.decodeToString())
                            if (!welcome.ok) {
                                _state.value = ConnectionState.Refused(welcome.error ?: "unknown")
                                break
                            }
                            current = Session(ws, transport)
                            session = current
                            _state.value = ConnectionState.Online(welcome.person.orEmpty(), welcome.device.orEmpty())
                            highest = inbox.lastSeq()
                            current.send(ClientMessage.Sync(highest))
                            continue
                        }
                        val message = try {
                            protocolJson.decodeFromString(
                                ServerMessage.serializer(),
                                current.transport.decrypt(event.bytes).decodeToString(),
                            )
                        } catch (_: SerializationException) {
                            continue // a type this app does not know yet
                        }
                        when (message) {
                            is ServerMessage.Msg -> {
                                inbox.store(message)
                                highest = maxOf(highest, message.seq)
                                if (!syncing) {
                                    inbox.setLastSeq(highest)
                                    current.send(ClientMessage.Ack(highest))
                                }
                            }

                            is ServerMessage.Synced -> {
                                highest = maxOf(highest, message.seq)
                                if (message.more) {
                                    current.send(ClientMessage.Sync(message.seq))
                                } else {
                                    syncing = false
                                    inbox.setLastSeq(highest)
                                    current.send(ClientMessage.Ack(highest))
                                }
                            }

                            is ServerMessage.Ok -> inbox.confirm(message.id, message.seq)

                            else -> _events.emit(message)
                        }
                    }
                }
            }
        } finally {
            session = null
            ws.cancel()
        }
        return current != null
    }

    companion object {
        private const val MAX_BACKOFF_MS = 30_000L

        /** Pings every 20 s, so a dead connection is noticed even when the VM's own ping does not arrive. */
        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    }
}
