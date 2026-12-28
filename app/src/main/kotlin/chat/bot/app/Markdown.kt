package chat.bot.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextIndent
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.Link
import org.commonmark.node.ListBlock
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.Parser
import org.commonmark.node.Text as Words

// The bot writes in Markdown: commonmark reads it, and this draws it. What people type stays as they typed it.

/** Without indented code and blocks of HTML: in a chat, those are a list with odd spaces and a text with a "<". */
private val PARSER: Parser = Parser.builder()
    .extensions(listOf(TablesExtension.create(), StrikethroughExtension.builder().requireTwoTildes(true).build()))
    .enabledBlockTypes(
        setOf(Heading::class.java, ListBlock::class.java, BlockQuote::class.java, FencedCodeBlock::class.java, ThematicBreak::class.java),
    )
    .build()

internal fun parse(markdown: String): Node = PARSER.parse(markdown)

internal fun Node.children(): List<Node> = generateSequence(firstChild) { it.next }.toList()

private val LINK = TextLinkStyles(SpanStyle(textDecoration = TextDecoration.Underline))

/** What a tap may open. Anything else a link points at is only text: a path, or another app's private scheme. */
private val OPENS = Regex("""(https?://|mailto:|tel:).+""", RegexOption.IGNORE_CASE)
private val LINE_BREAK = Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE)

/** A text with its addresses as links. */
internal fun AnnotatedString.Builder.appendLinked(text: String) {
    val start = length
    append(text)
    for (range in links(text)) addLink(LinkAnnotation.Url(text.substring(range), LINK), start + range.first, start + range.last + 1)
}

/** The text of a paragraph, a heading or a cell, with its styles and links. [code] is what goes behind code. */
internal fun words(block: Node, code: Color = Color.Unspecified): AnnotatedString = buildAnnotatedString { appendInside(block, code) }

private fun AnnotatedString.Builder.appendInside(parent: Node, code: Color, inLink: Boolean = false) {
    fun inside(node: Node) = appendInside(node, code, inLink)
    for (node in parent.children()) {
        when (node) {
            is Words -> if (inLink) append(node.literal) else appendLinked(node.literal)
            // In a chat, a new line is one: Markdown would join the two.
            is SoftLineBreak, is HardLineBreak -> append('\n')
            is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { inside(node) }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { inside(node) }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { inside(node) }
            is Code -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, fontSize = 0.9.em, background = code)) { append(node.literal) }
            is Link -> appendLink(node, node.destination, code)
            // Not loaded: its address could tell whoever wrote it that somebody read the message.
            is Image -> appendLink(node, node.destination, code)
            is HtmlInline -> append(if (LINE_BREAK.matches(node.literal)) "\n" else node.literal)
            else -> inside(node)
        }
    }
}

private fun AnnotatedString.Builder.appendLink(node: Node, destination: String, code: Color) {
    val start = length
    if (OPENS.matches(destination)) {
        withLink(LinkAnnotation.Url(destination, LINK)) {
            appendInside(node, code, inLink = true)
            if (length == start) append(destination)
        }
    } else {
        appendInside(node, code, inLink = true)
        if (toAnnotatedString().text.substring(start) != destination) append(" ($destination)")
    }
}

/** What marks each item of a list, with the space after it. */
private fun marker(list: ListBlock, index: Int): String =
    if (list is OrderedList) "${(list.markerStartNumber ?: 1) + index}${list.markerDelimiter ?: "."} " else "• "

/** The same without any mark, for what shows or says only text: notifications and screen readers. */
internal fun plain(markdown: String): String = plain(parse(markdown))

private fun plain(node: Node): String = when (node) {
    is Paragraph, is Heading, is TableCell -> words(node).text
    is FencedCodeBlock -> node.literal.trimEnd()
    is ListBlock -> node.children().mapIndexed { i, item -> marker(node, i) + plain(item) }.joinToString("\n")
    is TableBlock -> rows(node).joinToString("\n") { row -> row.joinToString(" · ", transform = ::plain) }
    else -> node.children().map(::plain).filter { it.isNotEmpty() }.joinToString("\n")
}

private fun rows(table: TableBlock): List<List<TableCell>> =
    table.children().flatMap { part -> part.children().map { row -> row.children().filterIsInstance<TableCell>() } }

private val BODY = TextStyle(fontSize = 16.sp, lineHeight = 22.sp)

@Composable
internal fun Markdown(text: String) = Blocks(remember(text) { parse(text) }.children())

@Composable
private fun Blocks(nodes: List<Node>, modifier: Modifier = Modifier) {
    Column(modifier) {
        nodes.forEachIndexed { i, node -> Block(node, Modifier.padding(top = gap(nodes.getOrNull(i - 1), node))) }
    }
}

/**
 * A title and the line that opens a list stay close to what they introduce. All well under the space between two messages
 * ([GROUP_GAP]), or a long answer would seem to be several.
 */
private fun gap(before: Node?, node: Node): Dp = when {
    before == null -> 0.dp
    before is Heading || (before is Paragraph && node is ListBlock) -> 4.dp
    node is Heading -> 16.dp
    else -> 10.dp
}

