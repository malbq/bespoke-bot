package chat.bot.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.Base64
import kotlinx.coroutines.runBlocking

private const val CHANNEL = "messages"

/**
 * What Firebase hands to the app, also with it closed. The app has no connection while it is not on the screen, so this
 * is the only source of notifications. The message itself comes by `sync` when the person opens the app.
 */
@SuppressLint("MissingFirebaseInstanceTokenRefresh") // onRegistered took its place; lint does not know it yet
class PushService : FirebaseMessagingService() {
    private val app get() = application as BotApp

    /** On the first start, and whenever the address changes. */
    override fun onRegistered(installationId: String) = app.pushAddress(installationId)

    override fun onMessageReceived(message: RemoteMessage) {
        val notice = try {
            app.openNotice(message.data["m"] ?: return)
        } catch (e: Exception) {
            // Not from the VM this device is paired with: from before pairing again, for instance.
            Log.w("Push", "not opened: $e")
            return
        }
        // The VM pushes what the app did not confirm in time; it may have arrived meanwhile.
        val chat = app.chat.value ?: return
        if (runBlocking { chat.store.lastSeq() } >= notice.seq) return
        // The notice has only the author's name; no person can have the bot's.
        val fromBot = notice.author == chat.people.value.nameOf("bot")
        notify(this, if (fromBot) notice.copy(text = plain(notice.text)) else notice, message.sentTime)
    }
}

/** Opens a push: only this device can, and only the VM can have written it. */
fun openNotice(server: ByteArray, deviceKey: ByteArray, sealed: String): PushNotice = protocolJson.decodeFromString(
    PushNotice.serializer(),
    unseal(server, deviceKey, Base64.getDecoder().decode(sealed)).decodeToString(),
)

fun createChannel(context: Context) {
    val channel = NotificationChannel(CHANNEL, "Mensagens", NotificationManager.IMPORTANCE_HIGH)
    context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
}

fun canNotify(context: Context) = NotificationManagerCompat.from(context).areNotificationsEnabled()

/** One for each message: the same `seq` again replaces its own. */
private fun notify(context: Context, notice: PushNotice, at: Long) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
        return
    }
    val open = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val notification = NotificationCompat.Builder(context, CHANNEL)
        .setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(notice.author)
        .setContentText(notice.text)
        .setStyle(NotificationCompat.BigTextStyle().bigText(notice.text))
        .setWhen(at)
        .setShowWhen(true)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
        .setAutoCancel(true)
        .build()
    NotificationManagerCompat.from(context).notify(notice.seq.toInt(), notification)
}
