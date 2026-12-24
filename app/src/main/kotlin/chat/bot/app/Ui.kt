package chat.bot.app

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material3.Text
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.launch

// What the screens share: times as people read them, the bar on top, buttons and fields.

internal val PT: Locale = Locale.forLanguageTag("pt-BR")
internal val HOUR: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", PT)
internal val DAY: DateTimeFormatter = DateTimeFormatter.ofPattern("d 'de' MMMM", PT)
internal val DAY_YEAR: DateTimeFormatter = DateTimeFormatter.ofPattern("d 'de' MMMM 'de' yyyy", PT)
private val WEEKDAY: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE", PT)

/** Local time is the screen's job: the VM and the store speak ISO 8601 with an offset. */
internal fun local(at: String) = local(OffsetDateTime.parse(at))

internal fun local(at: OffsetDateTime): ZonedDateTime = at.atZoneSameInstant(ZoneId.systemDefault())

/** A moment as people say it, near today: "hoje às 14:10", "ontem às 21:20", "sáb. às 09:00", "3 de março às 08:00". */
internal fun spoken(at: String, today: LocalDate = LocalDate.now()): String {
    val time = local(at)
    val day = time.toLocalDate()
    val hour = time.format(HOUR)
    return when {
        day == today -> "hoje às $hour"
        day == today.minusDays(1) -> "ontem às $hour"
        day == today.plusDays(1) -> "amanhã às $hour"
        day.isAfter(today) && day.isBefore(today.plusDays(7)) -> "${day.format(WEEKDAY)} às $hour"
        else -> "${day.format(DAY)} às $hour"
    }
}

/** For what enters or moves by itself: fast at first, so it answers at once. Android's "remove animations" stops all of them. */
internal val EASE_OUT: Easing = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)
internal const val ENTER_MS = 200
internal const val EXIT_MS = 120

/** A status that comes, changes and goes with a fade, for the eye to catch without anything moving. */
@Composable
internal fun Status(text: String?, color: Color, modifier: Modifier = Modifier, fontSize: TextUnit = 12.sp) {
    AnimatedContent(
        text to color,
        modifier,
        transitionSpec = {
            ContentTransform(fadeIn(tween(ENTER_MS, easing = EASE_OUT)), fadeOut(tween(EXIT_MS, easing = EASE_OUT)), sizeTransform = null)
        },
        contentAlignment = Alignment.CenterStart,
        label = "status",
    ) { (shown, ink) ->
        if (shown != null) Text(shown, color = ink, fontSize = fontSize, lineHeight = fontSize * 1.35f, maxLines = 3, overflow = TextOverflow.Ellipsis)
    }
}

/** What a person is told of the connection; null when there is nothing to tell. */
internal fun note(state: ConnectionState): String? = when (state) {
    is ConnectionState.Online, ConnectionState.Connecting -> null
    ConnectionState.Offline -> "Sem conexão"
    is ConnectionState.Refused -> when (state.error) {
        "unknown_device" -> "Este aparelho não está mais no grupo"
        "version" -> "Atualize o app"
        else -> "Tente de novo mais tarde"
    }
}

/** What to say of the notices of [Chat]. */
private val NOTICES = mapOf(
    "name" to "Esse nome não serve ou já é de alguém do grupo.",
    "bot_name" to "O bot não pode ter esse nome: não serve ou é de alguém do grupo.",
    "conflict" to "Suas instruções não foram salvas: alguém mudou o texto ao mesmo tempo.",
    "instructions" to "As instruções não foram aceitas.",
    "merged" to "O bot juntou suas instruções com outra edição feita ao mesmo tempo.",
)

/** The toasts of a screen, with what became of the person's changes. */
@Composable
internal fun rememberToasts(chat: Chat): SnackbarHostState {
    val toasts = remember { SnackbarHostState() }
    LaunchedEffect(chat) { chat.notices.collect { code -> NOTICES[code]?.let { launch { toasts.say(it) } } } }
    return toasts
}

/** The newest one at once: what it says is about what the person just did. */
internal suspend fun SnackbarHostState.say(text: String) {
    currentSnackbarData?.dismiss()
    showSnackbar(text)
}

