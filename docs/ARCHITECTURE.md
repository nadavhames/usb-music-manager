# Architecture & design decisions

## Goals (in priority order)

1. Works reliably on a low-end Windows 10 PC.
2. Never damages the USB stick or the user's data.
3. Needs no maintenance: downloader tools stay current on their own.
4. Small RAM/CPU footprint so yt-dlp, ffmpeg and USB I/O get the machine.

## Process layout

```
WebView2 (UI, src/mainview)  ⇄ RPC ⇄  Bun main process (src/bun)
                                         ├─ yt-dlp  (onedir build, managed)
                                         │    ├─ ffmpeg (managed)   → convert to MP3
                                         │    └─ node   (managed)   → YouTube JS challenges
                                         └─ 127.0.0.1 file server   → <audio> playback of USB files
```

### Runtime choice (`build.mainProcess`)

Electrobun 2.0.7 supports `bun`, `cottontail`, `zig`, `rust`, `go` and `odin`
main processes. Node.js is not an option.

**We use `bun`.**
- **It's the only full SDK.** It has the high-level `BrowserWindow`,
  `BrowserView.defineRPC` and `Updater` API. The Rust, Go, Zig and Odin SDKs
  are low-level FFI bindings: the webview RPC, preload and encryption layer
  would have to be rebuilt by hand.
- **It's the default, best-tested path.** That matters most for "must work on
  Windows 10".
- **Cottontail is experimental.**

A Rust main process would save roughly 40–50 MB of RAM and some startup time.
That's worth revisiting once there is a Windows test machine in the loop: the
backend is split into small modules (`tools`, `queue`, `usb`, `usbWriter`,
`health`, `repair`, `store`) that map one-to-one onto a port.

We use the system **WebView2** rather than bundled Chromium (`bundleCEF: false`).
That's about 150 MB smaller, and it shares memory with Edge, which Windows 10
usually has loaded anyway.

### Why the big wins are elsewhere

On a slow PC the app's own overhead was dominated by what it *did*, not by the
framework:

| Before (v0.0.x) | Now |
| --- | --- |
| Spawned `wmic` every 4 s (process + WMI host; removed in new Windows 11 builds) | kernel32 via FFI: microseconds per poll |
| Re-scanned the whole stick synchronously every 4 s, blocking the main thread | Async scan only when something changed |
| Single-file `yt-dlp.exe`: unpacks ~25 MB to `%TEMP%` on every search/preview/download | Unpacked "onedir" build: several times faster to start, no temp writes |
| Read `backup.json` from disk on every request | In-memory stores, debounced atomic writes |
| Re-rendered entire lists on every progress tick | Delegated events; progress patches one element |
| Normal process priority | Above Normal for the app, yt-dlp, ffmpeg and node (see below) |

### Process priority

The app and every process it starts (yt-dlp and its ffmpeg/node children)
run at **Above Normal**. It is deliberately not High or Realtime: on a slow PC
those starve Windows' own input, audio and USB-storage threads and make
everything less smooth. Windows doesn't inherit Above Normal, so it's applied
to each child, and to grandchildren every few seconds (`proc.ts`).

## USB safety

How v0.0.x could damage sticks:
- **Too many writes.** yt-dlp downloaded straight to the stick: fragments,
  `.part` files, an intermediate `.webm`, then two ffmpeg passes.
- **Junk left on interruption.** Cancelling or unplugging left partial files
  and half-converted MP3s.
- **Orphaned ffmpeg.** Cancel killed yt-dlp but not ffmpeg, which kept writing.
- **No flush or eject.** Data was never flushed and there was no "safely remove".
- **Unsafe file names.** Titles became file names as-is, so `CON`, trailing
  dots and duplicate titles caused failures or silent overwrites.

Now (`usbWriter.ts`):
1. Everything heavy happens on the local disk (`%LOCALAPPDATA%\…\staging`).
2. The finished MP3 is copied in one sequential pass to
   `name.mp3.umm-partial` in 1 MiB chunks, then fsynced, size-verified and
   renamed into place.
3. Leftover `*.umm-partial` files and old yt-dlp junk are removed when the
   stick is plugged in.
4. Names are sanitised for FAT32/exFAT and de-duplicated case-insensitively.
5. Cancelling kills the whole process tree (`taskkill /T`).
6. **Safely remove** ejects through the Windows Shell. Copying pauses during
   eject or repair.
7. Drives are identified by volume serial, so a changed drive letter doesn't matter.

### Detecting sticks that v0.0.x couldn't see

