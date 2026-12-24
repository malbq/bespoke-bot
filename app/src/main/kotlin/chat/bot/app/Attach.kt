package chat.bot.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.ImageDecoder
import android.location.Location
import android.location.LocationManager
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
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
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
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

// Attachments on the phone: picking and recording what goes up, showing, playing and opening what came.

private val STAMP = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss")

private fun stamp() = LocalDateTime.now().format(STAMP)

/** What can be attached, as the sheet above the field shows it. */
internal enum class Source(val label: String, val icon: String) {
    CAMERA("Câmera", Icons.CAMERA),
    GALLERY("Galeria", Icons.GALLERY),
    FILE("Arquivo", Icons.FILE),
    PLACE("Local", Icons.PLACE),
}

/**
 * The ways to attach, bound to the screen: each one ends in a message of its own, sent at once. [problem] gets what
 * to tell the person when something fails.
 */
internal class Attacher(
    val pick: (Source) -> Unit,
    val startRecording: () -> Unit,
    val stopRecording: (send: Boolean) -> Unit,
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
            val picked = withContext(Dispatchers.IO) { copyIn(context, uri) }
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

    fun sendPlace() {
        scope.launch {
            val place = currentPlace(context)
            if (place == null) problem("Não deu para saber onde você está.")
            else chat.send("Localização: %.5f, %.5f\nhttps://maps.google.com/?q=%.5f,%.5f".format(Locale.ROOT, place.latitude, place.longitude, place.latitude, place.longitude))
        }
    }
    val placePermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        if (granted.values.any { it }) sendPlace() else problem("Sem permissão de localização.")
    }

    fun record() {
        val file = File(context.cacheDir, "audio-${stamp()}.m4a")
        recorder = runCatching { Recording.start(context, file) }.getOrElse {
            problem("Não deu para gravar.")
            null
        }
    }
    val micPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) record() else problem("Sem permissão do microfone.")
    }

    DisposableEffect(Unit) { onDispose { recorder?.stop() } }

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
                    Source.PLACE ->
                        if (granted(context, Manifest.permission.ACCESS_FINE_LOCATION) || granted(context, Manifest.permission.ACCESS_COARSE_LOCATION)) {
                            sendPlace()
                        } else {
                            placePermission.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
                        }
                }
            } catch (_: ActivityNotFoundException) {
                problem("Nenhum app do aparelho faz isso.")
            }
        },
        startRecording = { if (granted(context, Manifest.permission.RECORD_AUDIO)) record() else micPermission.launch(Manifest.permission.RECORD_AUDIO) },
        stopRecording = { send ->
            val done = recorder
            recorder = null
            if (done != null) {
                val file = done.stop()
                when {
                    file == null -> problem("Não deu para gravar.")
                    !send -> file.delete()
                    else -> sendFile(file, file.name, "audio/mp4")
                }
            }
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

@SuppressLint("MissingPermission")
private suspend fun currentPlace(context: Context): Location? = withContext(Dispatchers.IO) {
    val manager = context.getSystemService(LocationManager::class.java) ?: return@withContext null
    val providers = manager.getProviders(true)
    val provider = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER).firstOrNull { it in providers }
        ?: return@withContext null
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        kotlinx.coroutines.withTimeoutOrNull(15_000) {
            kotlinx.coroutines.suspendCancellableCoroutine { done ->
                manager.getCurrentLocation(provider, null, context.mainExecutor) { done.resumeWith(Result.success(it)) }
            }
        } ?: manager.getLastKnownLocation(provider)
    } else {
        manager.getLastKnownLocation(provider)
    }
}

/** A voice message being recorded, AAC in MPEG-4 (`.m4a`), one of the formats the bot's model takes. */
private class Recording(private val recorder: MediaRecorder, private val file: File, val since: Long) {
    /** The file, or null when it is too short to be anything. */
    fun stop(): File? {
        val long = SystemClock.elapsedRealtime() - since >= 800
        val ok = runCatching { recorder.stop() }.isSuccess
        recorder.release()
        return if (ok && long) file else null.also { file.delete() }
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

/** The four ways to attach, in a row above the field. */
@Composable
internal fun AttachSheet(onPick: (Source) -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
        for (source in Source.entries) {
            Column(
                Modifier
                    .clip(RoundedCornerShape(4.dp))
                    .clickable(role = Role.Button) { onPick(source) }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    Modifier.size(50.dp).shadow(1.dp, CircleShape).clip(CircleShape).background(p.go),
                    contentAlignment = Alignment.Center,
                ) { LineIcon(source.icon, p.onGo, size = 24.dp) }
                Text(source.label, color = p.ink, fontSize = 12.sp)
            }
        }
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
            Modifier.clip(RoundedCornerShape(4.dp)).clickable(role = Role.Button, onClick = onCancel).padding(12.dp),
            color = p.muted,
            fontWeight = FontWeight.SemiBold,
        )
        GoButton(Modifier.size(48.dp), "Enviar áudio", onClick = onSend) { LineIcon(Icons.SEND, p.onGo, size = 20.dp, stroke = 2.2f) }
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
    if (shown != null) {
        Image(
            shown,
            "Foto",
            Modifier
                .width(PHOTO_WIDTH)
                .aspectRatio((shown.width.toFloat() / shown.height).coerceIn(0.5f, 2f))
                .clip(shape)
                .clickable(role = Role.Button) { open(context, chat, file) },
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

/** One voice message plays at a time. */
private object Player {
    var playing by mutableStateOf<String?>(null)
    private var player: MediaPlayer? = null

    fun toggle(id: String, file: File) {
        val was = playing
        stop()
        if (was == id) return
        player = MediaPlayer().apply {
            setDataSource(file.path)
            setOnCompletionListener { Player.stop() }
            prepare()
            start()
        }
        playing = id
    }

    fun stop() {
        player?.release()
        player = null
        playing = null
    }
}

@Composable
private fun Voice(file: FileInfo, chat: Chat, here: Boolean, ink: Color, muted: Color) {
    val seconds by produceState<Long?>(null, file.id, here) {
        value = if (here) withContext(Dispatchers.IO) { length(chat.store.file(file.id)) } else null
    }
    val playing = Player.playing == file.id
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
        Box(Modifier.weight(1f).height(2.dp).background(muted))
        Text(seconds?.let { "Áudio · ${duration(it)}" } ?: "Áudio · ${sizeText(file.size)}", color = muted, fontSize = 12.sp)
    }
}

private fun length(file: File): Long? = runCatching {
    MediaMetadataRetriever().run {
        try {
            setDataSource(file.path)
            extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let { (it + 500) / 1000 }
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
