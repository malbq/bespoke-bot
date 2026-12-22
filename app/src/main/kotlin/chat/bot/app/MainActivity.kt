package chat.bot.app

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue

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
                    else ->
                        if (config) {
                            ConfigScreen(current, showUsage, app::showUsage) { config = false }
                        } else {
                            ChatScreen(current, showUsage) { config = true }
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
        app.chat.value?.connection?.start()
    }

    override fun onStop() {
        super.onStop()
        app.chat.value?.connection?.stop()
    }

    /**
     * A debug build also takes the pairing link and the name from the intent, for tests driven by adb:
     * `adb shell am start -n chat.bot.app.dev/chat.bot.app.MainActivity --es link 'bot://pair?…' --es name Ana`.
     */
    private fun debugPairing(intent: Intent) {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return
        val pairing = parsePairingLink(intent.getStringExtra("link") ?: return) ?: return
        app.pair(pairing.copy(name = intent.getStringExtra("name")))
    }
}
