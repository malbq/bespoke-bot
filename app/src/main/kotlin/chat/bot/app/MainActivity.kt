package chat.bot.app

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.core.app.NotificationManagerCompat

/** The settings come over the chat from the side of the gear and leave the same way. */
private val EASE_SHEET = CubicBezierEasing(0.32f, 0.72f, 0f, 1f)

class MainActivity : ComponentActivity() {
    private val app get() = application as BotApp

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        debugPairing(intent)
        setContent {
            BotTheme {
                val chat by app.chat.collectAsState()
                val entry by app.entry.collectAsState()
                val showUsage by app.showUsage.collectAsState()
                var config by rememberSaveable { mutableStateOf(false) }
                when (val current = chat) {
                    null -> EntryScreen(entry, app::pair)
                    else -> {
                        // In the chat, where it is clear what the notifications are of.
                        val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { app.refreshCanNotify() }
                        LaunchedEffect(Unit) {
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && app.mayAskToNotify()) {
                                ask.launch(Manifest.permission.POST_NOTIFICATIONS)
                            }
                        }
                        val focus = LocalFocusManager.current
                        // The chat stays as it was under the settings: the draft, the place in it, and no time to draw it again.
                        Box(if (config) Modifier.clearAndSetSemantics {} else Modifier) {
                            ChatScreen(current, showUsage) {
                                focus.clearFocus()
                                config = true
                            }
                        }
                        AnimatedVisibility(
                            config,
                            // Touches stop here, not in the chat below.
                            Modifier.pointerInput(Unit) {},
                            enter = slideInHorizontally(tween(300, easing = EASE_SHEET)) { it },
                            exit = slideOutHorizontally(tween(250, easing = EASE_SHEET)) { it },
                        ) { ConfigScreen(current, showUsage, app::showUsage) { config = false } }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        debugPairing(intent)
    }

    override fun onStart() {
        super.onStart()
        app.refreshCanNotify()
        // Opening the app is reading them.
        NotificationManagerCompat.from(this).cancelAll()
        app.chat.value?.connection?.start()
    }

    override fun onStop() {
        super.onStop()
        app.chat.value?.connection?.stop()
    }

    /**
     * The development app also takes the pairing link and the name from the intent, for tests driven by adb:
     * `adb shell am start -n dev.malbq.bot.dev/chat.bot.app.MainActivity --es link 'bot://pair?…' --es name Ana`.
     */
    private fun debugPairing(intent: Intent) {
        if (!packageName.endsWith(".dev")) return
        val pairing = parsePairingLink(intent.getStringExtra("link") ?: return) ?: return
        app.pair(pairing.copy(name = intent.getStringExtra("name")))
    }
}
