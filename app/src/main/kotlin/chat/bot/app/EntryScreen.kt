package chat.bot.app

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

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
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            FieldLabel("Seu nome")
            BoxField(
                name,
                { name = it },
                "Seu nome",
                enabled = !joining,
                keyboard = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Next),
            )
        }
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            FieldLabel("Link de pareamento")
            BoxField(
                link,
                { link = it },
                "Link de pareamento",
                enabled = !joining,
                keyboard = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                actions = KeyboardActions(onGo = { if (canEnter) enter() }),
            )
        }
        GoButton(Modifier.fillMaxWidth().height(48.dp), enabled = !joining, onClick = { if (link.isBlank()) scan() else enter() }) {
            GoText(
                when {
                    joining -> "Entrando…"
                    link.isNotBlank() -> "Entrar"
                    else -> "Ler o QR Code"
                },
            )
        }
        if (message != null) Text(message, color = p.errInk, fontSize = 13.sp)
    }
}
