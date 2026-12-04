# Gyan Smart Class: control for Android interactive panels

Built for Gyan International School. The dashboard runs at **https://boards.gispilibhit.com**. (Internally the project is still called NodeGuard; the Android package ID is `com.nodeguard.agent` and must not change, or boards can't update.)

One dashboard to manage every smart board in the school, whatever the brand or Android version (5.0 and up).

| | |
|---|---|
| **Website blocking** | Per school, per class, per board. Changes reach boards in under a second. |
| **Monitoring & audit** | Current app (live), app usage history with time, screen on/off, apps installed/removed, USB drives, files opened/created/deleted, blocked-site attempts, tamper alerts. CSV export. |
| **Remote content** | Upload once, send to classes (e.g. 10-A … 10-D) or single boards into subject folders. Downloads resume if Wi-Fi drops and are checksum-verified. |
| **Teacher access** | **Gyan Smart Class** app: a desktop of subject folders and file icons, NEW badges, one tap to open, works offline. Plus **Open now** from the dashboard. |
| **Light** | One small background service, DNS-only filter, no Google services needed. Only dependency: OkHttp. |

```
 Board agent (APK) ══ WebSocket (board dials out, server pushes instantly) ══▶ NodeGuard server (VPS)
                                                                                    ▲
                                                                     Handler dashboard (browser)
```

## Repository layout

```
server/            Node.js server + dashboard (only dependency: ws). SQLite built into Node.
  src/server.js    REST API, enrollment, file download (resumable), exports
  src/hub.js       WebSocket push hub (boards + live dashboard)
  src/policy.js    Rule resolution: All boards → Class → Board (most specific wins)
  public/          Dashboard (plain HTML/JS, no build step)
  tools/sim-board.mjs   Simulated board for testing without hardware
agent-android/     Kotlin agent app (minSdk 21 / Android 5.0, targetSdk 34)
deploy/            docker-compose + Caddy (automatic HTTPS) + systemd alternative
tools/provision-adb.sh  Optional laptop setup / Device Owner hardening
```

---

## 1. Put the server on your VPS

Needs: a VPS with Docker, and a domain (e.g. `boards.myschool.in`) with an A record pointing at the VPS.

```bash
git clone <this repo> nodeguard && cd nodeguard/deploy
cp .env.example .env      # set DOMAIN, NODEGUARD_ADMIN_EMAIL and the Google client
docker compose up -d
```

Open `https://boards.myschool.in` and click **Sign in with Google** with the `NODEGUARD_ADMIN_EMAIL` account (there is no password login). Caddy gets the HTTPS certificate automatically. Back up `deploy/data/` (database + uploaded files).

Without Docker you need Node.js 22.13 or newer: `cd server && npm install && npm start`, with any reverse proxy for HTTPS (see `deploy/nodeguard.service`).

**First steps in the dashboard**
1. **Classes**: click **New section** and type `10-A, 10-B, 10-C, 10-D` (or `10-Red, 10-Purple`). Sections that start with a class number go into a **Class 10** group automatically. Use **New group** for others (e.g. Labs), and **Edit** to move a section.
2. **Settings → Board brands**: add the panel brands the school has (brands typed during setup are added automatically).
3. **Settings → Handler PIN**: note the PIN. Handlers type it on each board during setup.
4. **Board app**: upload the APK once (see below). After that, boards download it from `<server>/app`.

### Google sign-in (the only way to sign in)

The dashboard has no username/password login. Handlers click **Sign in with Google**; only Google accounts listed under **Settings → Handlers** get in (only `@gmail.com` accounts for now). The main admin is set by `NODEGUARD_ADMIN_EMAIL` and is always kept as a handler.

