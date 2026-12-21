package chat.bot.app

import java.io.File

/** Writes through a temporary file and a rename: a crash leaves the old content or the new, never half of it. */
fun File.writeAtomically(bytes: ByteArray) {
    val temp = File("$path.tmp")
    temp.writeBytes(bytes)
    check(temp.renameTo(this)) { "could not write $this" }
}
