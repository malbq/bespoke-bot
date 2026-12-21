package chat.bot.app

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color

/** The prototype's colors (`Main.dc.html` in the prototype artifact), light and dark, following the phone. */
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
    val mine: Brush,
    val mineTime: Color,
    val bot: Brush,
    val botName: Color,
    val botTime: Color,
    val other: Brush,
    val otherName: Color,
    val track: Color,
    val chip: Color,
    val warnInk: Color,
    val errInk: Color,
    val shadow: Color,
) {
    val go: Brush = Brush.verticalGradient(listOf(Color(0xFF5089DC), Color(0xFF3A6CBF)))
    val fiveHours = Color(0xFF3E9A56)
    val sevenDays = Color(0xFF3A70C4)
    val stale = Color(0xFFA9A49A)
}

private fun v(top: Long, bottom: Long) = Brush.verticalGradient(listOf(Color(top), Color(bottom)))

val Light = Palette(
    bg = Color(0xFFEEECE7), ink = Color(0xFF1F1D1A), muted = Color(0xFF5D574D), edge = Color(0x1A000000),
    field = Color(0xFFFFFFFF), fieldEdge = Color(0x17000000), bar = v(0xFFF7F6F2, 0xFFEBE8E2),
    highlight = Color(0xB3FFFFFF), icon = Color(0xFF4A453D), mine = v(0xFF5089DC, 0xFF3A6CBF),
    mineTime = Color(0xFFE3ECFB), bot = v(0xFFFFFAEE, 0xFFF8F0DC), botName = Color(0xFF6E500C),
    botTime = Color(0xFF66552F), other = v(0xFFFFFFFF, 0xFFFAF9F6), otherName = Color(0xFF8A3B12),
    track = Color(0xFFDDD9D0), chip = Color(0x14463720), warnInk = Color(0xFF6B4500), errInk = Color(0xFF8C1D18),
    shadow = Color(0x33000000),
)

val Dark = Palette(
    bg = Color(0xFF1A1B1E), ink = Color(0xFFECE9E3), muted = Color(0xFFA9A49A), edge = Color(0x12FFFFFF),
    field = Color(0xFF24262A), fieldEdge = Color(0x0FFFFFFF), bar = v(0xFF2A2C30, 0xFF222327),
    highlight = Color(0x0DFFFFFF), icon = Color(0xFFCFCBC3), mine = v(0xFF4677C8, 0xFF2F5CA6),
    mineTime = Color(0xFFCBDAF3), bot = v(0xFF34301F, 0xFF2D291C), botName = Color(0xFFE6C77F),
    botTime = Color(0xFFC2B596), other = v(0xFF2F3136, 0xFF2A2C30), otherName = Color(0xFFF2A97E),
    track = Color(0xFF2E3035), chip = Color(0x12FFFFFF), warnInk = Color(0xFFF4D490), errInk = Color(0xFFF3B6AE),
    shadow = Color(0x99000000),
)

val LocalPalette = staticCompositionLocalOf { Light }

@Composable
fun BotTheme(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalPalette provides if (isSystemInDarkTheme()) Dark else Light, content = content)
}
