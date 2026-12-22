<div align="center">

<img src="docs/images/icon.png" alt="Dashcam Sender icon" width="96" height="96" />

# Dashcam Sender

**Browse, play, wirelessly export, and manage BMW Drive Recorder videos straight from iDrive 7 — no USB stick required**

![Target: BMW iDrive 7](https://img.shields.io/badge/target-BMW%20iDrive%207-2563eb?style=flat-square)
![License: MIT](https://img.shields.io/badge/license-MIT-2563eb?style=flat-square)

</div>

> **Disclaimer:** BMW and iDrive are trademarks of BMW AG. This project is an independent open-source app and is not affiliated with or endorsed by BMW AG.

---

## Installation

### Requirements

- **BMW head unit:** BMW iDrive 7 (`MGU`) with BMW Drive Recorder and **[MGU Store](https://github.com/robertnisipeanu/mgu-store)** installed.
- **Wireless service:** **[MGU LocalSend Service](https://github.com/chyiz/mgu-localsend)** (`mgu-localsend`) — installed automatically from `chyiz/mgu-apps` when you install Dashcam Sender. *(Playback, thumbnails, and clip cleanup also work offline without wireless sharing.)*
- **Phone or laptop:** The official [LocalSend](https://localsend.org) app connected to your car's Wi-Fi (including active Wireless CarPlay) with **Encryption enabled** (default) and **default port `53317`**.

### Option A: Wireless via MGU Store (Recommended)

1. Make sure **[MGU Store](https://github.com/robertnisipeanu/mgu-store)** is installed and your car has internet access (phone hotspot, Wi-Fi, or LTE uplink).
2. Open **MGU Store** on iDrive and go to **Settings → Add source**.
3. Enter `chyiz/mgu-apps` and select **Releases** as the channel.
4. Go to the **Store** tab (or tap **Settings → Check now**), select **Dashcam Sender**, and tap **Install** (MGU Store automatically installs **MGU LocalSend Service** alongside it).
5. Open **Dashcam Sender** from the BMW Apps menu.

### Option B: Offline USB Stick

1. Download the release assets from [`chyiz/mgu-apps` Releases](https://github.com/chyiz/mgu-apps/releases):
   - `catalog.json` and `dashcam_sender.png` from the **`catalog`** release.
   - `mgu-localsend@<version>.tgz` from the latest **`mgu-localsend@*`** release.
   - `dashcam_sender@<version>.tgz` from the latest **`dashcam_sender@*`** release.
2. Copy those files onto a FAT32/exFAT USB stick inside `mgu-repo/mgu-apps/`.
3. Plug the USB stick into your BMW and install from **MGU Store → USB**.

---

## How to Use

### 1. Browse & Preview Saved Drive Recorder Clips

Open **Dashcam Sender** to view all saved BMW Drive Recorder clips newest-first with a live storage counter (`N / 10 recordings`) and camera thumbnail preview on the right. Scroll below the clip list for **Send All Recordings**, **Select Recordings** (batch send or delete), **Refresh Recordings**, and **Settings**.

<p align="center">
  <img src="docs/images/library.png" alt="Dashcam Sender recording library with live preview on BMW iDrive 7" width="100%" />
  <br />
  <em><strong>Recording Library:</strong> Browse saved Drive Recorder clips newest-first with a storage counter and live camera preview.</em>
</p>

### 2. Play or Manage Individual Recordings

Select any recording to open **Recording Details**, where you can **Play Video** full-screen on iDrive (with Play/Pause, Previous/Next, and timeline scrubbing), switch **Camera View** (when multiple camera angles are saved), **Send to Phone**, or **Delete Recording**.

<p align="center">
  <img src="docs/images/detail.png" alt="Dashcam Sender Recording Details screen on BMW iDrive 7" width="100%" />
  <br />
  <em><strong>Recording Details:</strong> Play any clip full-screen on iDrive, export it to your phone, or delete it from the car.</em>
</p>

### 3. Send Recordings Wirelessly to Your Phone or Laptop

1. Connect your phone or laptop to the car's Wi-Fi (or Wireless CarPlay) and open **LocalSend**.
2. Choose a single recording, pick multiple clips via **Select Recordings**, or tap **Send All Recordings** to open **Send to Phone**.
3. Optionally toggle **Video Format** between **Original (`.ts`)** (fast transfer, plays in VLC / QuickTime) and **MP4** (lossless conversion that saves straight to iPhone Photos).
4. Tap your phone under **Nearby Devices** and accept the incoming transfer on your phone. Once the transfer completes, you can choose **Keep on Car** or **Delete from Car** in one tap to free up Drive Recorder slots.

<p align="center">
  <img src="docs/images/send.png" alt="Dashcam Sender Send to Phone screen on BMW iDrive 7" width="100%" />
  <br />
  <em><strong>Send to Phone:</strong> Choose Original (.ts) or MP4 format and tap a nearby phone or laptop to transfer over car Wi-Fi.</em>
</p>

---

## Features

- **Recording library with live previews:** Lists saved BMW Drive Recorder clips newest-first with camera thumbnail previews and a storage counter (`N / 10 recordings`, plus total size). Also optionally surfaces kept dashcam archive clips when present.
- **Full-screen in-car video playback:** Uses BMW iDrive's native hardware video player with Play/Pause, Previous/Next clip, and interactive timeline scrubbing.
- **Fast wireless export to phone or laptop:** Sends a single recording, a hand-picked multi-selection, or all recordings at once in a single LocalSend transfer over car Wi-Fi (including active Wireless CarPlay) via **MGU LocalSend Service** — with background transfer continuation if you switch to Navigation while uploading.
- **Original `.ts` by default, optional lossless MP4 conversion:** Sends the original `.ts` video by default for fast transfers, with a one-tap **Video Format** toggle (on the Send screen or in Settings) to losslessly remux into faststart `.mp4` for native playback in iPhone Photos and web browsers.
- **Quick cleanup:** Delete individual recordings from the detail screen or playback toolbar, delete selected clips from the multi-select view, delete sent recordings right after sending, or use **Delete All Recordings** in Settings.

---

## Build & Test

```sh
npm run gen:icons   # Regenerates app icon and playback toolbar icons
npm run build       # Builds dist/dashcam_sender@<version>.tgz
npm test            # Runs unit, remuxer, player, UI, and package tests
```

## Open-Source Credits & License

- **Dashcam Sender** — **MIT License**, see [LICENSE](LICENSE).
- [**idrive7-apps kit**](https://github.com/cauliflowermossgrape/idrive7-apps) — MIT License.
- [**MGU LocalSend**](https://github.com/chyiz/mgu-localsend) — MIT License.