- **USB disks that report as fixed.** They're found via
  `IOCTL_STORAGE_QUERY_PROPERTY` with bus type USB (no admin needed).
- **Volumes Windows can't read** (RAW or corrupt) are listed as "needs repair"
  instead of being hidden.
- **Deeper folders.** The scan now reaches 6 folder levels.

## USB health check & repair

`health.ts` is read-only and runs in the background after a stick is
scanned. It detects:
- file-system read errors, or a volume Windows can't read at all;
- leftovers from v0.0.x (`.part`, `.ytdl`, `.temp.mp3`, `.webm`/`.m4a`
  intermediates, stray thumbnails);
- songs whose download was interrupted: no valid audio header, zero-filled
  data, or an MP3 sitting next to the `.webm` it was converted from;
- song fragments saved by an earlier chkdsk (`FOUND.000\*.CHK` that start with MP3 data).

Only leftovers whose name matches a song on the stick are touched, so the
user's own files are never flagged. The check also corrects History file
names, because v0.0.x stored the unsanitised title.

`repair.ts` (one click; one Windows permission prompt if needed):
1. Runs `chkdsk X: /f /x` elevated, answering "yes" to keep lost data as `.CHK` files.
2. Removes the leftovers.
3. Renames recovered MP3 fragments to "Recovered song NN.mp3".
4. Deletes damaged songs that are in History and queues them for re-download.
   Damaged songs that aren't in History are left untouched and listed.
5. Last resort, only if Windows can't repair the file system and only after
   explicit confirmation: format (FAT32 up to 32 GB, exFAT above that), then
   queue everything in History.

## Managed tools (`tools.ts`)

| Tool | Source | Update check |
| --- | --- | --- |
| yt-dlp | `yt-dlp_win.zip` (onedir), `SHA2-256SUMS` | startup, every 3–6 h, and immediately when a download fails with a "YouTube changed" error (then the download is retried) |
| ffmpeg | `yt-dlp/FFmpeg-Builds` gpl-shared, `checksums.sha256` | every 30 days |
| Node.js | latest LTS from nodejs.org, `SHASUMS256.txt` | every 7 days |

- **Why Node.js:** since late 2025, yt-dlp needs a JavaScript runtime for
  YouTube. Deno is out by request. yt-dlp's Bun support is deprecated and capped
  at 1.3.14. Node has no upper version limit, sandboxes the scripts it runs,
  and is fast.
- **Safe installs:** each version is unpacked into its own directory and
  smoke-tested, then the manifest is switched atomically. An interrupted
  update can't break a working install, and a running yt-dlp is never
  overwritten.
- **Our own zip extractor:** a small streaming extractor (`zip.ts`) means we
  don't depend on `tar.exe` or PowerShell being present.

## Data files (`store.ts`)

Every JSON file is written to `.tmp`, fsynced, and the previous good copy is
kept as `.bak` before the rename. On load the shape is validated. If the file
is unreadable it's restored from `.bak` and the broken file is moved to
`.corrupt-<ts>`; it's never overwritten with defaults. The UI says so if a
recovery happened.

## UI/UX — gaps found and how they were fixed

| Gap | Fix |
| --- | --- |
| Downloads needed a "Download to USB" click and a plugged-in stick | Downloads start immediately; copying happens automatically when the stick appears |
| yt-dlp had to be installed and updated by hand | Fully automatic, with a first-run progress banner |
| `confirm()` dialogs froze the UI | Non-blocking modal |
| Raw yt-dlp errors | Plain-language errors, with "details" on demand and a Retry button |
| Separate players for library and preview; both could play at once | One player bar; preview has "Add to USB" |
| No way to tell what's already queued or on the stick | Search results show "✓ Added" or "On USB" |
| History couldn't restore a lost stick in one go | "Put N missing songs back on USB" |
| No eject; no "don't unplug" warning | "Safely remove" button and a "Copying — don't unplug" indicator |
| Only one drive considered; letter changes broke things | Drive picker when several sticks are attached; volume-serial identity |
| No filter for large libraries or history | Filter boxes |
| Pasting a link or playlist did nothing useful | Links list their videos; "Add all" for playlists |
| Queue lost on restart | Persistent queue; finished downloads wait for the stick without re-downloading |
| Damaged or unreadable sticks were invisible | Health check with one-click Repair |
| Theme only dark/light | System / dark / light |

### Possible next steps
- Per-song artist/title editing before copying (ID3 tags).
- Optional folder-per-artist layout on the stick.
- Measure RAM and startup on a real low-end Windows 10 machine and decide on
  the Rust main-process port with numbers.
