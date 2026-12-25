# Mouse Optimizer

[![Windows 10/11](https://img.shields.io/badge/Windows-10%2F11-0078D6?logo=windows&logoColor=white&style=flat-square)](#)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white&style=flat-square)](https://tauri.app/)
[![Rust 1.77+](https://img.shields.io/badge/Rust-1.77%2B-000000?logo=rust&logoColor=white&style=flat-square)](https://www.rust-lang.org/)
[![TypeScript 5.9](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white&style=flat-square)](https://www.typescriptlang.org/)

A Windows desktop tool that applies and reverts mouse input registry tweaks: pointer acceleration, acceleration thresholds, smoothing curves, cursor magnetism, and `mouhid` / `mouclass` driver parameters.

The 29 tweaks in 6 groups are applied as-is — the values have not been verified or changed. The `USB`, `mouhid`, `mouclass`, and `i8042prt` keys are driver parameters read at boot, so a reboot is required after applying them.

![Mouse Optimizer](docs/screenshot.png)

Built with Rust + Tauri 2 and TypeScript + `@material/web` (Material Design 3). Fonts are Google Sans and Google Sans Code, bundled locally in `src/assets/fonts` (SIL OFL 1.1). The interface is in Russian.

## Build

Requirements: Windows 10/11 x64, WebView2 Runtime, Rust (`stable-x86_64-pc-windows-msvc` + MSVC Build Tools), Node.js 20+.

```powershell
npm install
npm run tauri dev
npm run tauri build
```

`tauri build` produces:

- `src-tauri\target\release\mouse-optimizer.exe` — portable, runs without installation;
- `src-tauri\target\release\bundle\nsis\Mouse Optimizer_*_x64-setup.exe` — NSIS installer, per-user, no admin rights needed.

Release binaries are not attached to this repository; build locally. Administrator rights are only required for the `HKLM` tweaks.

To preview the UI without Tauri (mock backend): `npm run dev`, then open http://127.0.0.1:1420.

## How it works

- Tweaks live in `src-tauri/resources/tweaks.json`: registry path, value name, type (`dword`/`sz`), target value, description, and the documented default value, when one exists.
- **Apply.** Before writing anything, the app snapshots the current values of every affected key and saves a backup to `%APPDATA%\com.mouseoptimizer.app\backups\` (`backup-YYYY-MM-DD_HH-MM-SS.json` plus a matching `.reg`). If the backup cannot be read or written, the operation is aborted. Values are written with `winreg` as typed registry data.
- **Revert.** The Revert action restores a tweak to its state before the app touched it: it uses the oldest backup entry for that tweak — restores the previous value, or deletes the value if it did not exist. Without a backup, the documented default is used if one exists. `SmoothMouseXCurve`, `SmoothMouseYCurve`, the magnetism keys, and some driver keys have no documented default, so reverting them requires a backup — the same applies to tweaks that were applied before the app kept backups.
- **Restore backup.** The Backups screen applies a full snapshot; a safety backup of the current state is saved first. The `.reg` file is a plain dump for manual import with regedit; the app itself restores from JSON.
- **Administrator rights.** 16 tweaks write to `HKCU` and work without elevation. 13 write to `HKLM` and need an administrator: the "Restart as administrator" button relaunches the exe through UAC. Without elevation, `HKLM` tweaks are not applied.
- Operations log: `%APPDATA%\com.mouseoptimizer.app\operations.log`. The app makes no network requests.

## Tweaks

### Main registry tweaks

| Value | Type | Target | Default | Notes |
|---|---|---|---|---|
| `DisableSelectiveSuspend` | DWORD | `1` | `0` | HKLM, reboot |
| `MouseSensitivity` | SZ | `10` | `10` | |
| `MouseSpeed` | SZ | `0` | `1` | |
| `MouseThreshold1` | SZ | `0` | `6` | |
| `MouseThreshold2` | SZ | `0` | `10` | |
| `MouseHoverTime` | SZ | `0` | `400` | |
| `MouseTrails` | SZ | `0` | `0` | |
| `MouseDelay` | SZ | `0` | `0` | |
| `MouseAccel` | SZ | `0` | `0` | |
| `DoubleClickSpeed` | SZ | `200` | `500` | |
| `SwapMouseButtons` | SZ | `0` | `0` | |
| `SnapToDefaultButton` | SZ | `0` | `0` | |
| `ActiveWindowTracking` | DWORD | `0` | `0` | |
| `Beep` | SZ | `No` | `Yes` | |
| `ExtendedSounds` | SZ | `No` | `Yes` | |
| `SmoothMouseXCurve` | SZ | 48 zero bytes | — | |
| `SmoothMouseYCurve` | SZ | 48 zero bytes | — | |
| `AttractionRectInset` | DWORD | `0` | — | HKLM |
| `DistanceThreshold` | DWORD | `0` | — | HKLM |
| `MagnetismDelay` | DWORD | `1` | — | HKLM |
| `MagnetismUpdateInterval` | DWORD | `1` | — | HKLM |
| `MagnetismVelocity` | DWORD | `0` | — | HKLM |
| `PollStatusIterations` | DWORD | `1` | `12` | HKLM, reboot |

### CursorUpdateInterval

| Value | Type | Target | Default | Notes |
|---|---|---|---|---|
| `CursorUpdateInterval` | DWORD | `0` | — | HKLM, reboot, 0–5 |

### HID pointer mode

| Value | Type | Target | Default | Notes |
|---|---|---|---|---|
| `TreatAbsoluteAsAbsolute` | DWORD | `1` | `0` | HKLM, reboot |
| `TreatAbsoluteAsRelative` | DWORD | `0` | `0` | HKLM, reboot |

### Mouse class transmit timeout

| Value | Type | Target | Default | Notes |
|---|---|---|---|---|
| `MouseTransmitTimeout` | DWORD | `0` | — | HKLM, reboot |

### Mouse class thread priority

| Value | Type | Target | Default | Notes |
|---|---|---|---|---|
| `ThreadPriority` | DWORD | `31` | — | HKLM, reboot |

### Mouse data queue size

| Value | Type | Target | Default | Notes |
|---|---|---|---|---|
| `MouseDataQueueSize` | DWORD | `16` | `100` | HKLM, reboot, 16–100 |

Legend: `HKLM` — writing requires administrator rights; "reboot" — the value is read by the driver at boot; `0–5` and `16–100` — accepted range of the numeric input.

## Tests

```powershell
cd src-tauri
cargo test
```

13 tests cover the manifest (29 tweaks, 6 categories, 13 `HKLM` + 16 `HKCU`), registry path parsing, REG-type encoding, write/read/delete, the full apply → revert → restore cycle, oldest-backup lookup, backup filename validation, `.reg` export, and value-range checks. Tests write only to `HKCU\Software\MouseOptimizerTest\...` and delete the key afterwards; real mouse keys are never touched.

## Limitations

- Windows only.
- The tweak values have not been validated — they are used as-is.
- `CursorUpdateInterval` (0–5): start at 0; if the cursor becomes unstable, raise to 1–2. `MouseDataQueueSize` (16–100): do not go below 16; on older systems try 18–24.
- `DisableSelectiveSuspend` is written to `HKLM\SYSTEM\CurrentControlSet\Services\USB`.

## License

Google Sans and Google Sans Code are licensed under the SIL Open Font License 1.1 (`src/assets/fonts/LICENSE-*.txt`). No license file has been set for this application's own code.
