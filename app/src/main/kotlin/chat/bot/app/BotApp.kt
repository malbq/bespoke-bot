package chat.bot.app

import android.app.Application
import android.util.Log
import androidx.core.content.edit
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** The entry screen while there is no chat: waiting for the QR Code, joining, or refused by the VM. */
sealed interface Entry {
    data object Ready : Entry

    data object Joining : Entry

    /** The VM's error: `bad_code`, `name`, `version` or `try_later`. */
    data class Refused(val error: String) : Entry
}

/** Holds the chat for as long as the process lives, so turning the screen does not reconnect. */
class BotApp : Application() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pairingFile by lazy { File(filesDir, "pairing.json") }
    private val _chat = MutableStateFlow<Chat?>(null)
    private val _entry = MutableStateFlow<Entry>(Entry.Ready)

    /** Null until the VM has accepted this device. */
    val chat: StateFlow<Chat?> = _chat.asStateFlow()
    val entry: StateFlow<Entry> = _entry.asStateFlow()

    private val settings by lazy { getSharedPreferences("settings", MODE_PRIVATE) }
    private val _showUsage by lazy { MutableStateFlow(settings.getBoolean("show_usage", true)) }

    /** Whether the chat shows the usage bars under the field; a choice of this phone only. */
    val showUsage: StateFlow<Boolean> get() = _showUsage

    fun showUsage(on: Boolean) {
        _showUsage.value = on
        settings.edit { putBoolean("show_usage", on) }
    }

    override fun onCreate() {
        super.onCreate()
        val pairing = readPairing() ?: return
        if (pairing.person == null) pair(pairing) else _chat.value = open(pairing)
    }

    /** Connects with the code and the name; the chat opens when the VM accepts them. */
    fun pair(pairing: Pairing) {
        if (_chat.value != null || _entry.value == Entry.Joining) return
        _entry.value = Entry.Joining
        writePairing(pairing)
        val chat = open(pairing)
        scope.launch {
            val state = chat.connection.state.first { it is ConnectionState.Online || it is ConnectionState.Refused }
            if (state is ConnectionState.Refused) {
                pairingFile.delete()
                _entry.value = Entry.Refused(state.error)
            } else {
                _chat.value = chat
                _entry.value = Entry.Ready
            }
        }
        chat.connection.start()
    }

    private fun open(first: Pairing): Chat {
        var pairing = first
        val key = loadDeviceKey(File(filesDir, "device.key"), KeystoreSealer())
        val store = ChatStore(File(filesDir, "chat"))
        val connection = Connection(
            pairing.server,
            key,
            store,
            scope,
            hello = { pairing.code?.let { Hello(pair = it, name = pairing.name) } ?: Hello() },
            log = { Log.w("Connection", it) },
        )
        scope.launch {
            connection.state.collect { state ->
                if (state is ConnectionState.Online && (pairing.code != null || pairing.person != state.person)) {
                    pairing = pairing.copy(code = null, name = null, person = state.person)
                    writePairing(pairing)
                }
            }
        }
        // Created before the connection starts, so it hears what the VM says right after the handshake.
        return Chat(store, connection, scope) { pairing.person.orEmpty() }
    }

    private fun readPairing(): Pairing? =
        pairingFile.takeIf { it.exists() }?.let { protocolJson.decodeFromString(Pairing.serializer(), it.readText()) }

    private fun writePairing(pairing: Pairing) {
        pairingFile.writeAtomically(protocolJson.encodeToString(Pairing.serializer(), pairing).encodeToByteArray())
    }
}
