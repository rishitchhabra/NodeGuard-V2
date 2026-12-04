package com.nodeguard.agent.core

import android.Manifest
import android.app.AppOpsManager
import android.app.NotificationManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.Process
import android.os.UserManager
import android.provider.Settings
import com.nodeguard.agent.AdminReceiver

/** Checks for everything the agent needs, so the wizard and the dashboard can show what is missing. */
object Perms {

    fun usage(ctx: Context): Boolean {
        val ops = ctx.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        @Suppress("DEPRECATION")
        val mode = ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        return if (mode == AppOpsManager.MODE_DEFAULT)
            ctx.checkCallingOrSelfPermission(Manifest.permission.PACKAGE_USAGE_STATS) == PackageManager.PERMISSION_GRANTED
        else mode == AppOpsManager.MODE_ALLOWED
    }

    fun files(ctx: Context): Boolean = when {
        Build.VERSION.SDK_INT >= 30 -> Environment.isExternalStorageManager()
        Build.VERSION.SDK_INT >= 23 ->
            ctx.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        else -> true
    }

    fun overlay(ctx: Context): Boolean = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(ctx)

    fun battery(ctx: Context): Boolean = Build.VERSION.SDK_INT < 23 ||
        (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(ctx.packageName)

    fun notifications(ctx: Context): Boolean = Build.VERSION.SDK_INT < 24 ||
        (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).areNotificationsEnabled()

    /** VPN consent given (VpnService.prepare returns null when we may start the filter). */
    fun vpn(ctx: Context): Boolean = try { VpnService.prepare(ctx) == null } catch (_: Exception) { false }

    fun admin(ctx: Context): ComponentName = ComponentName(ctx, AdminReceiver::class.java)

    fun adminActive(ctx: Context): Boolean = dpm(ctx).isAdminActive(admin(ctx))

    fun deviceOwner(ctx: Context): Boolean =
        Build.VERSION.SDK_INT >= 21 && dpm(ctx).isDeviceOwnerApp(ctx.packageName)

    fun dpm(ctx: Context) = ctx.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager

    /**
     * Device Owner hardening (only when provisioned with the laptop script): the filter becomes an
     * always-on VPN that cannot be changed, and the agent cannot be uninstalled.
     */
    fun applyDeviceOwnerPolicies(ctx: Context) {
        if (!deviceOwner(ctx)) return
        val dpm = dpm(ctx)
        val admin = admin(ctx)
        try {
            if (Build.VERSION.SDK_INT >= 24) dpm.setAlwaysOnVpnPackage(admin, ctx.packageName, false)
            dpm.addUserRestriction(admin, UserManager.DISALLOW_CONFIG_VPN)
            dpm.setUninstallBlocked(admin, ctx.packageName, true)
            // Grant our own runtime permissions silently.
            if (Build.VERSION.SDK_INT >= 23) {
                val perms = mutableListOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
                for (p in perms) try {
                    dpm.setPermissionGrantState(admin, ctx.packageName, p, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
                } catch (_: Exception) {}
            }
        } catch (e: Exception) {
            android.util.Log.w("NG.Perms", "device owner policy failed: ${e.message}")
        }
    }
}
