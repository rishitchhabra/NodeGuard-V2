package com.nodeguard.agent

import android.app.admin.DeviceAdminReceiver
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.nodeguard.agent.core.Outbox
import com.nodeguard.agent.core.Perms
import com.nodeguard.agent.core.Prefs
import com.nodeguard.agent.filter.DnsVpnService

/** Starts the agent after boot, after an app update, and from the 15-minute watchdog alarm. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (!Prefs.enrolled) return
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, "android.intent.action.QUICKBOOT_POWERON" -> Outbox.get(ctx).event("boot")
        }
        AgentService.start(ctx)
        if (!DnsVpnService.running) DnsVpnService.start(ctx)
    }

    companion object { const val ACTION_WATCHDOG = "com.nodeguard.agent.WATCHDOG" }
}

/** Device admin: blocks uninstalling the agent until a handler deactivates it, and enables remote screen lock. */
class AdminReceiver : DeviceAdminReceiver() {
    override fun onEnabled(context: Context, intent: Intent) {
        Perms.applyDeviceOwnerPolicies(context)
    }

    override fun onDisableRequested(context: Context, intent: Intent): CharSequence {
        Outbox.get(context).event("agent_tamper", "Someone tried to turn off the school's uninstall protection")
        return "This board is managed by your school. Turning this off is reported to the school."
    }

    override fun onDisabled(context: Context, intent: Intent) {
        Outbox.get(context).event("agent_tamper", "Uninstall protection was turned off")
    }

    override fun onProfileProvisioningComplete(context: Context, intent: Intent) {
        Perms.applyDeviceOwnerPolicies(context)
    }
}
