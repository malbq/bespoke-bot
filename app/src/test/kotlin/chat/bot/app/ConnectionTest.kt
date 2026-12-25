package chat.bot.app

import java.io.BufferedReader
import java.io.File
import java.nio.file.Files
import java.time.OffsetDateTime
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.last
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The real gateway (app/testserver/server.ts, on the faux provider) against this app's connection. */
class ConnectionTest {
    private class MemoryInbox : Inbox {
        private val lock = Mutex()
        val messages = sortedMapOf<Long, ServerMessage.Msg>()
        val confirmed = mutableMapOf<String, Long>()
        var last = 0L

        override suspend fun lastSeq() = lock.withLock { last }

        override suspend fun store(message: ServerMessage.Msg) {
            lock.withLock { messages[message.seq] = message }
        }

        override suspend fun confirm(id: String, seq: Long) {
            lock.withLock { confirmed[id] = seq }
        }

        override suspend fun setLastSeq(seq: Long) {
            lock.withLock { last = seq }
        }
    }

    private val stranger get() = Server("ws://127.0.0.1:${testServer.port}", testServer.key)

    private fun connection(key: ByteArray, inbox: Inbox, server: Server, hello: () -> Hello) =
        Connection(server, key, inbox, scope, hello, quietMs = 300, minBackoffMs = 50)

    private suspend fun <T> within(block: suspend () -> T): T = withTimeout(10_000) { block() }

    private suspend fun Connection.online(): ConnectionState =
        state.first { it is ConnectionState.Online || it is ConnectionState.Refused }

    private suspend fun waitFor(inbox: MemoryInbox, condition: (MemoryInbox) -> Boolean) {
        while (!condition(inbox)) delay(20)
    }

    /** The next `people` that [check] accepts, listened to from now: events are not replayed. */
    private fun CoroutineScope.people(connection: Connection, check: (List<Person>) -> Boolean) =
        async(start = CoroutineStart.UNDISPATCHED) {
            connection.events.filterIsInstance<ServerMessage.People>().first { check(it.people) }.people
        }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Test
    fun pairsFromTheLinkTalksAndSyncsAfterReconnecting() = runBlocking {
        val key = X25519.generatePrivate()
        // Read the way the app reads the QR Code: the server's own link, parsed here.
        val pairing = testServer.pair()
        val inbox = MemoryInbox()
        val first = connection(key, inbox, pairing.server) { Hello(pair = pairing.code, name = "Ana") }
        val joined = people(first) { list -> list.any { it.name == "Ana" } }
        first.start()
        val online = within { first.online() }
        assertTrue("$online", online is ConnectionState.Online)
        val ana = (online as ConnectionState.Online).person
        assertEquals(listOf(Person(ana, "Ana"), Person("bot", "Bot")), within { joined.await() })

        testServer.reply("Oi, Ana.")
        val id = UUID.randomUUID().toString()
        val answered = async(start = CoroutineStart.UNDISPATCHED) {
            first.events.filterIsInstance<ServerMessage.Answering>().first { !it.on }
        }
        assertTrue(first.send(ClientMessage.Send(id, "Oi, bot.", OffsetDateTime.now().toString())))
        within { waitFor(inbox) { box -> box.messages.values.any { it.author == "bot" } } }
        within { answered.await() }
        // Ana's own message comes back only as `ok`.
        val mine = inbox.confirmed.getValue(id)
        assertEquals(listOf("bot" to "Oi, Ana."), inbox.messages.values.map { it.author to it.text })
        val bots = inbox.messages.lastKey()
        assertTrue(mine < bots)
        within { waitFor(inbox) { it.last == bots } }

        // A new name reaches everyone; her id stays.
        val renamed = people(first) { list -> list.any { it.name == "Ana Paula" } }
        assertTrue(first.send(ClientMessage.Name("Ana Paula")))
        assertEquals(listOf(Person(ana, "Ana Paula"), Person("bot", "Bot")), within { renamed.await() })
        first.stop()

        // A new install of the same key, with nothing kept: the sync brings everything, her message included.
        val fresh = MemoryInbox()
        val second = connection(key, fresh, pairing.server) { Hello() }
        second.start()
        assertTrue(within { second.online() } is ConnectionState.Online)
        within { waitFor(fresh) { it.last == bots } }
        assertEquals(
            listOf(Triple(mine, ana, "Oi, bot."), Triple(bots, "bot", "Oi, Ana.")),
            fresh.messages.values.map { Triple(it.seq, it.author, it.text) },
        )
        assertEquals(id, fresh.messages.getValue(mine).id)
        second.stop()
    }

