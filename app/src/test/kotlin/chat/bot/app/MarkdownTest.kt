package chat.bot.app

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Test

class MarkdownTest {
    /** The first paragraph, with each style and link written around what it covers. */
    private fun shown(markdown: String): String {
        val text = words(parse(markdown).firstChild)
        val marks = text.spanStyles.map { span ->
            val name = when {
                span.item.fontWeight == FontWeight.Bold -> "b"
                span.item.fontStyle == FontStyle.Italic -> "i"
                span.item.textDecoration == TextDecoration.LineThrough -> "s"
                else -> "code"
            }
            Triple(span.start, span.end, name)
        } + text.getLinkAnnotations(0, text.length).map { Triple(it.start, it.end, (it.item as LinkAnnotation.Url).url) }
        return marks.joinToString(" ") { (start, end, name) -> "$name[${text.text.substring(start, end)}]" }.ifEmpty { text.text }
    }

    @Test
    fun stylesAWord() {
        assertEquals("b[34 arquivos do Dropbox]", shown("Organizei **34 arquivos do Dropbox** em seis categorias:"))
        assertEquals("i[a] s[b] code[c *d*]", shown("*a* ~~b~~ `c *d*`"))
        assertEquals("b[tudo isto] i[isto]", shown("**tudo *isto***"))
    }

    @Test
    fun leavesAloneWhatOnlyLooksLikeMarkdown() {
        for (text in listOf("2 * 3 * 4 = 24", "nome_do_arquivo_final.pdf", "de ~5 a ~10 km", "R$ 10,00 < R$ 20,00 & fim", "um\ndois")) {
            assertEquals(text, shown(text))
        }
        // Neither code nor HTML: only odd spaces and a "<".
        assertEquals("depois de quatro espaços", plain("    depois de quatro espaços"))
        assertEquals("<div> é uma etiqueta", plain("<div> é uma etiqueta"))
    }

    @Test
    fun linksWhatTheAppCanOpen() {
        assertEquals("https://a.org/x_y_z[https://a.org/x_y_z]", shown("Veja https://a.org/x_y_z."))
        assertEquals("b[https://a.org] https://a.org[https://a.org]", shown("**https://a.org**"))
        assertEquals("https://a.org[o site]", shown("Veja [o site](https://a.org)."))
        // One link, not one inside the other.
        assertEquals("https://a.org[https://a.org]", shown("[https://a.org](https://a.org)"))
        assertEquals("mailto:ana@a.org[ana@a.org]", shown("<ana@a.org>"))
        assertEquals("https://a.org/x.png[mapa]", shown("![mapa](https://a.org/x.png)"))
        assertEquals("https://a.org/x.png[https://a.org/x.png]", shown("![](https://a.org/x.png)"))
        assertEquals("o contrato (/Empresa/contrato.pdf)", shown("[o contrato](/Empresa/contrato.pdf)"))
        assertEquals("aqui (intent://a#Intent;end)", shown("[aqui](intent://a#Intent;end)"))
    }

    @Test
    fun saysTheTextWithoutTheMarks() {
        val markdown = """
            # Arquivos
            Organizei **34**:

            📁 **Carreira**
            - Currículo
              e recrutamento
            - Perfil
              1. Foto
              2. Texto

            3) três
            4) quatro

            > *citado*

            ---

            ```text
            Oi, **Ana**.
            ```

            | Mês | Valor |
            |---|--:|
            | Jan<br>Fev | `10` |
        """.trimIndent()
        val text = """
            Arquivos
            Organizei 34:
            📁 Carreira
            • Currículo
            e recrutamento
            • Perfil
            1. Foto
            2. Texto
            3) três
            4) quatro
            citado
            Oi, **Ana**.
            Mês · Valor
            Jan
            Fev · 10
        """.trimIndent()
        assertEquals(text, plain(markdown))
    }
}
