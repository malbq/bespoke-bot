package chat.bot.app

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Path
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val PT = Locale.forLanguageTag("pt-BR")
private val HOUR = DateTimeFormatter.ofPattern("HH:mm", PT)
private val DAY = DateTimeFormatter.ofPattern("d 'de' MMMM", PT)
private val DAY_YEAR = DateTimeFormatter.ofPattern("d 'de' MMMM 'de' yyyy", PT)

/** Local time is the screen's job: the VM and the store speak ISO 8601 with an offset. */
private fun local(at: String) = OffsetDateTime.parse(at).atZoneSameInstant(ZoneId.systemDefault())

private fun dayLabel(day: LocalDate, today: LocalDate): String = when {
    day == today -> "Hoje"
    day == today.minusDays(1) -> "Ontem"
    day.year == today.year -> day.format(DAY)
    else -> day.format(DAY_YEAR)
}

private val ERRORS = mapOf(
    "text" to "Não enviada: a mensagem é longa demais.",
    "at" to "Não enviada: a hora do aparelho está estranha.",
    "id" to "Não enviada.",
)

@Composable
fun ChatScreen(chat: Chat) {
    val p = LocalPalette.current
    val items by chat.store.items.collectAsState()
    val state by chat.connection.state.collectAsState()
    val answering by chat.answering.collectAsState()
    val plan by chat.plan.collectAsState()
    val people by chat.store.people.collectAsState()
    // Who this device is, kept from the pairing: offline too.
    val me = (state as? ConnectionState.Online)?.person ?: chat.me()

    Column(Modifier.fillMaxSize().background(p.bg).imePadding()) {
        TopBar(state)
        val today = LocalDate.now()
        val rows = remember(items, today) { rows(items, today) }
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            reverseLayout = true,
            verticalArrangement = Arrangement.spacedBy(5.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(10.dp, 10.dp, 10.dp, 8.dp),
        ) {
            items(rows.asReversed(), key = { it.key }) { row ->
                when (row) {
                    is Line.Day -> DayChip(row.label)
                    is Line.Message -> Bubble(row.item, mine = row.item.author == me, name = people[row.item.author])
                }
            }
        }
        Composer(answering, plan, onSend = chat::send)
    }
}

private sealed interface Line {
    val key: String

    class Day(val label: String) : Line {
        override val key = "day:$label"
    }

    class Message(val item: ChatItem) : Line {
        override val key = item.id
    }
}

private fun rows(items: List<ChatItem>, today: LocalDate): List<Line> {
    val out = mutableListOf<Line>()
    var last: LocalDate? = null
    for (item in items) {
        val day = local(item.at).toLocalDate()
        if (day != last) out += Line.Day(dayLabel(day, today))
        last = day
        out += Line.Message(item)
    }
    return out
}

