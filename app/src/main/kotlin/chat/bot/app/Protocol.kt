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
    /** `files`: ids of complete uploads, at most 10; with them, `text` may be empty. */
    @Serializable @SerialName("send")
    data class Send(val id: String, val text: String, val at: String, val files: List<String>? = null) : ClientMessage

    /**
     * One part of a file, up to [PART_BYTES] before base64, at most [FILE_BYTES] in all. The first part fixes `name`,
     * `mime` and `size`; the VM writes a part only where its bytes end and answers `uploaded`.
     */
    @Serializable @SerialName("upload")
    data class Upload(val id: String, val name: String, val mime: String, val size: Long, val offset: Long, val data: String) :
        ClientMessage

    /** Asks for up to [PART_BYTES] of a file in a message, from `offset`. */
    @Serializable @SerialName("download")
    data class Download(val id: String, val offset: Long) : ClientMessage

    @Serializable @SerialName("ack")
    data class Ack(val seq: Long) : ClientMessage

    @Serializable @SerialName("sync")
    data class Sync(val after: Long) : ClientMessage

    @Serializable @SerialName("instructions")
    data class Instructions(val version: Int, val text: String) : ClientMessage

    /** Changes the person's name; everyone gets the new `people`. The error `name`: invalid or someone else's. */
    @Serializable @SerialName("name")
    data class Name(val name: String) : ClientMessage

    /** Changes the bot's name, for everyone. The error `bot_name`: invalid or a person's. */
    @Serializable @SerialName("bot_name")
    data class BotName(val name: String) : ClientMessage

    /** Where a push reaches this device: its Firebase Installation ID, or null with notifications off. */
    @Serializable @SerialName("push")
    data class Push(val token: String?) : ClientMessage
}

@Serializable
sealed interface ServerMessage {
    @Serializable @SerialName("ok")
    data class Ok(val id: String, val seq: Long) : ServerMessage

    /** Everyone in the chat, the bot too (id `bot`), after the handshake and when someone joins or a name changes. */
    @Serializable @SerialName("people")
    data class People(val people: List<Person>) : ServerMessage

    /**
     * `author` is a person's id, or `bot`. Can arrive twice (a sync racing a live message): kept by `seq`. `cut`: too
     * big for a frame.
     */
    @Serializable @SerialName("msg")
    data class Msg(
        val seq: Long,
        val id: String,
        val author: String,
        val text: String,
        val ts: String,
        val cut: Boolean = false,
        val files: List<FileInfo> = emptyList(),
    ) : ServerMessage

    /** How many bytes of the upload `id` the VM holds: the next part starts there. Complete at the file's size. */
    @Serializable @SerialName("uploaded")
    data class Uploaded(val id: String, val size: Long) : ServerMessage

    /** Bytes of a file from `offset`, base64; `size`: the whole file's. */
    @Serializable @SerialName("part")
    data class Part(val id: String, val offset: Long, val size: Long, val data: String) : ServerMessage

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

/** What a push carries, sealed for this device: enough for the notification. `author`: the name. */
@Serializable
data class PushNotice(val seq: Long, val author: String, val text: String)

/** A file in a message: photo, audio or any other. */
@Serializable
data class FileInfo(val id: String, val name: String, val mime: String, val size: Long)

/** Up to this many bytes go in one `upload` or `part`, before base64. */
const val PART_BYTES = 32 * 1024

/** The biggest file the VM takes. */
const val FILE_BYTES = 25L * 1024 * 1024

/** The id stays; the name is what the person chose, and the app shows it on old messages too. */
@Serializable
data class Person(val id: String, val name: String)

@Serializable
data class PlanWindow(val minutes: Int, val percent: Double, val resetAt: String)

/** Unknown fields are ignored, so a newer VM does not break an older app. */
val protocolJson = Json { ignoreUnknownKeys = true }
