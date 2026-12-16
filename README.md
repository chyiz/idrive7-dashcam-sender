# Dashcam Sender (`idrive7-dashcam-sender`)

A native BMW iDrive 7 app for browsing, playing, converting, wirelessly exporting, and managing BMW Drive Recorder videos directly from your car—no USB drive required.

## Features

- **Recording library with storage counter:** Lists saved BMW Drive Recorder clips newest-first with live camera thumbnail previews and a storage counter (`N / 10 recordings`, plus total size). Also optionally surfaces kept dashcam archive clips when present.
- **Full-screen in-car video playback:** Uses BMW iDrive's native hardware video playback with Play/Pause, Previous/Next clip, and interactive timeline scrubbing.
- **Wireless export to phone or computer:** Sends a single recording, a hand-picked multi-selection, or all recordings at once in a single LocalSend transfer over car Wi-Fi (including active Wireless CarPlay) using the optional **MGU LocalSend Service** from MGU Store—zero background processes when closed.
- **Optional lossless MP4 conversion:** Converts BMW's `.ts` camera recordings into standard faststart `.mp4` files with zero re-encoding so videos save and play directly in iPhone Photos, Android Gallery, and web browsers (or turn conversion off to send the original `.ts` file).
- **Quick cleanup:** Delete individual recordings from the detail screen or playback toolbar, delete selected clips from the multi-select view, delete sent recordings (or all recordings) in one tap right after sending, or use Delete All in Settings.

## Requirements

- BMW iDrive 7 (`MGU`) head unit with BMW Drive Recorder.
- Optional: **MGU LocalSend Service** (`mgu-localsend`) installed from MGU Store for wireless sending to your phone or computer. Playback, thumbnails, and recording management work standalone even without LocalSend installed.

## Build & Test

```sh
npm run gen:icons   # Regenerates app icon and playback toolbar icons
npm run build       # Builds dist/dashcam_sender@<version>.tgz
npm test            # Runs unit, remuxer, player, UI, and package tests
```

## Open-Source Credits & License

- **Dashcam Sender** — GNU General Public License v3.0 (`GPL-3.0-only`), see [LICENSE](LICENSE).
- [**idrive7-apps kit**](https://github.com/cauliflowermossgrape/idrive7-apps) — MIT License.
- [**MGU LocalSend**](https://github.com/chyiz/mgu-localsend) — GNU GPL v3.0 (optional wireless transport client).
