package chat.bot.app

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.plus
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The key of the row under the newest message, where the bot shows it is at work. */
private const val ANSWERING = "answering"

/** Between bubbles of different people. */
private val GAP = 10.dp

/** Around what the bot says, which has no bubble: more than any space inside it, however long and formatted. */
internal val BOT_GAP = 24.dp

/** A message usually gets there faster than this: only a slower one says it is still going. */
private const val SENDING_MS = 1_000L

private val ERRORS = mapOf(
    "text" to "Não enviada: a mensagem é longa demais.",
    "at" to "Não enviada: a hora do aparelho está estranha.",
    "files" to "Não enviada: o arquivo não chegou inteiro.",
    "id" to "Não enviada.",
)

@Composable
fun ChatScreen(chat: Chat, onConfig: () -> Unit) {
    val p = LocalPalette.current
    val items by chat.store.items.collectAsState()
    val state by chat.connection.state.collectAsState()
    val answering by chat.answering.collectAsState()
    val people by chat.people.collectAsState()
    // Who this device is, kept from the pairing: offline too.
    val me = (state as? ConnectionState.Online)?.person ?: chat.me()

    val toasts = rememberToasts(chat)
    val scope = rememberCoroutineScope()
    Scaffold(
        Modifier.imePadding(),
        topBar = {
            ScreenBar(
                people.nameOf("bot"),
                note(state),
                noteColor = if (state is ConnectionState.Refused) p.errInk else p.warnInk,
                trailing = { IconAction(Icons.GEAR, "Configurações", onClick = onConfig) },
            )
        },
        bottomBar = {
            Composer(chat) { scope.launch { toasts.say(it) } }
        },
        snackbarHost = { SnackbarHost(toasts) { Toast(it.visuals.message) } },
        containerColor = p.bg,
        contentWindowInsets = WindowInsets(0),
    ) { around ->
        // Without a connection, whether the bot is still at it is unknown.
        Messages(items, me, people, answering && state is ConnectionState.Online, chat, around)
    }
}

/**
 * The conversation, from the end up. At its end it follows what arrives; further up it stays where the person is
 * reading, and a button counts what came and leads back. It goes on behind the bar and the field, [around] it.
 */
@Composable
private fun Messages(items: List<ChatItem>, me: String, people: Map<String, String>, answering: Boolean, chat: Chat, around: PaddingValues) {
    val today = LocalDate.now()
    val zone = ZoneId.systemDefault()
    val rows = remember(items, today, zone) { rows(items, today, zone).asReversed() }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val away by remember {
        derivedStateOf {
            list.firstVisibleItemIndex > 1 || list.firstVisibleItemScrollOffset > list.layoutInfo.viewportSize.height / 3
        }
    }
    var seen by remember { mutableIntStateOf(items.size) }
    LaunchedEffect(away, items.size) { if (!away) seen = items.size }
    val unread = items.drop(seen).count { it.author != me }

    val newest = items.lastOrNull()
    // The end of the conversation before the newest message: whether the person was there decides if the list follows.
    val end = remember { mutableStateOf(newest?.id) }
    LaunchedEffect(newest?.id) {
        val before = end.value
        end.value = newest?.id
        if (newest == null) return@LaunchedEffect
        val lowest = list.layoutInfo.visibleItemsInfo.firstOrNull()?.key
        val near = lowest == null || lowest == ANSWERING ||
            (lowest == before && list.firstVisibleItemScrollOffset <= list.layoutInfo.viewportSize.height / 3)
        if (!near && newest.author != me) return@LaunchedEffect
        list.scrollToItem(0)
        // An answer taller than the screen shows from its start: that is where reading begins.
        val shown = list.layoutInfo
        val room = shown.viewportSize.height - shown.beforeContentPadding - shown.afterContentPadding
        val height = shown.visibleItemsInfo.find { it.key == newest.id }?.size ?: 0
        if (newest.author != me && height > room) list.scrollToItem(1, height - room)
    }

    // A new message fades in once the ones above made room: together they would overlap. Many at once, after a time
    // away, are just there: animated, the screen would go empty first.
    val count = remember { intArrayOf(items.size) }
    val alone = remember(items) { (items.size - count[0] <= 1).also { count[0] = items.size } }

    Box(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.fillMaxSize(),
            state = list,
            reverseLayout = true,
            contentPadding = around + PaddingValues(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 6.dp),
        ) {
            item(key = ANSWERING) { Answering(people.nameOf("bot"), answering) }
            items(rows, key = { it.key }) { row ->
                val enter = Modifier.animateItem(
                    fadeInSpec = if (alone) tween(ENTER_MS, delayMillis = 60, easing = EASE_OUT) else null,
                    placementSpec = if (alone) tween<IntOffset>(ENTER_MS, easing = EASE_OUT) else null,
                    fadeOutSpec = null,
                )
                when (row) {
                    is Line.Day -> DayChip(row.label, enter)
                    is Line.Message -> Message(row, chat, mine = row.item.author == me, name = people.nameOf(row.item.author), enter)
                }
            }
        }
        News(items, me, people)
        AnimatedVisibility(
            away,
            Modifier.align(Alignment.BottomEnd).padding(around).padding(8.dp),
            enter = fadeIn(tween(100)) + scaleIn(tween(100), initialScale = 0.9f),
            exit = fadeOut(tween(60)),
        ) { EndButton(unread) { scope.launch { list.animateScrollToItem(0) } } }
    }
}

