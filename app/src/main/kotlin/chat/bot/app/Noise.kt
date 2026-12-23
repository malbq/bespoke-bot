package chat.bot.app

import com.southernstorm.noise.protocol.CipherState
import com.southernstorm.noise.protocol.HandshakeState

/** The protocol the gateway speaks (server/src/noise.ts). */
const val PROTOCOL_NAME = "Noise_IK_25519_ChaChaPoly_SHA256"

/** What seals a push: one message, without a handshake, between keys that know each other. */
private const val SEAL_NAME = "Noise_K_25519_ChaChaPoly_SHA256"

/** Largest Noise message, and the gateway's WebSocket frame limit. */
const val MAX_MESSAGE = 65535

private const val TAG_LENGTH = 16

/**
 * The app's side of Noise IK: it knows the VM's public key beforehand and sends its own static key in the first
 * message. `ephemeral` is only for test vectors; in use a fresh one is generated.
 */
class Initiator(
    localPrivate: ByteArray,
    remotePublic: ByteArray,
    prologue: ByteArray = ByteArray(0),
    ephemeral: ByteArray? = null,
) {
    private val hs = HandshakeState(PROTOCOL_NAME, HandshakeState.INITIATOR)

    init {
        hs.localKeyPair.setPrivateKey(localPrivate, 0)
        hs.remotePublicKey.setPublicKey(remotePublic, 0)
        hs.setPrologue(prologue, 0, prologue.size)
        ephemeral?.let { hs.fixedEphemeralKey.setPrivateKey(it, 0) }
        hs.start()
    }

    /** msg1, carrying `payload` (the JSON hello). */
    fun writeMessage(payload: ByteArray): ByteArray {
        check(hs.action == HandshakeState.WRITE_MESSAGE)
        val out = ByteArray(MAX_MESSAGE)
        val n = hs.writeMessage(out, 0, payload, 0, payload.size)
        return out.copyOf(n)
    }

    /** msg2: returns its payload (the JSON welcome) and the transport for everything after. */
    fun readMessage(message: ByteArray): Pair<ByteArray, Transport> {
        check(hs.action == HandshakeState.READ_MESSAGE)
        val out = ByteArray(message.size)
        val n = hs.readMessage(message, 0, message.size, out, 0)
        check(hs.action == HandshakeState.SPLIT)
        val hash = hs.handshakeHash.copyOf() // the live array, wiped by destroy()
        val pair = hs.split()
        hs.destroy()
        return out.copyOf(n) to Transport(pair.sender, pair.receiver, hash)
    }
}

/** The two cipher states after the handshake. Not thread-safe: one sender and one receiver at a time. */
class Transport(private val send: CipherState, private val receive: CipherState, val handshakeHash: ByteArray) {
    fun encrypt(plaintext: ByteArray): ByteArray {
        require(plaintext.size + TAG_LENGTH <= MAX_MESSAGE) { "message too long" }
        val out = ByteArray(plaintext.size + TAG_LENGTH)
        val n = send.encryptWithAd(null, plaintext, 0, out, 0, plaintext.size)
        return out.copyOf(n)
    }

    /** Throws [javax.crypto.BadPaddingException] if the message was tampered with or is out of order. */
    fun decrypt(ciphertext: ByteArray): ByteArray {
        val out = ByteArray(ciphertext.size)
        val n = receive.decryptWithAd(null, ciphertext, 0, out, 0, ciphertext.size)
        return out.copyOf(n)
    }
}

/** Opens what the owner of [from] sealed for this device. Throws if it was not them, or not for us. */
fun unseal(from: ByteArray, localPrivate: ByteArray, message: ByteArray, prologue: ByteArray = ByteArray(0)): ByteArray {
    val hs = HandshakeState(SEAL_NAME, HandshakeState.RESPONDER)
    try {
        hs.localKeyPair.setPrivateKey(localPrivate, 0)
        hs.remotePublicKey.setPublicKey(from, 0)
        hs.setPrologue(prologue, 0, prologue.size)
        hs.start()
        val out = ByteArray(message.size)
        return out.copyOf(hs.readMessage(message, 0, message.size, out, 0))
    } finally {
        hs.destroy()
    }
}