    /** What a person sees must not flicker with each attempt: one change to offline, however many attempts fail. */
    @Test
    fun staysOfflineWhileItRetries() = runBlocking {
        val attempts = AtomicInteger()
        val unreachable = Connection(
            Server("ws://127.0.0.1:1", testServer.key),
            X25519.generatePrivate(),
            MemoryInbox(),
            scope,
            hello = { Hello() },
            log = { attempts.incrementAndGet() },
            quietMs = 100,
            minBackoffMs = 40,
        )
        val seen = mutableListOf<ConnectionState>()
        val watching = launch(Dispatchers.Unconfined) { unreachable.state.collect { seen += it } }
        unreachable.start()
        within { unreachable.state.first { it == ConnectionState.Offline } }
        val before = attempts.get()
        within { while (attempts.get() < before + 2) delay(20) }
        assertEquals(listOf(ConnectionState.Connecting, ConnectionState.Offline), seen)
        // Opened again later, it starts quiet.
        unreachable.stop()
        assertEquals(ConnectionState.Connecting, unreachable.state.value)
        watching.cancel()
    }

    @Test
    fun saysItIsOfflineOnceWhenTheServerGoesAway() = runBlocking {
        val pairing = testServer.pair()
        val connection = connection(X25519.generatePrivate(), MemoryInbox(), pairing.server) { Hello(pair = pairing.code, name = "Ana") }
        val seen = mutableListOf<ConnectionState>()
        val watching = launch(Dispatchers.Unconfined) { connection.state.collect { seen += it } }
        connection.start()
        val online = within { connection.online() }
        testServer.close()
        within { connection.state.first { it == ConnectionState.Offline } }
        assertEquals(listOf(ConnectionState.Connecting, online, ConnectionState.Connecting, ConnectionState.Offline), seen)
        watching.cancel()
    }

    @Test
    fun sendsWhatWasWrittenOfflineOnceOnline() = runBlocking {
        val key = X25519.generatePrivate()
        val pairing = testServer.pair()
        val dir = Files.createTempDirectory("chat").toFile()
        val store = ChatStore(dir)
        var hello = Hello(pair = pairing.code, name = "Bia")
        val connection = connection(key, store, pairing.server) { hello }
        var me = ""
        // As in the app: the chat exists before the connection starts, so it hears `people` after the handshake.
        val chat = Chat(store, connection, scope) { me }
        connection.start()
        val bia = (within { connection.online() } as ConnectionState.Online).person
        within { store.people.first { it[bia] == "Bia" } }

        // A new name shows before the VM has it, then comes back with everyone's and stays on the phone.
        assertEquals("Bot", chat.people.value.nameOf("bot"))
        chat.rename("bot", "Jarvis")
        within { chat.people.first { it.nameOf("bot") == "Jarvis" } }
        within { store.people.first { it.nameOf("bot") == "Jarvis" } }
        assertEquals("Jarvis", ChatStore(dir).people.value.nameOf("bot"))
        // One the VM refuses goes back, and the person hears why.
        val refused = async(start = CoroutineStart.UNDISPATCHED) { chat.notices.first() }
        chat.rename("bot", "Bia")
        assertEquals("bot_name", within { refused.await() })
        within { chat.people.first { it.nameOf("bot") == "Jarvis" } }
        connection.stop()
        hello = Hello()
        me = bia

        // Changed as the connection dropped: it shows, and goes when there is one again.
        chat.rename("bot", "Bot")
        chat.saveInstructions(0, "Seja breve.")
        within { chat.people.first { it.nameOf("bot") == "Bot" } }
        within { chat.instructionsText.first { it == "Seja breve." } }
        assertEquals("Jarvis", store.people.value.nameOf("bot"))

        testServer.reply("Anotado.")
        chat.send("Comprar pão.")
        within { store.items.first { it.size == 1 } }
        connection.start()
        val items = within { store.items.first { list -> list.size == 2 && list.all { it.seq != null } } }
        assertEquals(listOf(bia to "Comprar pão.", "bot" to "Anotado."), items.map { it.author to it.text })
        within { store.people.first { it.nameOf("bot") == "Bot" } }
        assertEquals("Seja breve.", within { chat.instructions.first { it != null } }?.text)
        connection.stop()
    }