/** What a message holds, for a screen reader. */
private fun spoken(item: ChatItem): String {
    val files = item.files.map {
        when {
            it.mime.startsWith("image/") -> "foto"
            it.mime.startsWith("audio/") -> "áudio"
            else -> "arquivo ${it.name}"
        }
    }
    val text = if (item.author == "bot") plain(item.text) else item.text
    return (files + text).filter { it.isNotEmpty() }.joinToString(", ")
}

/** Says each new message from someone else to a screen reader: one that enters a list is not announced by itself. */
@Composable
private fun News(items: List<ChatItem>, me: String, people: Map<String, String>) {
    val newest = items.lastOrNull()?.takeIf { it.author != me }
    val first = remember { newest?.id }
    if (newest == null || newest.id == first) return
    val said = "${people.nameOf(newest.author)}: ${spoken(newest)}"
    Box(Modifier.size(1.dp).semantics { liveRegion = LiveRegionMode.Polite; contentDescription = said })
}

/** Back to the end of the conversation, with how many messages came meanwhile. */
@Composable
private fun EndButton(unread: Int, onClick: () -> Unit) {
    val p = LocalPalette.current
    val said = "Ir para o fim" + when (unread) {
        0 -> ""
        1 -> ", 1 mensagem nova"
        else -> ", $unread mensagens novas"
    }
    GoButton(Modifier.heightIn(min = 48.dp).widthIn(min = 48.dp), said, shape = CircleShape, onClick = onClick) {
        Row(Modifier.padding(horizontal = 12.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
            if (unread > 0) Text("$unread", Modifier.clearAndSetSemantics {}, color = p.onGo, fontSize = 15.sp, fontWeight = FontWeight.Bold)
            LineIcon(Icons.END, p.onGo, stroke = 2f)
        }
    }
}

@Composable
private fun DayChip(label: String, modifier: Modifier) {
    val p = LocalPalette.current
    Box(modifier.fillMaxWidth().padding(top = 14.dp), contentAlignment = Alignment.Center) {
        Text(
            label,
            Modifier.clip(RoundedCornerShape(9.dp)).background(p.chip).padding(horizontal = 10.dp, vertical = 2.dp).semantics { heading() },
            color = p.muted,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

/** A person speaks in a bubble, their own on the right; the bot, in formatted text across the screen. */
@Composable
private fun Message(line: Line.Message, chat: Chat, mine: Boolean, name: String, modifier: Modifier) {
    val p = LocalPalette.current
    val item = line.item
    val time = remember(item) { local(item.moment).format(HOUR) }
    val sending = mine && item.error == null && item.seq == null
    val slow by produceState(sending && age(item) >= SENDING_MS, sending) {
        if (sending) delay(SENDING_MS - age(item))
        value = sending
    }
    val problem = item.error?.let { ERRORS[it] ?: "Não enviada ($it)." }
    val holds = remember(item) { spoken(item) }
    val said = listOfNotNull(if (mine) "Você" else name, time, holds, "enviando".takeIf { slow }, problem)
    val gap = when {
        item.author == "bot" -> Modifier.padding(top = BOT_GAP, bottom = BOT_GAP - GAP)
        else -> Modifier.padding(top = if (line.first) GAP else 2.dp)
    }
    Column(
        modifier.fillMaxWidth().then(gap).semantics(mergeDescendants = true) { contentDescription = said.joinToString(", ") },
        horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
    ) {
        if (item.author == "bot") {
            Header(name) { Text(time, color = p.muted, fontSize = 12.sp) }
            for (file in item.files) Attachment(file, chat, p.ink, p.muted)
            if (item.text.isNotEmpty()) SelectionContainer { Markdown(item.shown) }
        } else {
            val shape = if (mine) RoundedCornerShape(12.dp, 3.dp, 12.dp, 12.dp) else RoundedCornerShape(3.dp, 12.dp, 12.dp, 12.dp)
            Box(Modifier.fillMaxWidth(0.85f), if (mine) Alignment.TopEnd else Alignment.TopStart) {
                Box(
                    Modifier
                        .shadow(1.dp, shape, ambientColor = p.shadow, spotColor = p.shadow)
                        .clip(shape)
                        .background(if (mine) p.mine else p.other)
                        // What an attachment keeps from the edge, the same all around; text keeps some more of its own.
                        .padding(4.dp),
                ) { Bubble(item, chat, name.takeIf { !mine && line.first }, time, slow, if (mine) p.mineMuted else p.muted) }
            }
        }
        if (problem != null) Text(problem, Modifier.padding(top = 3.dp, bottom = 8.dp), color = p.errInk, fontSize = 12.sp)
    }
}

/** What a person said: their name, on the first of a group, the attachments, the text, and at its end the time. */
@Composable
private fun Bubble(item: ChatItem, chat: Chat, name: String?, time: String, slow: Boolean, muted: Color) {
    val ink = LocalPalette.current.ink
    val ending = remember { Ending() }
    val side = 8.dp
    val before = with(LocalDensity.current) { side.roundToPx() }
    Layout(
        listOf(
            {
                if (name != null) Name(name, Modifier.padding(start = side, end = side, top = 3.dp, bottom = if (item.files.isEmpty()) 0.dp else 4.dp))
                for (file in item.files) Attachment(file, chat, ink, muted)
                if (item.text.isNotEmpty()) {
                    val linked = remember(item) { buildAnnotatedString { appendLinked(item.shown) } }
                    SelectionContainer(Modifier.padding(horizontal = side, vertical = 3.dp)) {
                        Text(linked, color = ink, fontSize = 16.sp, lineHeight = 22.sp, onTextLayout = { ending.x = before + it.getLineRight(it.lineCount - 1).toInt() })
                    }
                }
            },
            {
                // "enviando" before the hour: when it goes, the hour stays where it is.
                Row(Modifier.padding(start = 10.dp, end = side, bottom = 2.dp)) {
                    AnimatedVisibility(slow, enter = fadeIn(tween(ENTER_MS, easing = EASE_OUT)), exit = fadeOut(tween(EXIT_MS, easing = EASE_OUT))) {
                        Text("enviando · ", color = muted, fontSize = 12.sp)
                    }
                    Text(time, color = muted, fontSize = 12.sp)
                }
            },
        ),
    ) { (parts, times), constraints ->
        val room = constraints.copy(minWidth = 0, minHeight = 0)
        val placed = parts.map { it.measure(room) }
        val hour = times.single().measure(room)
        // Beside the last line of the text, if it fits there; measuring the text, just above, said where that line ends.
        val beside = ending.x?.let { it + hour.width }?.takeIf { it <= constraints.maxWidth }
        val width = maxOf(placed.maxOfOrNull { it.width } ?: 0, beside ?: hour.width)
        val height = placed.sumOf { it.height } + if (beside == null) hour.height else 0
        layout(width, height) {
            var y = 0
            for (part in placed) {
                part.place(0, y)
                y += part.height
            }
            hour.place(width - hour.width, height - hour.height)
        }
    }
}

/** Where the last line of a text ends; null without a text. */
private class Ending {
    var x: Int? = null
}

/** The text as the screen has it: one the VM had to cut says so. */
private val ChatItem.shown get() = if (cut) "$text…" else text

private fun age(item: ChatItem) = Duration.between(item.moment.toInstant(), Instant.now()).toMillis()

/** Gray and small: a bold name in the color of the text would pass for a title of the bot's message above. */
@Composable
private fun Name(name: String, modifier: Modifier = Modifier) {
    Text(
        name,
        modifier,
        color = LocalPalette.current.muted,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** Above what the bot says, its name, and beside it when, or that it is at work. */
@Composable
private fun Header(name: String, beside: @Composable () -> Unit) {
    Row(Modifier.padding(bottom = 2.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
        Name(name, Modifier.weight(1f, fill = false))
        beside()
    }
}

/**
 * The field, floating over the conversation with its buttons inside: the ways to attach, the camera, and one that
 * sends when there is text and records a voice message when there is not.
 */
@Composable
private fun Composer(chat: Chat, problem: (String) -> Unit) {
    val p = LocalPalette.current
    var draft by rememberSaveable { mutableStateOf("") }
    var drawer by rememberSaveable { mutableStateOf(false) }
    val attacher = rememberAttacher(chat, problem)
    // The conversation fades out behind the field, instead of showing cut below it.
    val fade = remember(p) { Brush.verticalGradient(0f to p.bg.copy(alpha = 0f), 0.6f to p.bg) }
    Box(Modifier.fillMaxWidth().background(fade).navigationBarsPadding().padding(start = 10.dp, end = 10.dp, top = 8.dp, bottom = 8.dp)) {
        val shape = RoundedCornerShape(28.dp)
        AnimatedContent(
            attacher.recordingSince,
            Modifier
                .fillMaxWidth()
                .shadow(4.dp, shape, ambientColor = p.shadow, spotColor = p.shadow)
                .background(p.raised, shape)
                .border(1.dp, p.fieldEdge, shape)
                // Touches stop here, not in the message behind.
                .pointerInput(Unit) {}
                .padding(4.dp),
            transitionSpec = {
                ContentTransform(fadeIn(tween(ENTER_MS, easing = EASE_OUT)), fadeOut(tween(EXIT_MS, easing = EASE_OUT)), sizeTransform = null)
            },
            contentAlignment = Alignment.BottomCenter,
            label = "recording",
            contentKey = { it != null },
        ) { since ->
            if (since != null) {
                RecordingRow(since, onCancel = attacher.cancelRecording, onSend = attacher.sendRecording)
            } else {
                Row(verticalAlignment = Alignment.Bottom) {
                    BasicTextField(
                        draft,
                        { draft = it },
                        Modifier.weight(1f).semantics { contentDescription = "Mensagem" },
                        textStyle = TextStyle(color = p.ink, fontSize = 16.sp),
                        maxLines = 5,
                        cursorBrush = SolidColor(p.ink),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                        decorationBox = { field ->
                            Box(Modifier.heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp, top = 12.dp, bottom = 12.dp), Alignment.CenterStart) {
                                if (draft.isEmpty()) Text("Mensagem", color = p.muted, fontSize = 16.sp)
                                field()
                            }
                        },
                    )
                    IconAction(Icons.CLIP, "Anexar", Modifier.clip(CircleShape)) { drawer = true }
                    IconAction(Icons.CAMERA, "Tirar foto", Modifier.clip(CircleShape)) { attacher.pick(Source.CAMERA) }
                    if (draft.isNotBlank()) {
                        GoButton(Modifier.size(48.dp), "Enviar", shape = CircleShape, onClick = {
                            chat.send(draft)
                            draft = ""
                        }) { LineIcon(Icons.SEND, p.onGo, size = 20.dp, stroke = 2.2f) }
                    } else {
                        GoButton(Modifier.size(48.dp), "Gravar áudio", shape = CircleShape, onClick = attacher.startRecording) {
                            LineIcon(Icons.MIC, p.onGo, size = 20.dp, stroke = 2f)
                        }
                    }
                }
            }
        }
    }
    if (drawer) AttachDrawer(onClose = { drawer = false }, onPick = attacher.pick)
}

/** The bot at work, where its answer will show. The place is always there, so nothing moves when it starts or stops. */
@Composable
private fun Answering(name: String, on: Boolean) {
    val p = LocalPalette.current
    val alpha = animateFloatAsState(if (on) 1f else 0f, tween(if (on) ENTER_MS else EXIT_MS, easing = EASE_OUT), label = "answering")
    val shown by remember { derivedStateOf { alpha.value > 0f } }
    Box(Modifier.padding(top = BOT_GAP).graphicsLayer { this.alpha = alpha.value }.then(if (on) Modifier.semantics(mergeDescendants = true) {} else Modifier.clearAndSetSemantics {})) {
        Header(name) {
            Text("respondendo", color = p.muted, fontSize = 12.sp)
            if (shown) Dots()
        }
    }
}

@Composable
private fun Dots() {
    val transition = rememberInfiniteTransition(label = "answering")
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        repeat(3) { i ->
            val alpha = transition.animateFloat(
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
            // Read while drawing, not composing: the dots run for as long as the bot thinks.
            Box(Modifier.size(5.dp).graphicsLayer { this.alpha = alpha.value }.clip(CircleShape).background(LocalPalette.current.icon))
        }
    }
}