/** What went wrong with what the person just did, or what keeps them from doing it: over the screen, at its end. */
@Composable
internal fun Toast(text: String) {
    val p = LocalPalette.current
    Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), Alignment.Center) {
        val shape = RoundedCornerShape(20.dp)
        Text(
            text,
            Modifier.shadow(3.dp, shape).background(p.icon, shape).padding(horizontal = 16.dp, vertical = 10.dp),
            color = p.bg,
            fontSize = 14.sp,
        )
    }
}

/** The bar on top of a screen: a title, a note beside it, and room for a button on each side. The note never makes it taller. */
@Composable
internal fun ScreenBar(
    title: String,
    note: String? = null,
    noteColor: Color = LocalPalette.current.warnInk,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val p = LocalPalette.current
    Row(
        Modifier
            .fillMaxWidth()
            .shadow(3.dp, ambientColor = p.shadow, spotColor = p.shadow)
            .background(p.bar)
            .statusBarsPadding()
            .heightIn(min = 56.dp)
            .padding(start = if (leading == null) 16.dp else 4.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        leading?.invoke()
        Row(Modifier.weight(1f), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            // The note first: a long title is cut to leave it room.
            Text(title, Modifier.weight(1f, fill = false), color = p.ink, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Status(note, noteColor, Modifier.widthIn(max = 220.dp), fontSize = 13.sp)
        }
        trailing?.invoke()
    }
}

/** An icon that does something, with the name a screen reader says. */
@Composable
internal fun IconAction(
    d: String,
    description: String,
    modifier: Modifier = Modifier,
    color: Color = LocalPalette.current.icon,
    onClick: () -> Unit,
) {
    Box(
        modifier
            .size(48.dp)
            .clip(RoundedCornerShape(4.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) { LineIcon(d, color) }
}

/** The raised button: send, enter, save. */
@Composable
internal fun GoButton(
    modifier: Modifier,
    description: String? = null,
    enabled: Boolean = true,
    shape: Shape = RoundedCornerShape(4.dp),
    onClick: () -> Unit,
    content: @Composable BoxScope.() -> Unit,
) {
    val p = LocalPalette.current
    Box(
        modifier
            .alpha(if (enabled) 1f else 0.5f)
            .shadow(1.dp, shape)
            .clip(shape)
            .background(p.go)
            .clickable(interactionSource = null, indication = ripple(color = p.onGo), enabled = enabled, role = Role.Button) {
                onClick()
            }
            .then(if (description != null) Modifier.semantics { contentDescription = description } else Modifier),
        contentAlignment = Alignment.Center,
        content = content,
    )
}

@Composable
internal fun GoText(text: String) {
    Text(text, color = LocalPalette.current.onGo, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
}

@Composable
internal fun FieldLabel(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, color = LocalPalette.current.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
}

/** A sunken text field. One line, [height] tall, unless [singleLine] is false: then it grows from [height]. */
@Composable
internal fun BoxField(
    value: String,
    onValue: (String) -> Unit,
    description: String,
    modifier: Modifier = Modifier,
    height: Dp = 48.dp,
    singleLine: Boolean = true,
    enabled: Boolean = true,
    keyboard: KeyboardOptions = KeyboardOptions.Default,
    actions: KeyboardActions = KeyboardActions.Default,
    fontSize: Int = 16,
) {
    val p = LocalPalette.current
    BasicTextField(
        value,
        onValue,
        modifier
            .fillMaxWidth()
            .then(if (singleLine) Modifier.height(height) else Modifier)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(RoundedCornerShape(4.dp))
            .background(p.field)
            .border(1.dp, p.fieldEdge, RoundedCornerShape(4.dp))
            .semantics { contentDescription = description },
        enabled = enabled,
        singleLine = singleLine,
        textStyle = TextStyle(color = p.ink, fontSize = fontSize.sp, fontWeight = FontWeight.Medium, lineHeight = (fontSize * 1.45).sp),
        cursorBrush = SolidColor(p.ink),
        keyboardOptions = keyboard,
        keyboardActions = actions,
        decorationBox = { field ->
            Box(
                Modifier.padding(horizontal = 14.dp, vertical = if (singleLine) 0.dp else 10.dp),
                if (singleLine) Alignment.CenterStart else Alignment.TopStart,
            ) { field() }
        },
    )
}

/** Sizes as people read them: "180 KB", "2,4 MB". */
internal fun sizeText(bytes: Long): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${(bytes + 1023) / 1024} KB"
    else -> String.format(PT, "%.1f MB", bytes / (1024.0 * 1024.0))
}
