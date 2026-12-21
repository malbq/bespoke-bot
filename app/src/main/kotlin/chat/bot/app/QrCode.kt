package chat.bot.app

import android.content.Context
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning

/**
 * Reads a QR Code with Google Play Services' reader: its own camera screen, with no camera permission for the app.
 * [onText] gets what the code says; [onFail] runs when the reader cannot open. Going back calls neither.
 */
fun scanQrCode(context: Context, onText: (String) -> Unit, onFail: () -> Unit) {
    val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
    GmsBarcodeScanning.getClient(context, options)
        .startScan()
        .addOnSuccessListener { barcode -> barcode.rawValue?.let(onText) }
        .addOnFailureListener { onFail() }
}