@Composable
private fun Block(node: Node, modifier: Modifier) {
    val p = LocalPalette.current
    when (node) {
        is Paragraph -> Prose(words(node, p.chip), modifier)
        is Heading -> {
            val size = when (node.level) {
                1 -> 20.sp
                2 -> 18.sp
                else -> 16.sp
            }
            Prose(words(node, p.chip), modifier, TextStyle(fontSize = size, lineHeight = size * 1.35f, fontWeight = FontWeight.Bold))
        }
        is ListBlock -> Column(modifier) {
            node.children().forEachIndexed { i, item ->
                Item(item.children(), marker(node, i), Modifier.padding(top = if (i == 0) 0.dp else if (node.isTight) 4.dp else 10.dp))
            }
        }
        // Lines wrap: what comes in one is more often a message to copy than code. An outline, for a filled box is a person
        // speaking.
        is FencedCodeBlock -> Prose(
            AnnotatedString(node.literal.trimEnd()),
            modifier.fillMaxWidth().border(1.dp, p.line, RoundedCornerShape(4.dp)).padding(horizontal = 12.dp, vertical = 9.dp),
            TextStyle(fontFamily = FontFamily.Monospace, fontSize = 14.sp, lineHeight = 20.sp),
        )
        is BlockQuote -> Blocks(
            node.children(),
            modifier.drawBehind { drawRect(p.fieldEdge, size = Size(3.dp.toPx(), size.height)) }.padding(start = 13.dp),
        )
        is TableBlock -> Table(rows(node), modifier)
        // Short: a line across the screen is where another message begins.
        is ThematicBreak -> Box(modifier.fillMaxWidth().padding(vertical = 4.dp), Alignment.Center) { Box(Modifier.size(48.dp, 1.dp).background(p.fieldEdge)) }
        else -> Blocks(node.children(), modifier)
    }
}

@Composable
private fun Prose(text: AnnotatedString, modifier: Modifier = Modifier, style: TextStyle = BODY) {
    Text(text, modifier, color = LocalPalette.current.ink, style = style)
}

/** The marker is in the text of the item, to be copied with it; everything else in the item starts where that text does. */
@Composable
private fun Item(nodes: List<Node>, marker: String, modifier: Modifier) {
    val measurer = rememberTextMeasurer()
    // A space at the end of a line is not measured; one that does not break is.
    val wide = measurer.measure(marker.replace(' ', '\u00A0'), BODY).size.width
    val indent = with(LocalDensity.current) { wide.toDp() }
    val opening = nodes.firstOrNull() as? Paragraph
    val text = opening?.let { words(it, LocalPalette.current.chip) } ?: AnnotatedString("")
    // Only the first line of a text can hang: what comes after a line break goes in a text of its own.
    val end = text.indexOf('\n').let { if (it < 0) text.length else it }
    Column(modifier) {
        Prose(
            AnnotatedString(marker) + text.subSequence(0, end),
            style = BODY.copy(textIndent = TextIndent(restLine = with(LocalDensity.current) { indent.toSp() })),
        )
        val inside = Modifier.padding(start = indent)
        if (end < text.length) Prose(text.subSequence(end + 1, text.length), inside)
        val rest = if (opening == null) nodes else nodes.drop(1)
        if (rest.isNotEmpty()) Blocks(rest, inside.padding(top = gap(opening, rest.first())))
    }
}

/**
 * Each column as wide as what it holds. When they do not fit, the widest ones wrap, down to a width that still reads
 * well; past that, the table scrolls sideways.
 */
@Composable
private fun Table(rows: List<List<TableCell>>, modifier: Modifier) {
    val p = LocalPalette.current
    val columns = rows.first().size
    Layout(
        content = {
            rows.forEachIndexed { i, row ->
                row.forEachIndexed { column, cell ->
                    val align = when (cell.alignment) {
                        TableCell.Alignment.RIGHT -> TextAlign.End
                        TableCell.Alignment.CENTER -> TextAlign.Center
                        else -> TextAlign.Start
                    }
                    val line = if (i == 0) Modifier else Modifier.drawBehind { drawLine(p.line, Offset.Zero, Offset(size.width, 0f), 1.dp.toPx()) }
                    Prose(
                        words(cell, p.chip),
                        line.padding(start = if (column == 0) 0.dp else 14.dp, top = 6.dp, bottom = 6.dp),
                        TextStyle(fontSize = 15.sp, lineHeight = 20.sp, textAlign = align, fontWeight = if (cell.isHeader) FontWeight.Bold else null),
                    )
                }
            }
        },
        modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
    ) { cells, constraints ->
        // What scrolls has no maximum width; the minimum is the screen's, from fillMaxWidth.
        val room = constraints.minWidth
        val byColumn = List(columns) { column -> cells.filterIndexed { i, _ -> i % columns == column } }
        val whole = byColumn.map { column -> column.maxOf { it.maxIntrinsicWidth(Constraints.Infinity) } }
        val word = byColumn.map { column -> column.maxOf { it.minIntrinsicWidth(Constraints.Infinity) } }
        fun widths(limit: Int) = List(columns) { whole[it].coerceAtMost(maxOf(limit, word[it])) }
        val narrowest = 120.dp.roundToPx()
        val limit = (room downTo narrowest step 4.dp.roundToPx()).firstOrNull { widths(it).sum() <= room } ?: narrowest
        val widths = widths(limit)
        val lines = cells.chunked(columns).map { row ->
            // The whole row as tall as its tallest cell, for the line above it to be one.
            val height = row.withIndex().maxOf { (column, cell) -> cell.maxIntrinsicHeight(widths[column]) }
            row.mapIndexed { column, cell -> cell.measure(Constraints.fixed(widths[column], height)) }
        }
        layout(maxOf(widths.sum(), room), lines.sumOf { it.first().height }) {
            var y = 0
            for (line in lines) {
                var x = 0
                for (cell in line) {
                    cell.place(x, y)
                    x += cell.width
                }
                y += line.first().height
            }
        }
    }
}