    @Test
    fun filesGoUpInPartsAndComeDownWhole() = runBlocking {
        val ana = join("Ana")
        val bia = join("Bia")
        // Bigger than a window of parts, and not a multiple of a part.
        val bytes = ByteArray(PART_BYTES * 11 + 123).also { java.util.Random(7).nextBytes(it) }
        val picked = Files.createTempFile("foto", ".jpg").toFile().apply { writeBytes(bytes) }
        val sent = ana.store.adopt(picked, "foto.jpg", "image/jpeg")
        testServer.reply("Bonita foto.")
        ana.chat.send("Olha", listOf(sent))

        val arrived = within { bia.store.items.first { list -> list.any { it.files.isNotEmpty() } } }.first { it.files.isNotEmpty() }
        assertEquals("Olha", arrived.text)
        assertEquals(listOf(FileInfo(sent.id, "foto.jpg", "image/jpeg", bytes.size.toLong())), arrived.files)
        bia.chat.fetch(arrived.files.single())
        within { while (!bia.store.has(arrived.files.single())) delay(20) }
        assertTrue(bytes.contentEquals(bia.store.file(sent.id).readBytes()))
        // Ana's own message is confirmed, with the file still hers on the phone.
        within { ana.store.items.first { list -> list.any { it.id == arrived.id && it.seq != null } } }
        assertTrue(ana.store.has(sent))
    }

    /** What was on its way when the connection dropped has no answer to wait for: the next connection goes on at once. */
    @Test
    fun aFileGoesOnAfterADrop() = runBlocking {
        val ana = join("Ana")
        val bia = join("Bia")
        val bytes = ByteArray(PART_BYTES * 60 + 1).also { java.util.Random(7).nextBytes(it) }
        val sent = ana.store.adopt(Files.createTempFile("foto", ".jpg").toFile().apply { writeBytes(bytes) }, "foto.jpg", "image/jpeg")
        val started = async(start = CoroutineStart.UNDISPATCHED) {
            ana.chat.connection.events.filterIsInstance<ServerMessage.Uploaded>().take(3).last()
        }
        testServer.reply("Bonita foto.")
        ana.chat.send("Olha", listOf(sent))
        assertTrue(within { started.await() }.size < bytes.size)
        // The VM goes silent with parts on the way: there is no event for "waiting for an answer".
        testServer.signal("STOP")
        delay(200)
        ana.chat.connection.stop()
        testServer.signal("CONT")
        ana.chat.connection.start()
        within { ana.store.items.first { list -> list.any { it.files.isNotEmpty() && it.seq != null } } }
        val file = within { bia.store.items.first { list -> list.any { it.files.isNotEmpty() } } }.flatMap { it.files }.single()
        bia.chat.fetch(file)
        within { while (!bia.store.has(file)) delay(20) }
        assertTrue(bytes.contentEquals(bia.store.file(file.id).readBytes()))
    }

