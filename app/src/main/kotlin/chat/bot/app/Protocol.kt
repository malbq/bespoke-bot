package chat.bot.app

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

// The messages between the app and the VM. The definition that rules is server/src/protocol.ts; this mirrors it.
// Instants are ISO 8601 strings with `Z` or an offset; the VM always sends `Z`.

/**
 * Noise msg1, app → VM. `v` is always written: the VM refuses a hello without it. `pair`: the code from the QR, on the
 * first connection only. `name`: what the person typed; with `pair`, it names the new person, or renames the one the
 * code is for.
 */
@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class Hello(@EncodeDefault val v: Int = 1, val pair: String? = null, val name: String? = null)

/**
 * Noise msg2, VM → app. `person` is the person's id. With `ok` false, `error` is version, unknown_device, bad_code,
 * name (invalid or someone else's; the code still holds) or try_later.
 */
@Serializable
data class Welcome(val ok: Boolean, val person: String? = null, val device: String? = null, val error: String? = null)

@Serializable
sealed interface ClientMessage {
    @Serializable @SerialName("send")
    data class Send(val id: String, val text: String, val at: String) : ClientMessage

    @Serializable @SerialName("ack")
    data class Ack(val seq: Long) : ClientMessage

    @Serializable @SerialName("sync")
    data class Sync(val after: Long) : ClientMessage

    @Serializable @SerialName("instructions")
    data class Instructions(val version: Int, val text: String) : ClientMessage

    /** Changes the person's name; everyone gets the new `people`. The error `name`: invalid or someone else's. */
    @Serializable @SerialName("name")
    data class Name(val name: String) : ClientMessage

    @Serializable @SerialName("push")
    data class Push(val token: String?) : ClientMessage
}

@Serializable
sealed interface ServerMessage {
    @Serializable @SerialName("ok")
    data class Ok(val id: String, val seq: Long) : ServerMessage

    /** Everyone in the chat, after the handshake and when someone joins or changes name. */
    @Serializable @SerialName("people")
    data class People(val people: List<Person>) : ServerMessage

    /**
     * `author` is a person's id, or `bot`. Can arrive twice (a sync racing a live message): kept by `seq`. `cut`: too
     * big for a frame.
     */
    @Serializable @SerialName("msg")
    data class Msg(val seq: Long, val id: String, val author: String, val text: String, val ts: String, val cut: Boolean = false) :
        ServerMessage

    @Serializable @SerialName("synced")
    data class Synced(val seq: Long, val more: Boolean) : ServerMessage

    @Serializable @SerialName("answering")
    data class Answering(val on: Boolean) : ServerMessage

    /** `person`: who wrote them, a person's id or `bot`. */
    @Serializable @SerialName("instructions")
    data class Instructions(val version: Int, val text: String, val person: String, val at: String) : ServerMessage

    @Serializable @SerialName("plan")
    data class Plan(val at: String, val name: String?, val windows: List<PlanWindow>) : ServerMessage

    @Serializable @SerialName("error")
    data class Error(val id: String? = null, val error: String) : ServerMessage
}

/** The id stays; the name is what the person chose, and the app shows it on old messages too. */
@Serializable
data class Person(val id: String, val name: String)

@Serializable
data class PlanWindow(val minutes: Int, val percent: Double, val resetAt: String)

/** Unknown fields are ignored, so a newer VM does not break an older app. */
val protocolJson = Json { ignoreUnknownKeys = true }
