package chat.bot.app

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

// Attachments on the phone: picking and recording what goes up, showing, playing and opening what came.

private val STAMP = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")

private fun stamp() = LocalDateTime.now().format(STAMP)

/** What can be attached, as the drawer shows it. */
internal enum class Source(val label: String, val icon: String) {
    CAMERA("Câmera", Icons.CAMERA),
    GALLERY("Galeria", Icons.GALLERY),
    FILE("Arquivo", Icons.FILE),
}

/**
 * The ways to attach, bound to the screen: each one ends in a message of its own, sent at once. [problem] gets what
 * to tell the person when something fails.
 */
internal class Attacher(
    val pick: (Source) -> Unit,
    val startRecording: () -> Unit,
    val sendRecording: () -> Unit,
    val cancelRecording: () -> Unit,
    /** When the recording started, from [SystemClock.elapsedRealtime]; null when not recording. */
    val recordingSince: Long?,
)

@Composable
internal fun rememberAttacher(chat: Chat, problem: (String) -> Unit): Attacher {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var photo by remember { mutableStateOf<File?>(null) }
    var recorder by remember { mutableStateOf<Recording?>(null) }

    fun sendFile(source: File, name: String, mime: String) {
        scope.launch {
            val size = source.length()
            when {
                size == 0L -> problem("O arquivo está vazio.")
                size > FILE_BYTES -> problem("Arquivo grande demais: até ${sizeText(FILE_BYTES)}.")
                else -> chat.send("", listOf(withContext(Dispatchers.IO) { chat.store.adopt(source, name, mime) }))
            }
            source.delete()
        }
    }

    fun sendUri(uri: Uri?) {
        if (uri == null) return
        scope.launch {
            // A big file, or one still in the cloud, takes a while to become a message.
            val slow = launch {
                delay(500)
                problem("Preparando o arquivo…")
            }
            val picked = withContext(Dispatchers.IO) { copyIn(context, uri) }
            slow.cancel()
            if (picked == null) problem("Não deu para ler o arquivo.") else sendFile(picked.first, picked.second, picked.third)
        }
    }

    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken ->
        val file = photo ?: return@rememberLauncherForActivityResult
        photo = null
        if (taken) sendFile(file, "foto-${stamp()}.jpg", "image/jpeg") else file.delete()
    }
    val gallery = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia(), ::sendUri)
    val document = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument(), ::sendUri)

    fun record() {
        if (recorder != null) return
        // Or the microphone would take it too.
        Player.pause()
        val file = File(context.cacheDir, "audio-${stamp()}.m4a")
        recorder = runCatching { Recording.start(context, file) }.getOrElse {
            problem("Não deu para gravar.")
            null
        }
    }
    val micPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) record() else problem("Sem permissão do microfone.")
    }

    DisposableEffect(Unit) { onDispose { recorder?.discard() } }

    return Attacher(
        pick = { source ->
            try {
                when (source) {
                    Source.CAMERA -> {
                        val file = File(context.cacheDir, "camera/foto-${stamp()}.jpg").apply { parentFile?.mkdirs() }
                        photo = file
                        camera.launch(FileProvider.getUriForFile(context, "${context.packageName}.files", file))
                    }
                    Source.GALLERY -> gallery.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    Source.FILE -> document.launch(arrayOf("*/*"))
                }
            } catch (_: ActivityNotFoundException) {
                problem("Nenhum app do aparelho faz isso.")
            }
        },
        startRecording = { if (granted(context, Manifest.permission.RECORD_AUDIO)) record() else micPermission.launch(Manifest.permission.RECORD_AUDIO) },
        sendRecording = {
            val done = recorder
            recorder = null
            when {
                done == null -> {}
                done.short() -> {
                    done.discard()
                    problem("Áudio curto demais: grave pelo menos 1 segundo.")
                }
                else -> done.stop()?.let { sendFile(it, it.name, "audio/mp4") } ?: problem("Não deu para gravar.")
            }
        },
        cancelRecording = {
            recorder?.discard()
            recorder = null
        },
        recordingSince = recorder?.since,
    )
}

