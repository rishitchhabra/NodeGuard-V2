package com.nodeguard.agent

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import com.nodeguard.agent.core.Prefs
import com.nodeguard.agent.filter.Policy
import com.nodeguard.agent.update.Updater

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        instance = this
        Prefs.init(this)
        Policy.load(this)
        Updater.init(this)
        if (Build.VERSION.SDK_INT >= 26) {
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(CH_SERVICE, "Board management", NotificationManager.IMPORTANCE_MIN).apply {
                    setShowBadge(false)
                    description = "Keeps the board connected to the school"
                })
            nm.createNotificationChannel(
                NotificationChannel(CH_MESSAGE, "Messages from the school", NotificationManager.IMPORTANCE_HIGH))
            nm.createNotificationChannel(
                NotificationChannel(CH_UPDATE, "App updates", NotificationManager.IMPORTANCE_DEFAULT).apply { setSound(null, null) })
        }
    }

    companion object {
        const val CH_SERVICE = "service"
        const val CH_MESSAGE = "messages"
        const val CH_UPDATE = "updates"
        lateinit var instance: App
            private set
    }
}
