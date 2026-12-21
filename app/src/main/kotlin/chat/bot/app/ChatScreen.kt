package chat.bot.app

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.Instant
import java.time.LocalDate
import kotlinx.coroutines.delay

private fun dayLabel(day: LocalDate, today: LocalDate): String = when {
    day == today -> "Hoje"
    day == today.minusDays(1) -> "Ontem"
    day.year == today.year -> day.format(DAY)
    else -> day.format(DAY_YEAR)
}

private val ERRORS = mapOf(
    "text" to "Não enviada: a mensagem é longa demais.",
    "at" to "Não enviada: a hora do aparelho está estranha.",
    "files" to "Não enviada: o arquivo não chegou inteiro.",
    "id" to "Não enviada.",
)

@Composable
fun ChatScreen(chat: Chat, showUsage: Boolean, onConfig: () -> Unit) {
    val p = LocalPalette.current
    val items by chat.store.items.collectAsState()
    val state by chat.connection.state.collectAsState()
    val answering by chat.answering.collectAsState()
    val plan by chat.plan.collectAsState()
    val people by chat.store.people.collectAsState()
    // Who this device is, kept from the pairing: offline too.
    val me = (state as? ConnectionState.Online)?.person ?: chat.me()

    Column(Modifier.fillMaxSize().background(p.bg).imePadding()) {
        val note = when (val s = state) {
            is ConnectionState.Online -> null
            ConnectionState.Connecting -> "Conectando…"
            ConnectionState.Offline -> "Sem conexão"
            is ConnectionState.Refused -> when (s.error) {
                "unknown_device" -> "Este aparelho não está mais no grupo"
                "version" -> "Atualize o app"
                else -> "Tente de novo mais tarde"
            }
        }
        ScreenBar(
            "Bot",
            note,
            noteColor = if (state is ConnectionState.Refused) p.errInk else p.warnInk,
            trailing = { IconAction(Icons.GEAR, "Configurações", onClick = onConfig) },
        )
        val today = LocalDate.now()
        val rows = remember(items, today) { rows(items, today) }
        val list = rememberLazyListState()
        // A new message shows when the list is at its end, or when it is the person's own.
        val newest = items.lastOrNull()
        LaunchedEffect(newest?.id) {
            if (newest != null && (newest.author == me || list.firstVisibleItemIndex <= 2)) list.animateScrollToItem(0)
        }
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            state = list,
            reverseLayout = true,
            verticalArrangement = Arrangement.spacedBy(5.dp),
            contentPadding = PaddingValues(10.dp, 10.dp, 10.dp, 8.dp),
        ) {
            items(rows.asReversed(), key = { it.key }) { row ->
                when (row) {
                    is Line.Day -> DayChip(row.label)
                    is Line.Message -> Bubble(row.item, chat, mine = row.item.author == me, name = people[row.item.author])
                }
            }
        }
        Composer(chat, answering, plan.takeIf { showUsage })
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
private fun Bubble(item: ChatItem, chat: Chat, mine: Boolean, name: String?) {
    val p = LocalPalette.current
    val bot = item.author == "bot"
    val shape = if (mine) RoundedCornerShape(12.dp, 3.dp, 12.dp, 12.dp) else RoundedCornerShape(3.dp, 12.dp, 12.dp, 12.dp)
    val time = local(item.at).format(HOUR)
    val ink = if (mine) p.mineInk else p.ink
    val muted = if (mine) p.mineTime else if (bot) p.botTime else p.muted
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (mine) Alignment.End else Alignment.Start) {
        Column(
            Modifier
                .widthIn(max = 300.dp)
                .shadow(1.dp, shape, ambientColor = p.shadow, spotColor = p.shadow)
                .clip(shape)
                .background(if (mine) p.mine else if (bot) p.bot else p.other)
                .padding(horizontal = 10.dp, vertical = 6.dp),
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
            for (file in item.files) Attachment(file, chat, ink, muted)
            if (item.text.isNotEmpty() || item.cut) {
                Text(item.text + if (item.cut) "…" else "", color = ink, fontSize = 14.sp, lineHeight = 19.sp)
            }
            Text(
                if (mine && item.seq == null && item.error == null) "$time · enviando" else time,
                Modifier.align(Alignment.End),
                color = muted,
                fontSize = 11.sp,
            )
        }
        item.error?.let {
            Text(ERRORS[it] ?: "Não enviada ($it).", Modifier.padding(top = 2.dp), color = p.errInk, fontSize = 12.sp)
        }
    }
}

/**
 * The field with the clip and the camera inside it, and one button beside it: send when there is text, record a
 * voice message when there is not. The clip opens the four ways to attach above the field.
 */
@Composable
private fun Composer(chat: Chat, answering: Boolean, plan: ServerMessage.Plan?) {
    val p = LocalPalette.current
    var draft by rememberSaveable { mutableStateOf("") }
    var sheet by rememberSaveable { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    val attacher = rememberAttacher(chat) { problem = it }
    LaunchedEffect(problem) {
        if (problem != null) {
            delay(5_000)
            problem = null
        }
    }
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
        problem?.let { Text(it, Modifier.padding(horizontal = 8.dp), color = p.errInk, fontSize = 12.sp) }
        if (sheet) {
            AttachSheet {
                sheet = false
                attacher.pick(it)
            }
        }
        val since = attacher.recordingSince
        if (since != null) {
            RecordingRow(since, onCancel = { attacher.stopRecording(false) }, onSend = { attacher.stopRecording(true) })
        } else {
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(4.dp))
                        .background(p.field)
                        .border(1.dp, p.fieldEdge, RoundedCornerShape(4.dp)),
                    verticalAlignment = Alignment.Bottom,
                ) {
                    BasicTextField(
                        draft,
                        { draft = it },
                        Modifier.weight(1f).heightIn(min = 44.dp, max = 110.dp).semantics { contentDescription = "Mensagem" },
                        textStyle = TextStyle(color = p.ink, fontSize = 15.sp),
                        cursorBrush = SolidColor(p.ink),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                        decorationBox = { field ->
                            Box(Modifier.padding(start = 15.dp, end = 4.dp, top = 12.dp, bottom = 12.dp)) {
                                if (draft.isEmpty()) Text("Mensagem", color = p.muted, fontSize = 15.sp)
                                field()
                            }
                        },
                    )
                    IconAction(Icons.CLIP, "Anexar", width = 38.dp, height = 44.dp) { sheet = !sheet }
                    IconAction(Icons.CAMERA, "Tirar foto", Modifier.padding(end = 2.dp), width = 40.dp, height = 44.dp) {
                        sheet = false
                        attacher.pick(Source.CAMERA)
                    }
                }
                if (draft.isNotBlank()) {
                    GoButton(Modifier.size(44.dp), "Enviar", onClick = {
                        chat.send(draft)
                        draft = ""
                    }) { LineIcon(Icons.SEND, p.onGo, size = 20.dp, stroke = 2.2f) }
                } else {
                    GoButton(Modifier.size(44.dp), "Gravar áudio", onClick = {
                        sheet = false
                        attacher.startRecording()
                    }) { LineIcon(Icons.MIC, p.onGo, size = 20.dp, stroke = 2f) }
                }
            }
        }
        plan?.let { UsageBars(it) }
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
                        initialStartOffset = StartOffset(i * 200),
                    ),
                    label = "dot$i",
                )
                Box(Modifier.size(5.dp).alpha(alpha).clip(CircleShape).background(p.botName))
            }
        }
        Text("O bot está respondendo", color = p.botName, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** The subscription's 5-hour window on top and the 7-day one below; a window already reset is in the stale gray. */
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
