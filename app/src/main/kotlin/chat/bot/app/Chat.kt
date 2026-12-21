package chat.bot.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * The chat as the screen sees it: what is kept on the phone, the connection, and what the VM says besides messages.
 * A message is written to the [store] first and sent when the connection is up, again after each reconnect until
 * the VM confirms it: the VM keeps one message per `id`.
 */
class Chat(val store: ChatStore, val connection: Connection, private val scope: CoroutineScope, val me: () -> String) {
    private val _answering = MutableStateFlow(false)
    val answering: StateFlow<Boolean> = _answering.asStateFlow()

    private val _plan = MutableStateFlow<ServerMessage.Plan?>(null)

    /** The subscription's usage windows, as the VM last sent them. */
    val plan: StateFlow<ServerMessage.Plan?> = _plan.asStateFlow()

    init {
        scope.launch {
            connection.state.collect { if (it is ConnectionState.Online) resend() }
        }
        scope.launch {
            connection.events.collect { event ->
                when (event) {
                    is ServerMessage.Answering -> _answering.value = event.on
                    is ServerMessage.Plan -> _plan.value = event
                    is ServerMessage.People -> store.setPeople(event.people)
                    is ServerMessage.Error -> event.id?.let { store.refuse(it, event.error) }
                    else -> {}
                }
            }
        }
    }

    fun send(text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        scope.launch {
            val item = store.write(me(), trimmed)
            connection.send(ClientMessage.Send(item.id, item.text, item.at))
        }
    }

    private suspend fun resend() {
        for (item in store.unconfirmed()) {
            if (!connection.send(ClientMessage.Send(item.id, item.text, item.at))) return
        }
    }
}
