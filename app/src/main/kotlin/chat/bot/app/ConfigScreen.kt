package chat.bot.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.Instant
import kotlinx.coroutines.launch

private const val INSTRUCTIONS_CHARS = 8000

/** One screen for everything: the person's name and the bot's, the subscription's usage, and the group's instructions to the bot. */
@Composable
fun ConfigScreen(chat: Chat, showUsage: Boolean, onShowUsage: (Boolean) -> Unit, onBack: () -> Unit) {
    val p = LocalPalette.current
    val state by chat.connection.state.collectAsState()
    val online = state is ConnectionState.Online
    BackHandler(onBack = onBack)
    Column(Modifier.fillMaxSize().background(p.bg).imePadding()) {
        ScreenBar("Configurações", leading = { IconAction(Icons.BACK, "Voltar", onClick = onBack) })
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).navigationBarsPadding().padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(26.dp),
        ) {
            val people by chat.store.people.collectAsState()
            NameSection(chat, "Seu nome", people[chat.me()].orEmpty(), "É como o grupo e o bot chamam você.", refusal = "name", save = chat::rename)
            NameSection(chat, "Nome do bot", people.nameOf("bot"), "Vale para o grupo todo.", refusal = "bot_name", save = chat::renameBot)
            UsageSection(chat, showUsage, onShowUsage)
            InstructionsSection(chat, online)
        }
    }
}

@Composable
private fun Section(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, color = LocalPalette.current.ink, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        content()
    }
}

/** A name to change, saved from the keyboard. [refusal]: the VM's error for one it does not take. */
@Composable
private fun NameSection(chat: Chat, title: String, current: String, hint: String, refusal: String, save: suspend (String) -> Boolean) {
    val p = LocalPalette.current
    var name by rememberSaveable(current) { mutableStateOf(current) }
    var problem by remember(current) { mutableStateOf<String?>(null) }
    val focus = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    LaunchedEffect(current) { chat.notices.collect { if (it == refusal) problem = "Esse nome não serve ou já é de alguém do grupo." } }
    Section(title) {
        BoxField(
            name,
            {
                name = it
                problem = null
            },
            title,
            keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
            actions = KeyboardActions(onDone = {
                focus.clearFocus()
                if (name.isNotBlank() && name.trim() != current) {
                    scope.launch { if (!save(name.trim())) problem = "Não foi salvo: sem conexão." }
                }
            }),
        )
        Text(problem ?: hint, color = if (problem != null) p.errInk else p.muted, fontSize = 12.sp)
    }
}

@Composable
private fun UsageSection(chat: Chat, showUsage: Boolean, onShowUsage: (Boolean) -> Unit) {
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
                .clickable(role = Role.Switch) { onShowUsage(!showUsage) }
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
 * The text the bot reads with every message. Saved from the version it was opened at: when two people save at
 * once the bot joins both and saves the result as its own; only when it cannot does the VM say `conflict`, and
 * then the screen shows the current text to edit again.
 */
@Composable
private fun InstructionsSection(chat: Chat, online: Boolean) {
    val p = LocalPalette.current
    val people by chat.store.people.collectAsState()
    val saved by chat.instructions.collectAsState()
    val savedText = saved?.text.orEmpty()
    var base by rememberSaveable { mutableIntStateOf(saved?.version ?: 0) }
    var baseText by rememberSaveable { mutableStateOf(savedText) }
    var draft by rememberSaveable { mutableStateOf(savedText) }
    var saving by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf<Pair<String, Boolean>?>(null) }
    val focus = LocalFocusManager.current

    // A new version replaces the text on the screen unless the person is editing it.
    LaunchedEffect(saved) {
        val now = saved ?: return@LaunchedEffect
        val wasSaving = saving
        if (wasSaving || draft == baseText) {
            base = now.version
            baseText = now.text
            draft = now.text
        }
        if (wasSaving) {
            saving = false
            status = if (now.person == chat.me()) "Salvo." to false else "O bot juntou com outra edição feita ao mesmo tempo." to false
        }
    }
    LaunchedEffect(Unit) {
        chat.notices.collect {
            when (it) {
                "conflict" -> {
                    saving = false
                    saved?.let { now ->
                        base = now.version
                        baseText = now.text
                    }
                    status = "Alguém mudou as instruções ao mesmo tempo e o bot não conseguiu juntar. Veja a versão atual e salve de novo." to true
                    draft = saved?.text.orEmpty()
                }
                "instructions" -> {
                    saving = false
                    status = "As instruções não foram aceitas: no máximo $INSTRUCTIONS_CHARS caracteres." to true
                }
                "offline" -> {
                    saving = false
                    status = "Sem conexão. Tente de novo quando voltar." to true
                }
            }
        }
    }

    Section("Instruções do grupo") {
        Text(
            saved?.let { "v${it.version} · ${people.nameOf(it.person)} · ${spoken(it.at)}" }
                ?: "Ninguém escreveu ainda. O bot lê este texto em toda mensagem.",
            color = p.muted,
            fontSize = 12.sp,
        )
        BoxField(
            draft,
            {
                draft = it.take(INSTRUCTIONS_CHARS)
                status = null
            },
            "Instruções do grupo",
            Modifier.heightIn(min = 160.dp),
            singleLine = false,
            fontSize = 14,
            keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("${draft.length} / $INSTRUCTIONS_CHARS", Modifier.weight(1f), color = p.muted, fontSize = 12.sp)
            val canSave = online && !saving && draft != baseText
            GoButton(Modifier.width(110.dp).height(40.dp), enabled = canSave, onClick = {
                focus.clearFocus()
                saving = true
                status = null
                chat.saveInstructions(base, draft)
            }) { GoText(if (saving) "Salvando…" else "Salvar") }
        }
        Status(status?.first, if (status?.second == true) p.errInk else p.muted)
    }
}
