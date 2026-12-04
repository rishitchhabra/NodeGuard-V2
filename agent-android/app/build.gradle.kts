import java.text.SimpleDateFormat
import java.util.Date
import java.util.TimeZone

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Build number goes up by itself on every build (year + day of year + time, UTC), e.g. 263371530 = 2026, day 337, 15:30.
// Boards only install a higher build than they run. Override with: ./gradlew assembleRelease -PbuildNumber=123
val buildNumber: Int = (findProperty("buildNumber") as String?)?.toInt()
    ?: SimpleDateFormat("yyDDDHHmm").apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date()).toInt()

android {
    namespace = "com.nodeguard.agent"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.nodeguard.agent"
        minSdk = 21          // Android 5.0+ : covers old and new interactive panels
        targetSdk = 34
        versionCode = buildNumber
        versionName = (findProperty("versionName") as String?) ?: "2.4.0"   // change this by hand for each release you announce
        // The school server is built into the APK, so no setup file is needed. Override with -PserverUrl=https://...
        val serverUrl = (findProperty("serverUrl") as String?) ?: "https://boards.gispilibhit.com"
        buildConfigField("String", "SERVER_URL", "\"$serverUrl\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // Signed with the debug key so the APK installs from a pendrive without extra setup.
            // Replace with your own keystore before wide rollout (updates must use the same key).
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    lint {
        // Panels run many Android versions; all newer APIs are guarded at runtime.
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    // The only third-party library: battle-tested HTTP + WebSocket client (~800 KB before shrinking).
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
