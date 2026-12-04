#!/usr/bin/env bash
# OPTIONAL laptop setup / hardening for one panel over USB (adb).
# The normal path is the pendrive + on-screen wizard. Use this script when:
#   - a panel's Settings app hides a permission screen (some vendors remove "Usage access"), or
#   - you want Device Owner mode: the web filter can't be switched off and the agent can't be uninstalled.
#
# Usage:
#   ./provision-adb.sh NodeGuard-Agent.apk [nodeguard-setup.json] [--device-owner]
#
# Device Owner only works on a board with NO accounts added (usually right after a factory reset).
set -euo pipefail

APK="${1:?Usage: $0 NodeGuard-Agent.apk [nodeguard-setup.json] [--device-owner]}"
SETUP="${2:-}"
DO=0
for a in "$@"; do [ "$a" = "--device-owner" ] && DO=1; done
[ "$SETUP" = "--device-owner" ] && SETUP=""
PKG=com.nodeguard.agent

command -v adb >/dev/null || { echo "adb not found. Install Android platform-tools first."; exit 1; }
echo "Waiting for the board (enable USB debugging in Developer options and accept the prompt on screen)…"
adb wait-for-device
SDK=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
echo "Connected: $(adb shell getprop ro.product.manufacturer | tr -d '\r') $(adb shell getprop ro.product.model | tr -d '\r'), Android SDK $SDK"

echo "Installing agent…"
adb install -r -g "$APK"

echo "Granting permissions…"
adb shell appops set $PKG GET_USAGE_STATS allow
adb shell appops set $PKG ACTIVATE_VPN allow            # filter starts without the VPN prompt
adb shell appops set $PKG SYSTEM_ALERT_WINDOW allow     # "open now" + messages on screen
[ "$SDK" -ge 30 ] && adb shell appops set $PKG MANAGE_EXTERNAL_STORAGE allow
[ "$SDK" -ge 33 ] && adb shell pm grant $PKG android.permission.POST_NOTIFICATIONS || true
adb shell dumpsys deviceidle whitelist +$PKG >/dev/null 2>&1 || true

if [ "$DO" = 1 ]; then
  echo "Enabling Device Owner mode…"
  if ! adb shell dpm set-device-owner $PKG/.AdminReceiver; then
    echo
    echo "Device Owner failed. Usually this means an account is signed in on the board."
    echo "Remove all accounts (Settings > Accounts) or factory reset, then run again."
    exit 1
  fi
else
  adb shell dpm set-active-admin $PKG/.AdminReceiver >/dev/null 2>&1 || true   # uninstall protection
fi

EXTRA=()
if [ -n "$SETUP" ]; then
  SERVER=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["server"])' "$SETUP")
  CODE=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["enrollCode"])' "$SETUP")
  EXTRA=(--es server "$SERVER" --es code "$CODE")
fi
echo "Opening the setup wizard on the board: type the Board ID and choose the class there."
adb shell am start -n $PKG/.ui.SetupActivity "${EXTRA[@]}" >/dev/null
echo "Done."
