package chat.bot.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The link from the QR Code of `bot pair`; the end-to-end case, with the VM's own link, is in ConnectionTest. */
class PairingTest {
    private val key = "A".repeat(43) // 32 zero bytes in base64url, without `=`

    @Test
    fun readsTheLink() {
        val pairing = parsePairingLink(" bot://pair?v=1&url=wss%3A%2F%2Fchat.example.org%2Fws&key=$key&code=12345678\n")
        assertEquals(Pairing("wss://chat.example.org/ws", key, "12345678"), pairing)
        assertEquals(32, pairing!!.server.publicKey.size)
    }

    @Test
    fun refusesWhatIsNotALinkOfThisVersion() {
        val good = "url=wss%3A%2F%2Fchat.example.org&key=$key&code=12345678"
        assertNull(parsePairingLink("bot://pair?v=2&$good"))
        assertNull(parsePairingLink("https://pair?v=1&$good"))
        assertNull(parsePairingLink("bot://pair?v=1&url=https%3A%2F%2Fchat.example.org&key=$key&code=12345678"))
        assertNull(parsePairingLink("bot://pair?v=1&url=wss%3A%2F%2Fchat.example.org&key=AAAA&code=12345678"))
        assertNull(parsePairingLink("bot://pair?v=1&url=wss%3A%2F%2Fchat.example.org&key=$key&code=1234"))
        assertNull(parsePairingLink("bot://pair?v=1&$good".dropLast(8)))
        assertNull(parsePairingLink("bot://pair?v=1&$good&name=%zz"))
        assertNull(parsePairingLink("bot://pair"))
        assertNull(parsePairingLink("comprar pão"))
        assertNull(parsePairingLink(""))
    }
}
