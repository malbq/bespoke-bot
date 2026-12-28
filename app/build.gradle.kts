import com.google.gms.googleservices.GoogleServicesPlugin.MissingGoogleServicesStrategy

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.google.services)
}

// The app's version, as major.minor.patch. deploy/app.sh sends each one once.
val appVersion = "0.2.0"

android {
    namespace = "chat.bot.app"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        // For good: Google Play ties the app to it. Another installation of the bot needs its own.
        applicationId = "dev.malbq.bot"
        minSdk = 29
        targetSdk = 37
        versionName = appVersion
        // Google Play wants a whole number that only grows: 1.2.3 is 1002003.
        versionCode = appVersion.split(".").map { it.toInt() }.let { (major, minor, patch) ->
            require(minor < 1000 && patch < 1000) { "version $appVersion does not fit in versionCode" }
            major * 1_000_000 + minor * 1_000 + patch
        }
    }

    // The key that proves to Google Play who sends the app; Google signs what people install. It is in this machine's
    // ~/.gradle/gradle.properties. Without it, the debug key, which installs by hand.
    val upload = providers.gradleProperty("botUploadKeystore").orNull?.let { path ->
        signingConfigs.create("upload") {
            storeFile = file(path)
            storePassword = providers.gradleProperty("botUploadPassword").get()
            keyAlias = "upload"
            keyPassword = storePassword
        }
    }

    buildTypes {
        // The app being developed sits next to the one people use, with its own data and pairing.
        debug {
            applicationIdSuffix = ".dev"
            // Built as the one people get, or it would feel much slower than it is.
            isDebuggable = false
        }
        release { signingConfig = upload ?: signingConfigs.getByName("debug") }
        configureEach {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures {
        compose = true
    }

    // Lint runs in `./gradlew check`; a warning fails it too. Off: the checks that fail by themselves as time passes.
    lint {
        warningsAsErrors = true
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion")
    }
}

// google-services.json is the installation's Firebase project, outside git. Without it the app builds, with no push.
googleServices { missingGoogleServicesStrategy = MissingGoogleServicesStrategy.WARN }

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    debugImplementation(libs.compose.ui.tooling)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.noise.java)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.commonmark)
    implementation(libs.commonmark.tables)
    implementation(libs.commonmark.strikethrough)
    implementation(libs.code.scanner)
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.messaging)

    testImplementation(libs.junit)
}
