package chat.bot.app

import java.nio.file.Files
import javax.crypto.KeyGenerator
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class DeviceKeyTest {
    private val aes = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test
    fun createsOnceThenReadsTheSameKeySealed() {
        val file = Files.createTempDirectory("key").resolve("device.key").toFile()
        val sealer = AesGcmSealer { aes }
        val first = loadDeviceKey(file, sealer)
        assertEquals(32, first.size)
        assertArrayEquals(first, loadDeviceKey(file, sealer))
        // On disk only the sealed form: nonce, ciphertext and tag.
        assertEquals(12 + 32 + 16, file.length().toInt())
        assertFalse(file.readBytes().toList().windowed(32).any { it == first.toList() })
        assertEquals(32, X25519.publicOf(first).size)
    }
}
