package com.mageman007.chartview

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.RingtoneManager
import android.os.Build
import android.os.IBinder
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import com.chaquo.python.Python
import java.io.File
import java.io.FileOutputStream
import kotlin.concurrent.thread

class ChartServerService : Service() {

    companion object {
        const val CHANNEL_SERVICE = "chartview_service"
        const val CHANNEL_ALERTS = "chartview_price_alerts"
        const val NOTIF_SERVICE_ID = 1001
        @Volatile var isRunning = false
        @Volatile var serverPort = 8765
    }

    override fun onCreate() {
        super.onCreate()
        createChannels()
        startForeground(NOTIF_SERVICE_ID, buildServiceNotification())
        if (!isRunning) {
            isRunning = true
            extractAssetsOnce()
            startPythonBackend()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            val svcChan = NotificationChannel(
                CHANNEL_SERVICE,
                "ChartView Local Engine",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps Pine Script runtime & live alerts active"
                setShowBadge(false)
            }
            val alertChan = NotificationChannel(
                CHANNEL_ALERTS,
                "Price & Strategy Alerts",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Triggered price & Pine Script alerts"
                enableVibration(true)
            }
            nm.createNotificationChannel(svcChan)
            nm.createNotificationChannel(alertChan)
        }
    }

    private fun buildServiceNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setContentTitle("ChartView Terminal Active")
            .setContentText("Local Pine engine & live alert monitor running")
            .setSmallIcon(android.R.drawable.ic_menu_sort_by_size)
            .setContentIntent(openIntent)
            .setOngoing(true)
            .build()
    }

    private fun extractAssetsOnce() {
        val workspaceDir = File(filesDir, "ChartViewWorkspace")
        val webOut = File(workspaceDir, "web")
        val indOut = File(workspaceDir, "indicator files")
        val pineOut = File(workspaceDir, "pine files")
        val symOut = File(workspaceDir, "symbols files")
        webOut.mkdirs()
        indOut.mkdirs()
        pineOut.mkdirs()
        symOut.mkdirs()

        copyAssetFolder("web", webOut)
        // Populate default built-in indicators if empty
        val bundledInds = File(webOut, "indicator_files")
        if (bundledInds.exists()) {
            bundledInds.listFiles()?.forEach { f ->
                val target = File(indOut, f.name)
                if (!target.exists()) f.copyTo(target, overwrite = false)
            }
        }
    }

    private fun copyAssetFolder(assetPath: String, outDir: File) {
        val list = assets.list(assetPath) ?: return
        if (list.isEmpty()) {
            outDir.parentFile?.mkdirs()
            assets.open(assetPath).use { input ->
                FileOutputStream(outDir).use { output ->
                    input.copyTo(output)
                }
            }
        } else {
            outDir.mkdirs()
            for (child in list) {
                copyAssetFolder("$assetPath/$child", File(outDir, child))
            }
        }
    }

    private fun startPythonBackend() {
        val workspacePath = File(filesDir, "ChartViewWorkspace").absolutePath
        thread(name = "ChartViewPythonServer", isDaemon = true) {
            try {
                val py = Python.getInstance()
                val mod = py.getModule("android_bridge")
                mod.callAttr("start_server", workspacePath, serverPort)
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }

    fun triggerNativeAlert(title: String, message: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val openIntent = PendingIntent.getActivity(
            this, 1,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        val notif = NotificationCompat.Builder(this, CHANNEL_ALERTS)
            .setContentTitle(title)
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setAutoCancel(true)
            .setSound(soundUri)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(openIntent)
            .build()
        nm.notify((System.currentTimeMillis() % 100000).toInt(), notif)

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager
                vm.defaultVibrator.vibrate(VibrationEffect.createOneShot(250, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                @Suppress("DEPRECATION")
                val v = getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v.vibrate(VibrationEffect.createOneShot(250, VibrationEffect.DEFAULT_AMPLITUDE))
                } else {
                    @Suppress("DEPRECATION")
                    v.vibrate(250)
                }
            }
        } catch (_: Exception) {}
    }
}
