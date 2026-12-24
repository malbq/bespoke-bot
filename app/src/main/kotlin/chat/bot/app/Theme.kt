package chat.bot.app

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color

/**
 * The app's colors, light and dark, following the phone: cream in the light, brown in the dark, adjusted by hand over
 * time. That tone is for surfaces and accents only: text is black, white or a neutral gray. [v] is a soft vertical
 * gradient between two of them. Text has at least 4.5:1 on what is behind it, and what marks a control or a bar at
 * least 3:1; in the light, the background is lighter than the bubbles.
 */
class Palette(
    val bg: Color,
    val ink: Color,
    val muted: Color,
    val field: Color,
    val fieldEdge: Color,
    /** What floats over the conversation: the message field and the drawer. */
    val raised: Color,
    val bar: Brush,
    val icon: Color,
    /** Buttons: send, enter, read the QR Code; [onGo] is their text and icon. */
    val go: Brush,
    val onGo: Color,
    /** The person's own bubble; [mineMuted] is the small text in it. */
    val mine: Brush,
    val mineMuted: Color,
    val other: Brush,
    val track: Color,
    /** The usage bars: the 5-hour window, the 7-day one, and either once it has renewed. */
    val fiveHours: Color,
    val sevenDays: Color,
    val stale: Color,
    val chip: Color,
    val warnInk: Color,
    val errInk: Color,
    val shadow: Color,
)

private fun v(top: Long, bottom: Long) = Brush.verticalGradient(listOf(Color(top), Color(bottom)))

val Light = Palette(
    bg = Color(0xFFFEFDFA), ink = Color(0xFF000000), muted = Color(0xFF616161),
    field = Color(0xFFFFFFFF), fieldEdge = Color(0xFF898375), raised = Color(0xFFFFFFFF), bar = v(0xFFF8F5EE, 0xFFF2EEE5),
    icon = Color(0xFF554F44), go = v(0xFF756C58, 0xFF635B49), onGo = Color(0xFFFFFFFF),
    mine = v(0xFFEAE2CE, 0xFFE2DAC2), mineMuted = Color(0xFF555555), other = v(0xFFF5F1E9, 0xFFF0EBE1),
    track = Color(0xFFE3DED2), fiveHours = Color(0xFF635B49), sevenDays = Color(0xFF7F7661), stale = Color(0xFFBBB5A2),
    chip = Color(0x21554F44), warnInk = Color(0xFF6B4500), errInk = Color(0xFF8C1D18), shadow = Color(0x55635B49),
)

val Dark = Palette(
    bg = Color(0xFF1B1917), ink = Color(0xFFFFFFFF), muted = Color(0xFFAEAEAE),
    field = Color(0xFF141210), fieldEdge = Color(0xFF847D71), raised = Color(0xFF292622), bar = v(0xFF2D2A26, 0xFF26231F),
    icon = Color(0xFFD0CABD), go = v(0xFF807560, 0xFF796E5A), onGo = Color(0xFFFFFFFF),
    mine = v(0xFF4E483D, 0xFF464036), mineMuted = Color(0xFFC6C6C6), other = v(0xFF302D29, 0xFF2C2925),
    track = Color(0xFF37342F), fiveHours = Color(0xFFC5BCA9), sevenDays = Color(0xFF908877), stale = Color(0xFF5A554D),
    chip = Color(0x21D0CABD), warnInk = Color(0xFFF4D490), errInk = Color(0xFFF3B6AE), shadow = Color(0x99000000),
)

val LocalPalette = staticCompositionLocalOf { Light }

@Composable
fun BotTheme(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalPalette provides if (isSystemInDarkTheme()) Dark else Light, content = content)
}
