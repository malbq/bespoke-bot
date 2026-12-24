package chat.bot.app

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import java.time.Instant

private const val INSTRUCTIONS_CHARS = 8000
private const val NAME_CHARS = 32

/**
 * One screen for everything: the person's name and the bot's, the subscription's usage, and the group's instructions
 * to the bot. What changes is saved by itself and shows at once in the whole app. Without a connection, nothing changes.
 */
@Composable
fun ConfigScreen(chat: Chat, showUsage: Boolean, onShowUsage: (Boolean) -> Unit, onBack: () -> Unit) {
    val p = LocalPalette.current
    val state by chat.connection.state.collectAsState()
    val people by chat.people.collectAsState()
    val toasts = rememberToasts(chat)
    val focus = LocalFocusManager.current
    val note = note(state)
    val enabled = note == null
    // Leaving a field saves it, before the chat shows.
    val leave = {
        focus.clearFocus()
        onBack()
    }
    BackHandler(onBack = leave)
    Scaffold(
        Modifier.imePadding(),
        topBar = { ScreenBar("Configurações", leading = { IconAction(Icons.BACK, "Voltar", onClick = leave) }) },
        snackbarHost = {
            Column(Modifier.navigationBarsPadding()) {
                SnackbarHost(toasts) { Toast(it.visuals.message) }
                AnimatedVisibility(note != null, enter = fadeIn(tween(ENTER_MS, easing = EASE_OUT)), exit = fadeOut(tween(EXIT_MS, easing = EASE_OUT))) {
                    // While it goes, it still says what it said.
                    val said = remember { note.orEmpty() }
                    Box(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) { Toast("$said. Não dá para mudar nada agora.") }
                }
            }
        },
        containerColor = p.bg,
        contentWindowInsets = WindowInsets(0),
    ) { around ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(around)
                .pointerInput(Unit) { detectTapGestures { focus.clearFocus() } }
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                // Room at the end for the toast.
                .padding(start = 18.dp, end = 18.dp, top = 18.dp, bottom = 64.dp),
            verticalArrangement = Arrangement.spacedBy(26.dp),
        ) {
            val me = chat.me()
            NameSection("Seu nome", people[me].orEmpty(), "É como o grupo e o bot chamam você.", enabled) { chat.rename(me, it) }
            NameSection("Nome do bot", people.nameOf("bot"), "Vale para o grupo todo.", enabled) { chat.rename("bot", it) }
            UsageSection(chat, showUsage, enabled, onShowUsage)
            InstructionsSection(chat, people, enabled)
        }
    }
}

/**
 * A field that saves by itself, once the person is done: on leaving it, the screen or the app, not at each letter, since
 * everyone gets what is saved. [clean] gives the text to save, or null for one that is not worth it: then the old one is
 * back. [onStart]: the person began to edit.
 */
@Composable
private fun AutoField(
    value: String,
    description: String,
    enabled: Boolean,
    max: Int,
    clean: (String) -> String?,
    onSave: (String) -> Unit,
    modifier: Modifier = Modifier,
    singleLine: Boolean = true,
    fontSize: Int = 16,
    keyboard: KeyboardOptions,
    onStart: () -> Unit = {},
    onLength: (Int) -> Unit = {},
) {
    var draft by remember { mutableStateOf(value) }
    var start by remember { mutableStateOf<String?>(null) }
    val focus = LocalFocusManager.current
    LaunchedEffect(value) { if (start == null) draft = value }
    LaunchedEffect(draft) { onLength(draft.length) }
    val finish = {
        val before = start
        start = null
        if (before != null) {
            // Untouched, it takes what someone else may have saved meanwhile.
            val text = if (draft == before) null else clean(draft)
            draft = text ?: value
            if (text != null) onSave(text)
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        finish()
        focus.clearFocus()
    }
    BoxField(
        draft,
        { draft = it.take(max) },
        description,
        modifier.onFocusChanged {
            if (!it.isFocused) {
                finish()
            } else if (start == null) {
                start = draft
                onStart()
            }
        },
        singleLine = singleLine,
        enabled = enabled,
        fontSize = fontSize,
        keyboard = keyboard,
        actions = KeyboardActions(onDone = { focus.clearFocus() }),
    )
}

@Composable
private fun Section(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, color = LocalPalette.current.ink, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        content()
    }
}