    /** Someone paired and online, with a store and a chat as in the app. */
    private class Member(val store: ChatStore, val chat: Chat)

    private suspend fun join(name: String): Member {
        val pairing = testServer.pair()
        val store = ChatStore(Files.createTempDirectory("chat").toFile())
        var hello = Hello(pair = pairing.code, name = name)
        val connection = connection(X25519.generatePrivate(), store, pairing.server) { hello }
        var me = ""
        val chat = Chat(store, connection, scope) { me }
        connection.start()
        me = (within { connection.online() } as ConnectionState.Online).person
        hello = Hello()
        return Member(store, chat)
    }

    @Test
    fun refusesANameSomeoneHas() = runBlocking {
        val ana = testServer.pair()
        val first = connection(X25519.generatePrivate(), MemoryInbox(), ana.server) { Hello(pair = ana.code, name = "Ana") }
        first.start()
        assertTrue(within { first.online() } is ConnectionState.Online)
        val other = testServer.pair()
        val second = connection(X25519.generatePrivate(), MemoryInbox(), other.server) { Hello(pair = other.code, name = "ana") }
        second.start()
        assertEquals(ConnectionState.Refused("name"), within { second.online() })
    }

    @Test
    fun refusesAnUnknownDevice() = runBlocking {
        val unknown = connection(X25519.generatePrivate(), MemoryInbox(), stranger) { Hello() }
        unknown.start()
        assertEquals(ConnectionState.Refused("unknown_device"), within { unknown.online() })
    }

    @Test
    fun refusesAWrongCode() = runBlocking {
        val wrong = connection(X25519.generatePrivate(), MemoryInbox(), stranger) { Hello(pair = "0000-0000", name = "Caio") }
        wrong.start()
        assertEquals(ConnectionState.Refused("bad_code"), within { wrong.online() })
    }

    /** One per test: the chat is one group, and a test must not see another's messages. */
    private val testServer = TestServer()

    @After
    fun tearDown() {
        scope.cancel()
        testServer.close()
    }

    /** `node app/testserver/server.ts`. */
    class TestServer {
        private val process: Process
        private val output: BufferedReader
        val port: Int
        val key: ByteArray
        private val pid: String

        init {
            val dir = File("testserver").absoluteFile
            val modules = File(dir, "node_modules").toPath()
            val serverModules = File("../server/node_modules").absoluteFile
            check(serverModules.isDirectory) { "run `npm ci` in server/ first: the test server is the real gateway" }
            if (!Files.exists(modules)) Files.createSymbolicLink(modules, dir.toPath().relativize(serverModules.toPath()))
            process = ProcessBuilder("node", "server.ts").directory(dir).redirectError(ProcessBuilder.Redirect.INHERIT).start()
            output = process.inputStream.bufferedReader()
            val ready = Json.parseToJsonElement(output.readLine() ?: error("the test server did not start")).jsonObject
            port = ready["port"]!!.jsonPrimitive.content.toInt()
            key = ready["key"]!!.jsonPrimitive.content.hexToByteArray()
            pid = ready["pid"]!!.jsonPrimitive.content
        }

        fun signal(name: String) = check(ProcessBuilder("kill", "-$name", pid).start().waitFor() == 0)

        @Synchronized
        private fun command(json: String): Map<String, String> {
            process.outputStream.write("$json\n".encodeToByteArray())
            process.outputStream.flush()
            val answer = Json.parseToJsonElement(output.readLine()).jsonObject
            return answer.mapValues { it.value.jsonPrimitive.content }
        }

        /** A pairing link for someone new, parsed as the app parses the QR Code. */
        fun pair(): Pairing = parsePairingLink(command("""{"cmd":"pair"}""").getValue("link")) ?: error("not a pairing link")

        fun reply(vararg texts: String) {
            command("""{"cmd":"reply","texts":[${texts.joinToString(",") { Json.encodeToString(it) }}]}""")
        }

        fun close() {
            process.outputStream.close()
            process.waitFor()
        }
    }
}
