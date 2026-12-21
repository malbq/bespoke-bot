package chat.bot.app

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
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

    @Test
    fun peopleDecode() {
        val people = protocolJson.decodeFromString(
            ServerMessage.serializer(),
            """{"type":"people","people":[{"id":"1","name":"Ana"},{"id":"2","name":"Bia"}]}""",
        )
        assertEquals(ServerMessage.People(listOf(Person("1", "Ana"), Person("2", "Bia"))), people)
    }
}