private fun granted(context: Context, permission: String) =
    ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

/** A picked document copied into the cache: the file, its name and its type. */
private fun copyIn(context: Context, uri: Uri): Triple<File, String, String>? {
    val resolver = context.contentResolver
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
    } ?: "arquivo"
    val mime = resolver.getType(uri) ?: "application/octet-stream"
    val temp = File.createTempFile("pick", null, context.cacheDir)
    return runCatching {
        resolver.openInputStream(uri)!!.use { input -> temp.outputStream().use { input.copyTo(it) } }
        Triple(temp, name, mime)
    }.getOrElse {
        temp.delete()
        null
    }
}

/** A voice message being recorded, AAC in MPEG-4 (`.m4a`), one of the formats the bot's model takes. */
private class Recording(private val recorder: MediaRecorder, private val file: File, val since: Long) {
    /** Too short to be anything: a slip of the finger. */
    fun short() = SystemClock.elapsedRealtime() - since < 1_000

    /** The file, or null when the phone could not record it. */
    fun stop(): File? {
        val ok = runCatching { recorder.stop() }.isSuccess
        recorder.release()
        return if (ok) file else null.also { file.delete() }
    }

    fun discard() {
        stop()?.delete()
    }

    companion object {
        fun start(context: Context, file: File): Recording {
            @Suppress("DEPRECATION")
            val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(context) else MediaRecorder()
            recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            recorder.setAudioEncodingBitRate(64_000)
            recorder.setAudioSamplingRate(44_100)
            recorder.setOutputFile(file.path)
            recorder.prepare()
            recorder.start()
            return Recording(recorder, file, SystemClock.elapsedRealtime())
        }
    }
}

/** The ways to attach, in a drawer over the conversation, which stays where it is. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AttachDrawer(onClose: () -> Unit, onPick: (Source) -> Unit) {
    val p = LocalPalette.current
    val state = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.Hidden, SheetValue.Expanded))
    val scope = rememberCoroutineScope()
    ModalBottomSheet(
        onClose,
        sheetState = state,
        containerColor = p.raised,
        dragHandle = { BottomSheetDefaults.DragHandle(color = p.fieldEdge) },
    ) {
        for (source in Source.entries) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) {
                        scope.launch { state.hide() }.invokeOnCompletion { onClose() }
                        onPick(source)
                    }
                    .heightIn(min = 56.dp)
                    .padding(horizontal = 24.dp),
                horizontalArrangement = Arrangement.spacedBy(16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                LineIcon(source.icon, p.icon, size = 24.dp)
                Text(source.label, color = p.ink, fontSize = 16.sp)
            }
        }
        Spacer(Modifier.height(8.dp))
    }
}

/** The recording in place of the field: how long it is, cancel, send. */
@Composable
internal fun RecordingRow(since: Long, onCancel: () -> Unit, onSend: () -> Unit) {
    val p = LocalPalette.current
    val elapsed by produceState(0L, since) {
        while (true) {
            value = (SystemClock.elapsedRealtime() - since) / 1000
            delay(250)
        }
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(10.dp).clip(CircleShape).background(p.errInk))
        Text(
            "Gravando áudio · ${duration(elapsed)}",
            Modifier.weight(1f).padding(start = 8.dp).semantics { contentDescription = "Gravando áudio" },
            color = p.ink,
            fontWeight = FontWeight.SemiBold,
        )
        Text(
            "Cancelar",
            Modifier.clip(CircleShape).clickable(role = Role.Button, onClick = onCancel).padding(12.dp),
            color = p.muted,
            fontWeight = FontWeight.SemiBold,
        )
        GoButton(Modifier.size(48.dp), "Enviar áudio", shape = CircleShape, onClick = onSend) { LineIcon(Icons.SEND, p.onGo, size = 20.dp, stroke = 2.2f) }
    }
}

private fun duration(seconds: Long) = "%d:%02d".format(seconds / 60, seconds % 60)

