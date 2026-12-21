package chat.bot.app

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color

/**
 * The app's colors, light and dark, following the phone: only grays, adjusted by hand over time. Each value is a gray
 * as 0xFFRRGGBB with the same three bytes; [v] is a soft vertical gradient between two of them. Error and warning text
 * keep a color: they have to stand out.
 */
class Palette(
    val bg: Color,
    val ink: Color,
    val muted: Color,
    val edge: Color,
    val field: Color,
    val fieldEdge: Color,
    val bar: Brush,
    val highlight: Color,
    val icon: Color,
    /** Buttons: send, enter, read the QR Code; [onGo] is their text and icon. */
    val go: Brush,
    val onGo: Color,
    val mine: Brush,
    val mineInk: Color,
    val mineTime: Color,
    val bot: Brush,
    val botName: Color,
    val botTime: Color,
    val other: Brush,
    val otherName: Color,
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
    bg = Color(0xFFEDEDED), ink = Color(0xFF1E1E1E), muted = Color(0xFF5E5E5E), edge = Color(0x1A000000),
    field = Color(0xFFFFFFFF), fieldEdge = Color(0x17000000), bar = v(0xFFF7F7F7, 0xFFEBEBEB),
    highlight = Color(0xB3FFFFFF), icon = Color(0xFF4A4A4A), go = v(0xFF6B6B6B, 0xFF575757), onGo = Color(0xFFFFFFFF),
    mine = v(0xFFDCDCDC, 0xFFD2D2D2), mineInk = Color(0xFF1E1E1E), mineTime = Color(0xFF5E5E5E),
    bot = v(0xFFF5F5F5, 0xFFEEEEEE), botName = Color(0xFF3C3C3C), botTime = Color(0xFF6A6A6A),
    other = v(0xFFFFFFFF, 0xFFFAFAFA), otherName = Color(0xFF555555), track = Color(0xFFDDDDDD),
    fiveHours = Color(0xFF6B6B6B), sevenDays = Color(0xFF9A9A9A), stale = Color(0xFFC4C4C4),
    chip = Color(0x14000000), warnInk = Color(0xFF6B4500), errInk = Color(0xFF8C1D18), shadow = Color(0x33000000),
)

val Dark = Palette(
    bg = Color(0xFF1B1B1B), ink = Color(0xFFECECEC), muted = Color(0xFFA6A6A6), edge = Color(0x12FFFFFF),
    field = Color(0xFF262626), fieldEdge = Color(0x0FFFFFFF), bar = v(0xFF2B2B2B, 0xFF232323),
    highlight = Color(0x0DFFFFFF), icon = Color(0xFFCFCFCF), go = v(0xFF5E5E5E, 0xFF4E4E4E), onGo = Color(0xFFFFFFFF),
    mine = v(0xFF4A4A4A, 0xFF424242), mineInk = Color(0xFFF2F2F2), mineTime = Color(0xFFBDBDBD),
    bot = v(0xFF363636, 0xFF303030), botName = Color(0xFFDADADA), botTime = Color(0xFFAAAAAA),
    other = v(0xFF2C2C2C, 0xFF282828), otherName = Color(0xFFC2C2C2), track = Color(0xFF333333),
    fiveHours = Color(0xFFBDBDBD), sevenDays = Color(0xFF888888), stale = Color(0xFF555555),
    chip = Color(0x12FFFFFF), warnInk = Color(0xFFF4D490), errInk = Color(0xFFF3B6AE), shadow = Color(0x99000000),
)

val LocalPalette = staticCompositionLocalOf { Light }

@Composable
fun BotTheme(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalPalette provides if (isSystemInDarkTheme()) Dark else Light, content = content)
}
