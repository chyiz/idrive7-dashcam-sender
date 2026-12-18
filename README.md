# Dashcam Sender (`idrive7-dashcam-sender`)

A native BMW iDrive 7 app for browsing, playing, wirelessly exporting, optionally converting to MP4, and managing BMW Drive Recorder videos directly from your car—no USB drive required.

## Features

- **Recording library with storage counter:** Lists saved BMW Drive Recorder clips newest-first with live camera thumbnail previews and a storage counter (`N / 10 recordings`, plus total size). Also optionally surfaces kept dashcam archive clips when present.
- **Full-screen in-car video playback:** Uses BMW iDrive's native hardware video playback with Play/Pause, Previous/Next clip, and interactive timeline scrubbing.
- **Fast wireless export to phone or computer:** Sends a single recording, a hand-picked multi-selection, or all recordings at once in a single LocalSend transfer over car Wi-Fi (including active Wireless CarPlay) via **MGU LocalSend Service**—with background transfer continuation if you switch to Navigation while uploading.
- **Original `.ts` by default, optional lossless MP4 conversion:** Sends the original `.ts` video by default for fast transfers on iDrive's CPU, with a one-tap **Video Format** toggle (on the Send screen or in Settings) to losslessly remux into faststart `.mp4` for native playback in iPhone Photos and web browsers.
- **Quick cleanup:** Delete individual recordings from the detail screen or playback toolbar, delete selected clips from the multi-select view, delete sent recordings (or all recordings) in one tap right after sending, or use Delete All in Settings.

## Requirements

- BMW iDrive 7 (`MGU`) head unit with BMW Drive Recorder.
- **MGU LocalSend Service** (`mgu-localsend >= 0.2.4`) from MGU Store (automatically required in the MGU Store manifest for wireless transfers; playback, thumbnails, and recording management also work offline).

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