/** A file in a bubble: a photo, a voice message, or anything else as its name and size. */
@Composable
internal fun Attachment(file: FileInfo, chat: Chat, ink: Color, muted: Color) {
    val context = LocalContext.current
    // Only what is about this file: every attachment on the screen would redraw for each other's download.
    val loading by remember(file.id) { chat.downloading.map { file.id in it }.distinctUntilChanged() }.collectAsState(false)
    val state by chat.connection.state.collectAsState()
    val here = remember(file.id, loading) { !loading && chat.store.has(file) }
    val online = state is ConnectionState.Online
    // Photos and voice come down by themselves; anything else when tapped.
    val automatic = file.mime.startsWith("image/") || file.mime.startsWith("audio/")
    LaunchedEffect(file.id, online, here) { if (automatic && online && !here) chat.fetch(file) }
    when {
        file.mime.startsWith("image/") -> Photo(file, chat, here, loading)
        file.mime.startsWith("audio/") -> Voice(file, chat, here, ink, muted)
        else -> Row(
            Modifier
                .widthIn(min = 200.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(ink.copy(alpha = 0.07f))
                .clickable(role = Role.Button) { if (here) open(context, chat, file) else if (online) chat.fetch(file) }
                .padding(8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            LineIcon(if (here) Icons.FILE else Icons.DOWN, ink, size = 28.dp, stroke = 1.5f)
            Column {
                Text(file.name, color = ink, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
                Text(
                    if (loading) "Baixando… · ${sizeText(file.size)}" else "${kind(file)} · ${sizeText(file.size)}",
                    color = muted,
                    fontSize = 12.sp,
                )
            }
        }
    }
}

private fun kind(file: FileInfo): String {
    val ext = file.name.substringAfterLast('.', "").uppercase()
    return when {
        file.mime == "application/pdf" -> "PDF"
        ext.isNotEmpty() && ext.length <= 5 -> ext
        else -> "Arquivo"
    }
}

@Composable
private fun Photo(file: FileInfo, chat: Chat, here: Boolean, downloading: Boolean) {
    val p = LocalPalette.current
    val context = LocalContext.current
    val width = with(LocalDensity.current) { PHOTO_WIDTH.roundToPx() }
    // One already read shows from the first frame: coming back to the chat, nothing blinks or changes size.
    val bitmap by produceState(if (here) pictures.get(file.id) else null, file.id, here) {
        value = if (here) withContext(Dispatchers.IO) { picture(file.id, chat.store.file(file.id), width) } else null
    }
    val shape = RoundedCornerShape(8.dp)
    val shown = bitmap
    // One that just arrived fades in over the gray that kept its place.
    val alpha = remember(file.id) { Animatable(if (shown == null) 0f else 1f) }
    LaunchedEffect(file.id, shown != null) { if (shown != null) alpha.animateTo(1f, tween(ENTER_MS, easing = EASE_OUT)) }
    if (shown != null) {
        Image(
            shown,
            "Foto",
            Modifier
                .width(PHOTO_WIDTH)
                .aspectRatio((shown.width.toFloat() / shown.height).coerceIn(0.5f, 2f))
                .clip(shape)
                .background(p.chip)
                .clickable(role = Role.Button) { open(context, chat, file) }
                .graphicsLayer { this.alpha = alpha.value },
            contentScale = ContentScale.Crop,
        )
    } else {
        Box(Modifier.width(PHOTO_WIDTH).height(160.dp).clip(shape).background(p.chip), contentAlignment = Alignment.Center) {
            Text(if (downloading) "Baixando foto…" else "Foto · ${sizeText(file.size)}", color = p.muted, fontSize = 12.sp)
        }
    }
}

private val PHOTO_WIDTH = 240.dp

/** Photos read, up to an eighth of the memory the app may use. */
private val pictures = object : LruCache<String, ImageBitmap>((Runtime.getRuntime().maxMemory() / 8).toInt()) {
    override fun sizeOf(key: String, value: ImageBitmap) = value.asAndroidBitmap().allocationByteCount
}

/** A photo in the size it shows: a whole one takes tens of MB and a stutter. In the graphics memory, ready to draw. */
private fun picture(id: String, file: File, width: Int): ImageBitmap? {
    pictures.get(id)?.let { return it }
    val bitmap = runCatching {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ ->
            // A wide photo is cropped to half its height, so it needs more width than it shows.
            val scale = maxOf(width / info.size.width.toFloat(), width / 2f / info.size.height).coerceAtMost(1f)
            decoder.setTargetSize((info.size.width * scale).toInt().coerceAtLeast(1), (info.size.height * scale).toInt().coerceAtLeast(1))
        }
    }.getOrNull() ?: return null
    return bitmap.asImageBitmap().also { pictures.put(id, it) }
}

/** One voice message at a time, playing or paused where it was. */
private object Player {
    var current by mutableStateOf<String?>(null)
        private set
    var playing by mutableStateOf(false)
        private set
    private var player: MediaPlayer? = null

    /** Where the current one is, in milliseconds. */
    val position get() = player?.currentPosition ?: 0

    fun toggle(id: String, file: File) {
        when {
            current != id -> {
                stop()
                player = MediaPlayer().apply {
                    setDataSource(file.path)
                    setOnCompletionListener { Player.stop() }
                    prepare()
                    start()
                }
                current = id
                playing = true
            }
            playing -> pause()
            else -> {
                player?.start()
                playing = true
            }
        }
    }

    fun pause() {
        if (playing) player?.pause()
        playing = false
    }

    private fun stop() {
        player?.release()
        player = null
        current = null
        playing = false
    }
}

@Composable
private fun Voice(file: FileInfo, chat: Chat, here: Boolean, ink: Color, muted: Color) {
    val length by produceState<Long?>(null, file.id, here) {
        value = if (here) withContext(Dispatchers.IO) { length(chat.store.file(file.id)) } else null
    }
    val current = Player.current == file.id
    val playing = current && Player.playing
    val position = remember(file.id) { mutableIntStateOf(0) }
    LaunchedEffect(current, playing) {
        position.intValue = if (current) Player.position else 0
        while (playing) withFrameNanos { position.intValue = Player.position }
    }
    val seconds by remember(file.id) { derivedStateOf { position.intValue / 1000L } }
    Row(
        Modifier
            .widthIn(min = 200.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(enabled = here, role = Role.Button) { runCatching { Player.toggle(file.id, chat.store.file(file.id)) } }
            .padding(8.dp)
            .semantics(mergeDescendants = true) { contentDescription = if (playing) "Pausar áudio" else "Tocar áudio" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        LineIcon(if (playing) Icons.PAUSE else Icons.PLAY, if (here) ink else muted, filled = true)
        // How much was heard, read while drawing: it moves on every frame.
        Canvas(Modifier.weight(1f).height(4.dp)) {
            val heard = size.width * (position.intValue / (length ?: 0L).coerceAtLeast(1L).toFloat()).coerceIn(0f, 1f)
            drawLine(muted.copy(alpha = 0.5f), Offset(0f, center.y), Offset(size.width, center.y), 2.dp.toPx())
            if (heard > 0f) drawLine(ink, Offset(0f, center.y), Offset(heard, center.y), size.height)
        }
        val total = length?.let { duration((it + 500) / 1000) }
        Text(
            if (total == null) "Áudio · ${sizeText(file.size)}" else if (current) "${duration(seconds)} / $total" else "Áudio · $total",
            color = muted,
            fontSize = 12.sp,
        )
    }
}

/** In milliseconds. */
private fun length(file: File): Long? = runCatching {
    MediaMetadataRetriever().run {
        try {
            setDataSource(file.path)
            extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
        } finally {
            release()
        }
    }
}.getOrNull()

/** Hands the file to an app that shows it, as a copy under its own name: the app shows the name it gets. */
private fun open(context: Context, chat: Chat, file: FileInfo) {
    val dir = File(context.cacheDir, "open").apply {
        deleteRecursively()
        mkdirs()
    }
    val named = File(dir, file.name.replace('/', '_').ifBlank { "arquivo" })
    runCatching { chat.store.file(file.id).copyTo(named) }.onFailure { return }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", named)
    val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, file.mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    try {
        context.startActivity(Intent.createChooser(intent, file.name))
    } catch (_: ActivityNotFoundException) {
    }
}
