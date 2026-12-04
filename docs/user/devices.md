# Devices

Stream and interact with live iOS Simulators, Android Emulators, and physical Android devices right beside a thread, and let agents inspect and drive them via `device_*` tools and the `agent-device` CLI.

## Open a device

Open the right panel in a project thread and choose **Device** (first-time setup starts the device hub, checks iOS/Android tools, and asks whether agents may control devices).

- Start a stopped device or attach to a running one; open additional devices via **+ → Device**.
- Click, drag, and type directly on the live screen; use the toolbar for Home, Back, Recents, rotate, power off, **3D view** (and fold/unfold on foldables), **Tools**, or **Float device over chat**.
- **Tools drawer**: Inspect the foreground app, toggle dark mode, text size, accessibility overlays, mock location, app permissions, iOS VoiceOver / test push notifications, and Android orientation / network toggles.
- Closing a tab stops streaming without powering off the device. Turn off **Settings → Devices → Use devices** to stop helper processes.

## Host prerequisites

Devices run on the environment's server machine (or an SSH/Simlock device host):

- **iOS Simulators**: macOS with Xcode.
- **Android Emulators**: Android SDK Platform-Tools, Android Emulator, Command-line Tools (latest), an AVD created in Android Studio, and `ffmpeg` with `libx264` on `PATH` (or `SERVE_EMU_FFMPEG`). Set `ANDROID_HOME` for custom SDK paths.
- **Physical Android devices**: SDK Platform-Tools only (no `ffmpeg`). Enable **USB debugging** (and **USB debugging (Security settings)** on Xiaomi devices), or pair wirelessly via `adb pair <addr>:<pairing-port>` then `adb connect <addr>:<port>`.

Restart the environment server after installing SDK tools or changing `PATH` / `SERVE_EMU_FFMPEG`.

## Agents and devices

Enable **Settings → Devices → Agents can use devices** so agents can drive devices through `agent-device` (restart existing agent sessions after enabling). First iOS tap builds a small test runner once per server (~2 minutes).

When an agent opens a device, it floats over chat by default (disable **Settings → Browser → Auto-show floating preview** to open in the right panel instead). On mobile, tap the device button above the composer to watch and interact.

## Remote connections

Device video streams through the environment server (works over LAN, Tailscale, and T3 Connect). Live video requires HTTPS or `localhost`—plain HTTP remote origins fall back to still images on iOS and disable video on Android (except Expo Simulators).

## SSH device hosts

Use simulators/emulators on another macOS or Linux machine (e.g., a Mac build host from Linux/Windows):