@Composable
private fun NameSection(title: String, name: String, hint: String, enabled: Boolean, onSave: (String) -> Unit) {
    Section(title) {
        AutoField(
            name,
            title,
            enabled,
            NAME_CHARS,
            // As the VM keeps it.
            clean = { it.trim().replace(Regex("\\s+"), " ").ifEmpty { null } },
            onSave,
            keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
        )
        Text(hint, color = LocalPalette.current.muted, fontSize = 12.sp)
    }
}

@Composable
private fun UsageSection(chat: Chat, showUsage: Boolean, enabled: Boolean, onShowUsage: (Boolean) -> Unit) {
    val p = LocalPalette.current
    val plan by chat.plan.collectAsState()
    Section("Uso da assinatura") {
        val shown = plan
        if (shown == null) {
            Text("O bot ainda não mandou o uso.", color = p.muted, fontSize = 13.sp)
        } else {
            val now = Instant.now()
            for (w in shown.windows.sortedBy { it.minutes }) {
                val stale = Instant.parse(w.resetAt).isBefore(now)
                val five = w.minutes <= 300
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(verticalAlignment = Alignment.Bottom) {
                        Text(if (five) "5 horas" else "7 dias", Modifier.weight(1f), color = p.ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                        Text("${w.percent.toInt()}%", color = p.ink, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Box(Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(2.dp)).background(p.track)) {
                        Box(
                            Modifier
                                .fillMaxWidth((w.percent / 100).toFloat().coerceIn(0f, 1f))
                                .height(8.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(if (stale) p.stale else if (five) p.fiveHours else p.sevenDays),
                        )
                    }
                    Text(
                        if (stale) "já renovou ${spoken(w.resetAt)}" else "renova ${spoken(w.resetAt)}",
                        color = if (stale) p.warnInk else p.muted,
                        fontSize = 12.sp,
                    )
                }
            }
            Text(listOfNotNull(shown.name, "medido ${spoken(shown.at)}").joinToString(" · "), color = p.muted, fontSize = 12.sp)
        }
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(4.dp))
                .alpha(if (enabled) 1f else 0.5f)
                .clickable(enabled = enabled, role = Role.Switch) { onShowUsage(!showUsage) }
                .semantics(mergeDescendants = true) { stateDescription = if (showUsage) "ligado" else "desligado" }
                .padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Mostrar uso no chat", Modifier.weight(1f), color = p.ink, fontSize = 14.sp)
            Switch(showUsage)
        }
    }
}

/** A plain switch, drawn to match the palette. */
@Composable
private fun Switch(on: Boolean) {
    val p = LocalPalette.current
    Box(
        Modifier.width(42.dp).height(24.dp).clip(RoundedCornerShape(12.dp)).background(if (on) p.go else SolidColor(p.track)),
        contentAlignment = Alignment.CenterStart,
    ) {
        Box(
            Modifier
                .offset(x = if (on) 20.dp else 2.dp)
                .size(20.dp)
                .clip(CircleShape)
                .background(if (on) p.onGo else p.muted)
                .border(1.dp, p.fieldEdge, CircleShape),
        )
    }
}

/**
 * The text the bot reads with every message. Saved from the version it was opened at: when two people edit at once, the
 * bot joins both and saves the result as its own; only when it cannot does the VM say `conflict`.
 */
@Composable
private fun InstructionsSection(chat: Chat, people: Map<String, String>, enabled: Boolean) {
    val p = LocalPalette.current
    val saved by chat.instructions.collectAsState()
    val text by chat.instructionsText.collectAsState()
    var base by remember { mutableIntStateOf(0) }
    var length by remember { mutableIntStateOf(text.length) }
    Section("Instruções do grupo") {
        Text(
            saved?.let { "v${it.version} · ${people.nameOf(it.person)} · ${spoken(it.at)}" }
                ?: "Ninguém escreveu ainda. O bot lê este texto em toda mensagem.",
            color = p.muted,
            fontSize = 12.sp,
        )
        AutoField(
            text,
            "Instruções do grupo",
            enabled,
            INSTRUCTIONS_CHARS,
            clean = { it.trim() },
            onSave = { chat.saveInstructions(base, it) },
            Modifier.heightIn(min = 160.dp),
            singleLine = false,
            fontSize = 14,
            keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            onStart = { base = saved?.version ?: 0 },
            onLength = { length = it },
        )
        Text("$length / $INSTRUCTIONS_CHARS", color = p.muted, fontSize = 12.sp)
    }
}
