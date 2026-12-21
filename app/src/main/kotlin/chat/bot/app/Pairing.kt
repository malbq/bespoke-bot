package chat.bot.app

import java.net.URI
import java.net.URLDecoder
import java.util.Base64
import kotlinx.serialization.Serializable

/** Where the VM is (from the pairing QR Code), and who this device is there once paired. */
@Serializable
data class Pairing(
    val url: String,
    /** The VM's Noise public key, 32 bytes in base64url, as the QR Code carries it. */
    val key: String,
    /** The one-time code, until the VM accepts the device. */
    val code: String? = null,
    /** The name typed in the app, sent with the code. */
    val name: String? = null,
    /** This person's id in the chat, once paired. */
    val person: String? = null,
) {
    val server: Server get() = Server(url, Base64.getUrlDecoder().decode(key))
}

/**
 * The link in the QR Code of `bot pair`, also shown as text to paste: `bot://pair?v=1&url=…&key=…&code=…` (skill
 * app-protocol). Null if it is not one, or of another version.
 */
fun parsePairingLink(text: String): Pairing? {
    val uri = runCatching { URI(text.trim()) }.getOrNull() ?: return null
    if (uri.scheme != "bot" || uri.host != "pair") return null
    val params = uri.rawQuery.orEmpty().split('&').mapNotNull { part ->
        val pair = part.split('=', limit = 2)
        if (pair.size == 2) URLDecoder.decode(pair[0], Charsets.UTF_8) to URLDecoder.decode(pair[1], Charsets.UTF_8) else null
    }.toMap()
    if (params["v"] != "1") return null
    val url = params["url"]?.takeIf { it.startsWith("wss://") || it.startsWith("ws://") } ?: return null
    val key = params["key"]?.takeIf { runCatching { Base64.getUrlDecoder().decode(it) }.getOrNull()?.size == 32 } ?: return null
    val code = params["code"]?.takeIf { it.length == 8 && it.all(Char::isDigit) } ?: return null
    return Pairing(url, key, code)
}