1. Open **Settings → Devices → Add source → Machine over SSH** and enter an SSH alias or `user@host` (uses the environment server's SSH config/keys; no password prompts).
2. Run **Test connection** to verify SSH, Node.js 22.12+, npm, and SDK tools (Android on SSH hosts requires full SDK tools + `ffmpeg` for emulators).
3. First listing installs pinned device helpers on the SSH host.

> Note: Remote simulators cannot reach `localhost` dev servers (like Metro) on your main host without port forwarding or a reachable network address.

## Simlock hosts (alpha)

Connect to a [Simlock](https://incubator.callstack.com/simlock/) device pool (requires Simlock 0.9.0 or later with `capabilities.stream.enabled` and `capabilities.input.enabled`):

1. Enable **Settings → Labs → Simlock device hosts (alpha)** and **Settings → Devices → Use devices**.
2. Choose **Add source → Simlock pool** with an agent token (`simlock --gateway token create --role agent`) over HTTPS or Tailscale (give each T3 server its own token; treat it like worker shell access).
3. Closing a device with **Return device to the pool** releases the lease; simulators and emulators are wiped. Toolbar tools/rotation/screenshots are unavailable in the UI (agents can still invoke them via `device_open`).

### Enrolled phones and tablets

The enrolled phones and tablets that are ready on a connected, undrained worker appear in the list next to its simulators and emulators, marked **Physical**, one entry per model and OS version. Worker setup is covered in Simlock's [Use a real phone](https://incubator.callstack.com/simlock/docs/using-devices/agent-device#use-a-real-phone).

- A phone is not wiped when its lease ends. Simlock removes apps that weren't on the phone when it was enrolled, except App Store and TestFlight apps on an iPhone; settings, files, accounts, keychain items, and the data of every other app stay for whoever leases it next.
- A leased phone has no stop button in the device list. Open it and choose **Return device to the pool**.
- An iPhone's screen needs iOS 27 or later and a worker on Xcode 27 or later, and it takes no clicks or typing from the panel. Agents can still drive it.

## Revyl hosts (alpha)

[Revyl](https://revyl.ai) runs iOS simulators and Android emulators in the
cloud. T3 starts them through agent-device's Revyl plugin, which it installs
itself, and streams them to the Device panel over WebRTC. The integration is an
alpha and may change.

Turn on **Settings → Labs → Revyl device hosts (alpha)** and **Use devices** in
Settings → Devices, then choose **Add source → Revyl (alpha)**. Give it a Revyl
API key, or leave the key empty to use `REVYL_API_KEY` from the environment's
server. Revyl installs an app on every new device, so set an **iOS app URL** (a
zipped simulator `.app`) and an **Android app URL** (an `.apk`); a platform
without one is not offered. Both must be HTTPS URLs Revyl can download.

Sessions bill your Revyl organization from the moment they start, so each host
caps **Sessions at once** and ends every session after its **Session minutes**.
Closing a device with **End Revyl session**, removing the host, or stopping
device support ends its sessions. If the server stops without ending them,
each one ends at its session limit, and the host stops any it left behind the
next time it starts.

The panel shows the device's screen live. You can tap, long-press, swipe, and
rotate it, and press Home, and Back on Android. Tap a text field, then type on
your keyboard: Revyl enters text at the point you tapped, so a few keys typed
quickly arrive together, and pasting is not offered. Without precise rotation
support, a device turns between portrait and one landscape orientation. Agents
drive the same session through `device_open`. A cloud
device cannot reach development servers on your machine through localhost; use
an address it can reach. To point T3 at another Revyl API, set
`REVYL_API_URL` to its HTTPS origin on the environment's server.

### Revyl Macs

Turn on **Offer persistent Revyl Macs** for a host to list your organization's
persistent Revyl Macs under **Revyl Macs**, along with **New Revyl Mac**. Your
Revyl organization must have persistent Macs enabled. A new Mac starts from
the host's **Mac snapshot**, by name or id, or from a clean Mac when the field
is empty.

A Mac keeps its disk when it stops. Opening a stopped Mac starts it again with
its files and apps as they were, though nothing that was running survives.
Closing it stops it and saves its disk, and so does leaving it open for the
host's **Idle minutes** with nobody opening or typing into it. Stopped Macs
still count toward your organization's limit, so delete those you no longer
need from Revyl.

The panel shows the Mac's screen. A tap clicks, a long press right-clicks, and
a drag drags. Typing goes to the focused app, and shortcuts such as Command-C
are sent as shortcuts. Agents open a Mac with `device_open`, look at it with
`device_screenshot`, and drive it with `device_input`: clicks at a point or on a
described target, double and right clicks, drags, scrolls, typing, and key
chords.

#### Sign in with Revyl (preview)

Revyl registers sign-in apps on staging only for now, so this works only
with `REVYL_API_URL` set to Revyl staging. On production, leave the client ID
empty and the host uses its API key.

Macs can use your own Revyl sign-in instead of the host's API key. Register a
public OAuth app in Revyl with the redirect URI `http://127.0.0.1/callback`,
put its client ID in the host's **Sign in with Revyl client ID**, save the
host, and choose **Sign in with Revyl**. The browser opens on the computer
running the environment's server, so finish signing in there. While signed in,
Macs use the sign-in and phones keep using the API key. When Revyl ends the
sign-in, Macs stop working until you sign in again or sign out to return to
the key. The sign-in grants Revyl's `workspace` scope, the same access as a
partner connection, acting as you. When Revyl refuses a Mac request, the panel
shows Revyl's reason.

### Revyl web apps

Turn on **Offer Revyl web apps** for a host to list your organization's Revyl
web apps under **Revyl web apps**. Add a web app in Revyl first; T3 opens the
ones Revyl already has. Opening one starts a cloud browser on the app's URL,
which ends when you close it with **End Revyl session**, after the host's
**Session minutes**, or when the host stops.

The panel shows the page. A tap clicks, a long press holds, and a drag scrolls
the page the way a finger would. Typing goes to the focused field, Enter, Tab,
Backspace, Escape and the arrow keys are sent as keys, and Command or Control
with A, C or V selects all, copies or pastes inside the browser. Agents drive
a web app the way they drive a Mac, with `device_input`, which can also open a
URL in the browser.

## Device tool updates

The T3 server manages device hub and `agent-device` versions automatically on itself and SSH hosts. Check versions in **Settings → Devices → Check versions**; update the remote T3 server to receive newer device tools.