One-time Google Cloud setup (already done for boards.gispilibhit.com):
1. [Google Cloud Console](https://console.cloud.google.com/) → new project → **Google Auth Platform → Get started**: app name, support email, audience **External**, **Create**, then **Audience → Publish app**.
2. **Clients → Create client** → *Web application* → *Authorized redirect URIs*: `https://<your server>/api/auth/google/callback`. Copy the Client ID and secret.
3. On the server: `node tools/handler.mjs google <client-id> <client-secret> gmail.com` (or set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_DOMAIN`).

**Server tool (over SSH), also the way back in if Google sign-in ever breaks:**
```bash
cd /opt/nodeguard-boards/app
sudo -u ngboards NODEGUARD_DATA=/opt/nodeguard-boards/data /opt/node22/bin/node tools/handler.mjs list
#   … add you@gmail.com | remove you@gmail.com | google <id> <secret> [domain] | google-domain gispilibhit.edu.in
```

## 2. Build the board app (APK)

Open `agent-android/` in **Android Studio** (it supplies Gradle and the SDK), then go to *Build → Build APK(s)*, or from a terminal:

```bash
cd agent-android
export JAVA_HOME=/opt/homebrew/opt/openjdk@21   # JDK 17 or 21 (newer JDKs are not supported by Gradle 8.13)
./gradlew assembleRelease                        # add -PserverUrl=https://other.server to build for another server
# APK: agent-android/app/build/outputs/apk/release/app-release.apk
```

The school server address is **built into the APK** (`https://boards.gispilibhit.com`), so there is no setup file. Upload the APK in the dashboard under **Board app → Upload new version**.

The release build is signed with this computer's debug key (`~/.android/debug.keystore`). **Back up that file**: every future update must be signed with the same key, or boards refuse it.

## 3. Set up each board (~2 minutes per board)

1. On the board, open the web browser and go to **boards.gispilibhit.com/app**. Tap the downloaded file and install it (allow "unknown apps" if asked). No internet in the browser? Use **Settings → Download board app** in the dashboard and copy the file to a pendrive.
2. Open **Gyan Smart Class**. The setup wizard starts.
3. **Connect**: type the **handler PIN** (dashboard → Settings). Too many wrong PINs block setup from that network for 15 minutes.
4. **Board**: type the **Board ID** (e.g. `BRD-0042`), choose the **brand** (or *Other…* and type it), an optional location, and pick the **section** (listed under its group).
   - If that ID already exists (the board was reset or repaired), the wizard shows the existing board and lets you **replace** it. History, class and rules are kept.
5. **Permissions**: tap each button until everything shows ✓:
   - App usage access, Website filter (tap OK on the VPN prompt), Keep running.
   - **Keep the filter always on**: in VPN settings tap ⚙ next to *Gyan Smart Class* and turn on **Always-on VPN**. Leave **Block connections without VPN OFF**: with this lightweight filter it cuts the board's internet (tested). The wizard and dashboard warn if it gets switched on.
   - File access, Show over other apps, Notifications, Uninstall protection, Install school updates.
6. **Finish**. The board shows up live in the dashboard.

After setup, the wizard only opens with the handler PIN (long-press the "Gyan Smart Class" title). Wrong PINs are reported as tamper alerts.

### Optional: laptop hardening (Device Owner)

For boards where the filter must be impossible to switch off, connect a laptop by USB on a freshly reset board (no accounts added):

```bash
./tools/provision-adb.sh Gyan-Smart-Class.apk --device-owner
```

This grants every permission silently, makes the filter a locked always-on VPN (*Settings → VPN* becomes read-only), blocks uninstalling, and enables remote reboot. Without `--device-owner` the script just grants permissions. That is useful on panels whose Settings app hides the "Usage access" screen.

## 4. Day-to-day use

- **Web filter**: choose *All boards*, a group (e.g. Class 10, all its sections), one section or one board. The most specific rule wins: All boards → Group → Section → Board. Then add sites (paste full links if you like), or use the quick presets (Social media, Video, Gaming, AI tools). **Exception** unblocks a site for that class or board only. Rules apply instantly.
- **Subjects** (*Classes → a group → Subjects*): the group's master subject list. Every subject is taught in every section; pick a section and click subjects across to **un-map** the exceptions, then **Save**. Each mapped subject is a folder on that section's boards, even while empty.
- **Content**: choose the class (a whole group or some sections), the **subject** and optionally a **folder**, drop the files, **Upload & send**. There is no separate library. Browse **By class** (subjects → folders → files, with delivery status, *New folder*, *Rename*, *Delete folder*, *Open now*) or **By board** (exactly what one board has, including the teachers' phone uploads).
- **Teachers upload from their phone**: in **Gyan Smart Class** on the board, the teacher taps **Upload from phone** and scans the QR code (or opens `<your server>/p` and types the 8-letter code). No app is needed on the phone.
  1. They pick their name from the list. If it isn't there, they type it once and the phone remembers it.
  2. They upload files (up to 500 MB each; change it with `PHONE_MAX_UPLOAD_MB`).
  3. On the phone they see their folder and tap **Open on board** to show a file full screen.
  4. The same files appear on every board under **Teachers → their name**.

  How the code and the files are managed:
  - The code works only while it is on screen: it expires after 10 minutes, extended while the phone is in use, up to 2 hours.
  - The code only allows uploading to, and opening files on, that board.
  - The **Teachers** page lists names typed by teachers as *new*. Rename a name to fix its spelling. Rename it to an existing name to merge the two folders.
  - Every upload appears in **Activity**. Teacher files are deleted after 90 days (change this in **Settings**).
- **Board app updates (no pendrive)**: build the APK (the build number goes up by itself) and sign it with the **same key**. Then in **Board app**, click **Upload new version** and **Update boards…**. Choose *when the board isn't in use* (the default), *after school at a set time*, or *now*.
  - Each board downloads the update and checks it: same app, same key, newer build, intact file.
  - Device Owner boards install it silently.
  - On other boards Android asks first. A banner appears in Gyan Smart Class and any teacher can tap **Install**. The first time, they may also have to allow "Install unknown apps" for Gyan Smart Class. The setup wizard now has a button for this.
  - Try one board first: Android can't go back to an older version without setting the board up again.
  - Boards running a version from before remote updates existed need the new version installed **once** by hand (from `<server>/app` or a pendrive).
- **Year end**: *Classes → Year-end: reassign boards* moves many boards at once. Each board gets its new class's rules and content; the old class's content is removed. Past usage records keep the class they had *at the time*.
- **Boards → a board**: live current app, health, day timeline, app usage, activity and file log, its own rules, content status, commands (message, open file, launch/close app, lock, reboot†, sync).
- **Reports & audit**: usage per app and per board, CSV exports, and a log of every handler action.

† Reboot needs Device Owner mode. Lock screen needs Uninstall protection (device admin).

## How it works, and the honest limits

**Push.** Each board keeps one outbound WebSocket to the server, so it works behind school NAT and firewalls with no port forwarding and without Google Play Services. The server pushes rule, content and command changes the moment they happen. If a board is offline it catches up on reconnect: versions are compared and only changes are sent. Usage and audit data queue on the board (up to 50,000 items) and upload in batches every 5 minutes; alerts upload within seconds.

**Website blocking.** A *DNS-only* VPN on the board: only name lookups go through the agent and web traffic goes straight out, so speed is unaffected. Blocking a domain also blocks its subdomains. It works in every browser and app. Encrypted-DNS services (DoH) are always blocked, and public DNS IPs (8.8.8.8, 1.1.1.1…) are routed into the filter, so apps can't get around it. *Strict mode* (Settings) also drops traffic to the blocked sites' IP addresses. Limits:
- Without Device Owner mode, someone with access to Settings could switch the VPN off. Always-on VPN restarts it after reboots, the agent turns it back on, and the dashboard shows a **Filter OFF** alert within seconds. Only Device Owner mode (laptop setup) makes switching it off impossible.
- A site the board visited just before it was blocked can keep resolving for up to ~20 seconds (the filter caps how long Android caches answers). Sites not visited recently are blocked immediately. A browser tab already open on the site may keep its connection until it reloads.
- DNS answers over TCP (rare, very large records) aren't handled and simply fail.

**Monitoring.** App usage comes from Android's UsageStats API, which is accurate on all versions. *Files opened* uses Linux file notifications on Download, Documents, DCIM, Pictures, Movies, Music and USB drives (two levels deep). Creating, changing and deleting files is reliable. *Opening* existing files is best-effort, because on some Android 11+ builds the storage layer doesn't report every open. Files opened from Gyan Smart Class are always logged exactly.

**Weight.** One foreground service with a single thread, mostly sleeping: a usage poll every 15 s with the screen on (2 min with it off), no polling of the server, about 10–20 MB RAM. No AndroidX, Compose or Play Services.

## Testing without a board

```bash
cd server && npm start    # then: node tools/handler.mjs add you@gmail.com and set up Google (see above)
# copy the enrollment code from Settings, then in another terminal:
node tools/sim-board.mjs http://localhost:8080 <ENROLL_CODE> BRD-0001 10-A
```

The simulator enrolls, streams live status, uploads a morning of usage and events, applies rules, downloads assigned content with resumable range requests, and answers commands.
