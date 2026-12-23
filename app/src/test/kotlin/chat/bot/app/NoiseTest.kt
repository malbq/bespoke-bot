package chat.bot.app

import java.io.File
import javax.crypto.BadPaddingException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** The same cacophony vectors the server passes (server/test/noise.test.ts), so both sides agree byte for byte. */
class NoiseTest {
    private fun vector(file: String): JsonObject = Json.parseToJsonElement(File("../server/test/fixtures/$file").readText())
        .jsonObject["vectors"]!!.jsonArray.single().jsonObject

    private fun JsonObject.hex(key: String) = this[key]!!.jsonPrimitive.content.hexToByteArray()

    @Test
    fun cacophonyVector() {
        val vector = vector("cacophony-ik-sha256.json")
        assertEquals(PROTOCOL_NAME, vector["protocol_name"]!!.jsonPrimitive.content)
        val messages = vector["messages"]!!.jsonArray.map {
            it.jsonObject["payload"]!!.jsonPrimitive.content.hexToByteArray() to
                it.jsonObject["ciphertext"]!!.jsonPrimitive.content.hexToByteArray()
        }
        val initiator = with(vector) {
            Initiator(hex("init_static"), hex("init_remote_static"), hex("init_prologue"), hex("init_ephemeral"))
        }

        val (payload1, cipher1) = messages[0]
        assertEquals(cipher1.toHexString(), initiator.writeMessage(payload1).toHexString())
        val (payload2, cipher2) = messages[1]
        val (welcome, transport) = initiator.readMessage(cipher2)
        assertEquals(payload2.toHexString(), welcome.toHexString())
        assertEquals(vector["handshake_hash"]!!.jsonPrimitive.content, transport.handshakeHash.toHexString())

        // After the handshake the vector alternates: initiator, responder, initiator...
        messages.drop(2).forEachIndexed { i, (payload, cipher) ->
            if (i % 2 == 0) {
                assertEquals(cipher.toHexString(), transport.encrypt(payload).toHexString())
            } else {
                assertEquals(payload.toHexString(), transport.decrypt(cipher).toHexString())
            }
        }
    }

    @Test
    fun cacophonyVectorOfAPush() {
        val vector = vector("cacophony-k-sha256.json")
        val message = vector["messages"]!!.jsonArray.first().jsonObject
        val from = vector.hex("resp_remote_static")
        val open = { from: ByteArray -> unseal(from, vector.hex("resp_static"), message.hex("ciphertext"), vector.hex("resp_prologue")) }
        assertEquals(message["payload"]!!.jsonPrimitive.content, open(from).toHexString())
        // From anyone else, it does not open.
        assertThrows(BadPaddingException::class.java) { open(X25519.publicOf(X25519.generatePrivate())) }
    }
}