@Composable
private fun TopBar(state: ConnectionState) {
    val p = LocalPalette.current
    val note = when (state) {
        is ConnectionState.Online -> null
        ConnectionState.Connecting -> "Conectando…"
        ConnectionState.Offline -> "Sem conexão"
        is ConnectionState.Refused -> when (state.error) {
            "unknown_device" -> "Este aparelho não está mais no grupo"
            "version" -> "Atualize o app"
            else -> "Tente de novo mais tarde"
        }
    }
    Column(
        Modifier
            .fillMaxWidth()
            .shadow(3.dp, ambientColor = p.shadow, spotColor = p.shadow)
            .background(p.bar)
            .statusBarsPadding()
            .height(56.dp)
            .padding(horizontal = 18.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("Bot", color = p.ink, fontSize = 17.sp, fontWeight = FontWeight.Bold)
        if (note != null) Text(note, color = if (state is ConnectionState.Refused) p.errInk else p.warnInk, fontSize = 12.sp)
    }
}

@Composable
private fun DayChip(label: String) {
    val p = LocalPalette.current
    Box(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 2.dp), contentAlignment = Alignment.Center) {
        Text(
            label,
            Modifier.clip(RoundedCornerShape(9.dp)).background(p.chip).padding(horizontal = 10.dp, vertical = 2.dp),
            color = p.muted,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

@Composable
private fun Bubble(item: ChatItem, mine: Boolean, name: String?) {
    val p = LocalPalette.current
    val bot = item.author == "bot"
    val shape = if (mine) RoundedCornerShape(12.dp, 3.dp, 12.dp, 12.dp) else RoundedCornerShape(3.dp, 12.dp, 12.dp, 12.dp)
    val time = local(item.at).format(HOUR)
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
        Column(
            Modifier
                .widthIn(max = 300.dp)
                .shadow(1.dp, shape, ambientColor = p.shadow, spotColor = p.shadow)
                .clip(shape)
                .background(if (mine) p.mine else if (bot) p.bot else p.other)
                .padding(horizontal = 10.dp, vertical = 6.dp)
                .semantics(mergeDescendants = true) {},
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            if (!mine) {
                Text(
                    if (bot) "Bot" else name ?: "Alguém",
                    color = if (bot) p.botName else p.otherName,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                )
            }
            Text(item.text + if (item.cut) "…" else "", color = if (mine) p.mineInk else p.ink, fontSize = 14.sp, lineHeight = 19.sp)
            Text(
                if (mine && item.seq == null && item.error == null) "$time · enviando" else time,
                Modifier.align(Alignment.End),
                color = if (mine) p.mineTime else if (bot) p.botTime else p.muted,
                fontSize = 11.sp,
            )
        }
        item.error?.let {
            Text(ERRORS[it] ?: "Não enviada ($it).", Modifier.padding(top = 2.dp), color = p.errInk, fontSize = 12.sp)
        }
    }
}

@Composable
private fun Composer(answering: Boolean, plan: ServerMessage.Plan?, onSend: (String) -> Unit) {
    val p = LocalPalette.current
    var draft by rememberSaveable { mutableStateOf("") }
    Column(
        Modifier
            .fillMaxWidth()
            .background(p.bar)
            .drawBehind { drawLine(p.edge, Offset(0f, 0f), Offset(size.width, 0f), 1.dp.toPx()) }
            .navigationBarsPadding()
            .padding(start = 8.dp, end = 8.dp, top = 7.dp, bottom = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (answering) Answering()
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            BasicTextField(
                draft,
                { draft = it },
                Modifier
                    .weight(1f)
                    .heightIn(min = 44.dp, max = 110.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .background(p.field)
                    .border(1.dp, p.fieldEdge, RoundedCornerShape(4.dp))
                    .semantics { contentDescription = "Mensagem" },
                textStyle = TextStyle(color = p.ink, fontSize = 15.sp),
                cursorBrush = SolidColor(p.ink),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                decorationBox = { field ->
                    Box(Modifier.padding(start = 15.dp, end = 12.dp, top = 12.dp, bottom = 12.dp)) {
                        if (draft.isEmpty()) Text("Mensagem", color = p.muted, fontSize = 15.sp)
                        field()
                    }
                },
            )
            val ready = draft.isNotBlank()
            Box(
                Modifier
                    .size(44.dp)
                    .alpha(if (ready) 1f else 0.5f)
                    .shadow(1.dp, RoundedCornerShape(4.dp))
                    .clip(RoundedCornerShape(4.dp))
                    .background(p.go)
                    .clickable(
                        interactionSource = null,
                        indication = ripple(color = p.onGo),
                        enabled = ready,
                        role = Role.Button,
                    ) {
                        onSend(draft)
                        draft = ""
                    }
                    .semantics { contentDescription = "Enviar" },
                contentAlignment = Alignment.Center,
            ) { SendArrow() }
        }
        plan?.let { UsageBars(it) }
    }
}

@Composable
private fun SendArrow() {
    val ink = LocalPalette.current.onGo
    Canvas(Modifier.size(20.dp)) {
        val s = size.width / 24f
        val path = Path().apply {
            moveTo(5 * s, 12 * s); lineTo(19 * s, 12 * s)
            moveTo(13 * s, 6 * s); lineTo(19 * s, 12 * s); lineTo(13 * s, 18 * s)
        }
        drawPath(path, ink, style = Stroke(2.2f * s, cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}

@Composable
private fun Answering() {
    val p = LocalPalette.current
    val transition = rememberInfiniteTransition(label = "answering")
    Row(
        Modifier.padding(horizontal = 8.dp).semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            repeat(3) { i ->
                val alpha by transition.animateFloat(
                    0.25f,
                    0.25f,
                    infiniteRepeatable(
                        keyframes {
                            durationMillis = 1200
                            0.25f at 0
                            1f at 480
                            0.25f at 960
                        },
                        RepeatMode.Restart,
                        initialStartOffset = androidx.compose.animation.core.StartOffset(i * 200),
                    ),
                    label = "dot$i",
                )
                Box(Modifier.size(5.dp).alpha(alpha).clip(CircleShape).background(p.botName))
            }
        }
        Text("O bot está respondendo", color = p.botName, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** The subscription's 5-hour window on top, green, and the 7-day one below, blue; a window already reset is gray. */
@Composable
private fun UsageBars(plan: ServerMessage.Plan) {
    val p = LocalPalette.current
    val now = Instant.now()
    val windows = plan.windows.sortedBy { it.minutes }
    val description = windows.joinToString("; ") { w ->
        val name = if (w.minutes <= 300) "5 horas" else "7 dias"
        "$name: ${w.percent.toInt()}% usado, renova às ${local(w.resetAt).format(HOUR)}"
    }
    Column(
        Modifier.semantics { contentDescription = "Uso da assinatura. $description" },
        verticalArrangement = Arrangement.spacedBy(1.dp),
    ) {
        for (w in windows) {
            val stale = Instant.parse(w.resetAt).isBefore(now)
            val fill = when {
                stale -> p.stale
                w.minutes <= 300 -> p.fiveHours
                else -> p.sevenDays
            }
            Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(1.dp)).background(p.track)) {
                Box(
                    Modifier
                        .fillMaxWidth((w.percent / 100).toFloat().coerceIn(0f, 1f))
                        .height(4.dp)
                        .clip(RoundedCornerShape(1.dp))
                        .background(fill),
                )
            }
        }
    }
}

private val PAIRING_ERRORS = mapOf(
    "bad_code" to "O código venceu ou já foi usado. Peça um QR Code novo.",
    "name" to "Esse nome não serve ou já é de alguém do grupo. Escolha outro e leia o QR Code de novo.",
    "version" to "Atualize o app.",
    "try_later" to "Muitas tentativas. Tente daqui a pouco.",
)

/**
 * The name, the link from `bot pair` (for when the camera cannot read the QR Code) and one button: "Ler o QR Code"
 * while the link field is empty, "Entrar" once it has something. What the QR Code says goes to the link field.
 */
@Composable
fun EntryScreen(entry: Entry, onPair: (Pairing) -> Unit) {
    val p = LocalPalette.current
    val context = LocalContext.current
    var name by rememberSaveable { mutableStateOf("") }
    var link by rememberSaveable { mutableStateOf("") }
    var problem by remember { mutableStateOf<String?>(null) }
    val joining = entry == Entry.Joining
    val canEnter = link.isNotBlank() && !joining
    val message = problem ?: (entry as? Entry.Refused)?.let { PAIRING_ERRORS[it.error] ?: "Não deu para entrar. Tente de novo." }

    fun enter() {
        val pairing = parsePairingLink(link)
        problem = when {
            name.isBlank() -> "Escreva seu nome."
            pairing == null -> "Esse não é um link de pareamento."
            else -> null
        }
        if (problem == null && pairing != null) onPair(pairing.copy(name = name.trim()))
    }

    fun scan() = scanQrCode(
        context,
        onText = {
            link = it
            enter()
        },
        onFail = { problem = "Não deu para abrir a câmera. Escreva o link que aparece embaixo do QR Code." },
    )

    Column(
        Modifier.fillMaxSize().background(p.bg).imePadding().padding(start = 28.dp, end = 28.dp, bottom = 40.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
    ) {
        EntryField(
            "Seu nome",
            name,
            { name = it },
            enabled = !joining,
            keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Next),
        )
        EntryField(
            "Link de pareamento",
            link,
            { link = it },
            enabled = !joining,
            keyboard = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
            onGo = { if (canEnter) enter() },
        )
        Box(
            Modifier
                .fillMaxWidth()
                .height(48.dp)
                .alpha(if (joining) 0.5f else 1f)
                .shadow(1.dp, RoundedCornerShape(4.dp))
                .clip(RoundedCornerShape(4.dp))
                .background(p.go)
                .clickable(enabled = !joining, role = Role.Button, indication = ripple(color = p.onGo), interactionSource = null) {
                    if (link.isBlank()) scan() else enter()
                },
            contentAlignment = Alignment.Center,
        ) {
            val label = when {
                joining -> "Entrando…"
                link.isNotBlank() -> "Entrar"
                else -> "Ler o QR Code"
            }
            Text(label, color = p.onGo, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        }
        if (message != null) Text(message, color = p.errInk, fontSize = 13.sp)
    }
}

@Composable
private fun EntryField(
    label: String,
    value: String,
    onValue: (String) -> Unit,
    enabled: Boolean,
    keyboard: KeyboardOptions,
    onGo: () -> Unit = {},
) {
    val p = LocalPalette.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, color = p.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        BasicTextField(
            value,
            onValue,
            Modifier
                .fillMaxWidth()
                .height(48.dp)
                .clip(RoundedCornerShape(4.dp))
                .background(p.field)
                .border(1.dp, p.fieldEdge, RoundedCornerShape(4.dp))
                .semantics { contentDescription = label },
            enabled = enabled,
            singleLine = true,
            textStyle = TextStyle(color = p.ink, fontSize = 16.sp, fontWeight = FontWeight.Medium),
            cursorBrush = SolidColor(p.ink),
            keyboardOptions = keyboard,
            keyboardActions = KeyboardActions(onGo = { onGo() }),
            decorationBox = { field -> Box(Modifier.padding(horizontal = 14.dp), Alignment.CenterStart) { field() } },
        )
    }
}
