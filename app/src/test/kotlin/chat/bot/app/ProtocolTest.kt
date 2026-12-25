package chat.bot.app

import java.io.File
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.elementDescriptors
import kotlinx.serialization.descriptors.elementNames
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class ProtocolTest {
    private fun json(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

    @Test
    fun clientMessagesCarryType() {
        val send: ClientMessage = ClientMessage.Send("a1", "oi", "2026-12-19T22:30:15-03:00")
        assertEquals(
            json("""{"type":"send","id":"a1","text":"oi","at":"2026-12-19T22:30:15-03:00"}"""),
            json(protocolJson.encodeToString(ClientMessage.serializer(), send)),
        )
        assertEquals(
            json("""{"type":"push","token":null}"""),
            json(protocolJson.encodeToString(ClientMessage.serializer(), ClientMessage.Push(null))),
        )
        assertEquals(
            json("""{"type":"name","name":"Ana Paula"}"""),
            json(protocolJson.encodeToString(ClientMessage.serializer(), ClientMessage.Name("Ana Paula"))),
        )
    }

    @Test
    fun helloAlwaysCarriesTheVersion() {
        assertEquals(json("""{"v":1}"""), json(protocolJson.encodeToString(Hello.serializer(), Hello())))
        assertEquals(
            json("""{"v":1,"pair":"12345678","name":"Ana"}"""),
            json(protocolJson.encodeToString(Hello.serializer(), Hello(pair = "12345678", name = "Ana"))),
        )
    }

    @Test
    fun serverMessagesDecode() {
        val msg = protocolJson.decodeFromString(
            ServerMessage.serializer(),
            """{"type":"msg","seq":7,"id":"bot:x","author":"bot","text":"olá","ts":"2026-12-20T01:30:15.123Z","extra":1}""",
        )
        assertEquals(ServerMessage.Msg(7, "bot:x", "bot", "olá", "2026-12-20T01:30:15.123Z"), msg)
        val plan = protocolJson.decodeFromString(
            ServerMessage.serializer(),
            """{"type":"plan","at":"2026-12-20T01:30:15.123Z","name":null,"windows":[{"minutes":300,"percent":12,"resetAt":"2026-12-20T05:00:00.000Z"}]}""",
        )
        assertEquals(12.0, (plan as ServerMessage.Plan).windows.single().percent, 0.0)
    }

    /** The connection skips these: a newer VM may send them. */
    @Test
    fun aTypeThisAppDoesNotKnowIsAnErrorOfItsOwn() {
        assertThrows(SerializationException::class.java) {
            protocolJson.decodeFromString(ServerMessage.serializer(), """{"type":"holograma","x":1}""")
        }
    }

    /** server/src/protocol.ts is the definition: each message there is here, with the same fields, and none is left over. */
    @Test
    fun mirrorsTheServersDefinition() {
        assertEquals(defined("ClientMessage"), mirrored(ClientMessage.serializer().descriptor))
        assertEquals(defined("ServerMessage"), mirrored(ServerMessage.serializer().descriptor))
    }

    /** By message, its fields and whether each may be missing. */
    private fun defined(name: String): Map<String, Map<String, Boolean>> {
        val source = File("../server/src/protocol.ts").readText()
            .replace(Regex("""/\*\*.*?\*/""", RegexOption.DOT_MATCHES_ALL), "")
            .substringAfter("export type $name =").substringBefore(";\n\n")
            .replace(Regex("""\{[^{}]*\}\[\]"""), "list")
        return Regex("""\{([^{}]*)\}""").findAll(source).associate { message ->
            val fields = Regex("""(\w+)(\??):""").findAll(message.value).associate { it.groupValues[1] to (it.groupValues[2] == "?") }
            Regex("""type: "(\w+)"""").find(message.value)!!.groupValues[1] to fields - "type"
        }
    }

    @OptIn(ExperimentalSerializationApi::class)
    private fun mirrored(messages: SerialDescriptor): Map<String, Map<String, Boolean>> =
        messages.getElementDescriptor(messages.getElementIndex("value")).let { all ->
            all.elementNames.zip(all.elementDescriptors).associate { (type, message) ->
                type to message.elementNames.withIndex().associate { (i, field) -> field to message.isElementOptional(i) }
            }
        }
}
