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
everything less smooth. Windows doesn't inherit a priority set on a process,
so it comes from the Job Object, which applies it to the whole tree
(`winapi.ts`); per-process boosting is the fallback.

They are also opted out of **power throttling** (EcoQoS). On a laptop on
battery, Windows 10 runs the work of apps that aren't in front on the
slowest, most power-efficient CPU settings — exactly when the user minimises
the window while songs download and copy. Microsoft documents
`SetProcessInformation(ProcessPowerThrottling)` for opting a process out;
the app does it for itself and for yt-dlp, ffmpeg and node (once each — it
isn't covered by the job).

## State machines (all explicit, all logged)

| Thing | Where | States |
| --- | --- | --- |
| The USB stick | `UsbController` (`usbController.ts`) | `absent → ready \| unreadable → ejecting \| repairing \| formatting → absent` |
| A download | `queue.ts` `TRANSITIONS` | `pending → downloading → converting → waiting-usb → copying → complete`, plus `error` / `cancelled` |
| A tool | `tools.ts` `ALLOWED` | `missing → installing → ready ⇄ updating`, `installing → error → installing` |

- **Guarded changes.** Every change goes through one function (`setPhase`,
  `transition`, `setStatus`) that checks the table and logs illegal moves.
- **No stray flags.** There are no booleans scattered across modules.
- **Derived UI.** The UI receives the phase plus the current *activity*
  (`scan | health | copy | delete | cleanup`) and derives everything from those.

### One lock for the stick

Every read or write of the stick goes through `UsbController.withUsb(kind, fn)`,
a FIFO lock:
- **One thing at a time.** A scan, the health check, a song copy and a delete
  never overlap. Flash sticks handle one sequential stream far better than
  interleaved ones.
- **No half-copied files.** A scan can never see a file mid-copy.
- **The health check yields.** It is long and low-priority, so between batches
  it hands the lock to anything waiting.
- **Maintenance waits.** Eject, repair and format block new operations at once,
  then wait for the in-flight copy to finish.
- **Removal cancels.** Each attached stick has a session `AbortSignal` that
  fires on removal, so in-flight work stops instead of writing to a vanished
  drive.
- **Debounced removal.** A stick has to be missing from two consecutive polls
  before it counts as removed.
- **Failed probes don't count.** A failed detection (`detectDrives()` →
  `null`) is never treated as a removal.

## App lifecycle

- **One instance.** `index.ts` is a tiny bootstrap that takes `instance.lock`
  (atomic create plus a heartbeat) *before* loading the app. A second launch
  asks the running window to come to the front, then exits. Without this, two
  copies would both copy songs and write the same data files, and the second
  copy's startup recovery would delete the first copy's in-progress downloads.
  A lock whose heartbeat stopped (a crashed app) is taken over.
- **Child processes die with the app.** Every child (yt-dlp, and the
  ffmpeg/node it starts) is placed in a Windows Job Object with
  KILL_ON_JOB_CLOSE, so closing or crashing never leaves ffmpeg burning CPU.
  The same job applies Above Normal priority to the whole process tree, and
  stops a crashing child from popping a "stopped working" dialog.
- **Closing waits for anything touching the stick.** Closing the window while
  a song is being written to the stick, or during a repair or format, waits
  for that step to finish. A banner explains why and offers "Close now…"
  (it asks first).
- **A repair or format is never stopped halfway.** It runs elevated (via
  the Windows permission prompt), so Windows starts it outside the app's job
  object and a normal process couldn't stop it anyway; more importantly, an
  interrupted chkdsk or format is exactly what leaves a USB unusable. "Close
  now…" therefore says that Windows finishes it by itself and to leave the
  USB plugged in. The elevated script writes its process id to
  `elevated-running.pid` and removes it when done; while that process is
  alive, a new Repair or Format is refused ("Windows is still repairing or
  formatting a USB from earlier…"). A stale marker (crash, reboot) names a
  dead process and is ignored.
  Downloads simply stop and resume on the next launch. App updates also wait
  for an in-flight copy.
- **Offline.** Songs wait as "Waiting for internet…" rather than failing. The
  download worker backs off (30 s → 5 min) and resumes at once when Windows
  reports the connection is back. Setting up the tools also retries by itself
  (1 min, doubling up to 1 h, and at once when the connection is back) and
  has a "Try again" button.
- **First run.** The very first time on a PC, a full-window setup screen
  (`setup.ts`) shows one progress bar while the tools install, and the rest of
  the window is `inert` until they're ready; then it fades out onto
  "Find music". "First run" means the tools have never been ready here: not
  remembered as done (`setupDone` in the window's local storage) and no tool
  reports a version. Later installs (updates, a tool removed by antivirus)
  only show the small banner, and the app stays usable.

## Error handling

`errors.ts` defines `AppError(code, message, detail)`:
- **`message`** is short, plain-language and shown to the user.
- **`code`** (`usb-full`, `usb-absent`, `network`, `video`, `tools-not-ready`,
  …) is what callers branch on. For example, the queue puts a song back to
  waiting on `network` and pauses downloads (see Offline), waits on
  `usb-absent`, and parks an item with a note on `usb-full` or
  `usb-readonly`.
- **`detail`** holds raw tool output for logs and the "details" disclosure.

Any other thrown value is a bug: it is logged in full and shown as a generic
message. RPC handlers never throw; they return `{ success, error }`.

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
3. Only this app's own `*.umm-partial` files are ever removed automatically,
   when the stick is plugged in. Anything else (even a `.part` file) could
   belong to another program and is left alone.
4. Names are sanitised for FAT32/exFAT and de-duplicated case-insensitively.
5. Cancelling kills the whole process tree (`taskkill /T`).
6. **Safely remove** ejects through the Windows Shell. Copying pauses during
   eject or repair.
7. Drives are identified by volume serial, so a changed drive letter doesn't matter.

### Checked against Microsoft's documentation

| Fact (source) | What we do because of it |
| --- | --- |
| Since Windows 10 1809, USB storage defaults to **Quick removal**: no write caching, so unplugging without "Safely remove" is supported. Users can switch a device to **Better performance**, which caches writes and *requires* Safely Remove ([removal policy][policy]). | Never rely on the policy. Every copy is flushed with FlushFileBuffers (Bun's `sync()` on Windows) before it's renamed into place. "Safely remove" is offered for Better-performance sticks. |
| "File system metadata is always cached. To store any metadata changes to disk, the file must either be flushed or be opened with FILE_FLAG_WRITE_THROUGH" ([file caching][caching]). The lazy writer flushes roughly once a second. | After the rename we reopen the song and flush again, so its directory entry and FAT chain reach the stick too. Without this, a quick unplug right after "done" could lose the rename. |
| FlushFileBuffers needs a writable handle and is "inefficient when used after every write" ([FlushFileBuffers][ffb]). | One flush per song, after a sequential copy in 1 MiB chunks; never per chunk. |
| MoveFileEx documents no atomicity guarantee ([MoveFileEx][move]). | We don't depend on one. The `.umm-partial` file is complete and verified before the rename, so a cut mid-rename leaves either the partial (cleaned up next time) or the finished song, never a half-written `.mp3`. |
| chkdsk needs admin. `/f` fixes errors and needs a lock; `/x` dismounts first and invalidates open handles. On FAT it asks "Convert lost chains to files?", and Y saves them as `File<nnnn>.chk` in the root. "Repairs on FAT file systems usually change a disk's file allocation table and sometimes cause a loss of data." `/r` reads every sector and adds wear. Exit codes 0–2 mean OK, 3 means failure ([chkdsk][chkdsk]). | We elevate once (UAC), use `/f /x`, and pipe "Y" so lost data is kept. Fragments are recovered from both the root (`FILEnnnn.CHK`) and `FOUND.nnn\`. We never use `/r`. The USB lock is held so nothing of ours has a file open, and the repair dialog warns that fixing the file system can lose parts of files that are already damaged. |
| `CM_Request_Device_Eject` is the documented eject API: it reports *who* vetoes and doesn't need admin interactively ([CM_Request_Device_Eject][eject]). | **Not used yet.** It needs SetupAPI device enumeration through FFI, and a struct-layout mistake there crashes the whole app (FFI can't catch it). That can't be tested from Linux. We use the Shell "Eject" verb, which is exactly what Explorer's Eject does, and confirm by watching the volume disappear. Switching is worthwhile once there's a Windows test machine. |
| FAT16 (sticks ≤ 2 GB) root folders hold 512 entries, and each long file name uses several. FAT32 files max out at 4 GB. | On FAT16, songs go into `Music\`. `EFBIG` is reported as "too big for FAT32", not as "USB full". |

[policy]: https://learn.microsoft.com/en-us/windows/client-management/change-default-removal-policy-external-storage-media
[caching]: https://learn.microsoft.com/en-us/windows/win32/fileio/file-caching
[ffb]: https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers
[move]: https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw
[chkdsk]: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/chkdsk
[eject]: https://learn.microsoft.com/en-us/windows/win32/api/cfgmgr32/nf-cfgmgr32-cm_request_device_ejectw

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

Leftovers count as junk only on a stick this app has written to, and only
when their name matches a song in History. Audio files (`.m4a`, `.opus`, …)
are never junk, and a picture is junk only if it sits next to that song's MP3. The check also corrects History file
names, because v0.0.x stored the unsanitised title, and it reads each song's
ID3 title, artist and album (`id3.ts`), cached with the file's verdict in
`health-cache.json`. A few new files (up to 25, e.g. songs just copied) are
checked and their tags read during the scan, so they don't wait for the
background check.

`repair.ts` (one click; one Windows permission prompt if needed):
1. Runs `chkdsk X: /f /x` elevated, answering "yes" to keep lost data as `.CHK` files.
2. Removes the leftovers.
3. Renames recovered MP3 fragments to "Recovered song NN.mp3".
4. Queues fresh downloads for damaged songs that are in History. Nothing is
   deleted up front: each new copy is written and verified, and only then
   replaces the damaged file under the same name and folder. A song whose video
   has gone from YouTube is never lost. Damaged songs that aren't in History
   are left untouched and listed.
5. Last resort, only if Windows can't repair the file system and only after
   explicit confirmation: format (FAT32 up to 32 GB, exFAT above that), then
   queue everything in History.

Repair re-scans and re-checks the stick while holding the lock, so it never
acts on an old report.

## Playback

**Songs on the stick** play straight from the USB. The `<audio>` element
streams from a tiny 127.0.0.1 server inside the main process (`fileServer.ts`):
- **Locked down.** It uses a random token, serves only audio files inside the
  current stick, and supports `Range` (seeking).
- **No disk cache.** `Cache-Control: no-store` stops WebView2 copying songs
  into its disk cache.
- **Handles released.** Stopping playback clears `src`, so no file handle
  blocks "Safely remove".

Why a local server: WebView2 documents a [known slowness][wv2local] for media
loaded through virtual-host mapping. `file://` can't be used from the app's
page, and the documented request-interception route adds a cross-process hop
per request. Electrobun doesn't expose the first two anyway.

**YouTube previews** (before a song is downloaded) take one `yt-dlp -j` run
(metadata only):
- **Fast to start.** It picks YouTube's 128 kbit/s AAC stream (format 140) over
  plain HTTPS. HLS can't play in `<audio>`.
- **Proxied with headers.** Playback goes through the same local server, which
  adds the HTTP headers yt-dlp negotiated. Stream URLs from the YouTube clients
  yt-dlp uses often refuse requests without them. `Range` is passed through,
  nothing is stored, and it costs about 16 KB/s of copying.
- **Reused for the download.** The metadata is reused for 30 minutes. If the
  user adds the previewed song within that time, the download uses
  `--load-info-json` and skips a
  second YouTube extraction: several seconds of CPU per song on a slow PC.
  yt-dlp doesn't document feeding `-j` output into `--load-info-json` (common
  practice, but undocumented), so any failure falls back to a normal extraction.

[wv2local]: https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/working-with-local-content

## Downloads (`queue.ts`)

The queue is saved in `queue.json` and runs two workers:
- **Download, then convert, on the local disk** (no USB needed). One
  download at a time, so YouTube sees one at a time. On a PC with at least
  2 cores and 3 GB of RAM (`OVERLAP`) the next song downloads while the
  previous one converts, with at most one downloaded song waiting for the
  converter; while free memory is under about 700 MB, the next download
  waits until the converter is idle. On smaller PCs each song is converted
  before the next download starts. A batch never starts on a yt-dlp whose
  last update check is over an hour old.
- **Copy to the USB** runs on its own, through the USB lock, while the next
  songs download. Without a writable USB, finished songs wait in `staging\`
  (`waiting-usb`); a full or locked USB parks them with a note until the
  stick changes.
- **After a copy** the song is written to History before the staged copy is
  deleted (crash safety), and `UsbController.afterCopy` adds just that file
  to the song list (with its tags) instead of rescanning the stick, drops the
  damaged file it replaced, and re-runs the health check if the stick had
  problems. The finished song leaves Downloads after a few seconds.
- **Self-heal.** A download that fails with a "YouTube changed" error updates
  yt-dlp at once and retries the song once (never for problems with the
  video itself, or for the network). A tool that went missing or no longer
  starts ("tools not ready") makes the app reinstall yt-dlp and ffmpeg and
  try again; after three such failures the song fails with a problem code
  instead of waiting silently.
- **Restarts.** Songs that were mid-download start again; songs already
  converted wait for the USB without downloading again.

## Songs made for running MP3 players

The app's main use is small USB MP3 players for running. Those players are
often screenless, their buttons are hard to use mid-run, they're fussy about
files, and they have little storage. Every song is therefore prepared for
them:

| Step | Where | What and why |
| --- | --- | --- |
| Cut non-music parts | yt-dlp `--sponsorblock-remove music_offtopic` | Music videos often start with talking or a skit. SponsorBlock's crowd-sourced "Non-Music Section" segments are cut out (stream copy, no re-encode). The API is queried by a 4-character hash prefix of the video id, so the id itself isn't sent. |
| Trim silence | ffmpeg `silenceremove` | Removes leading silence. Silence longer than 1.5 s is shortened to about 1.5 s, which trims the tail. `stop_periods=-1` makes output resume when sound returns, so music is never cut. |
| Even volume | ffmpeg `loudnorm` (EBU R128), I = −14 LUFS, TP = −1.5 dBTP | Stops a quiet song being followed by a loud one when you can't reach the buttons. |
| Player-friendly file | ffmpeg | 44.1 kHz (`loudnorm` would otherwise output 48/192 kHz), LAME `-V 0`, ID3v2.3 plus ID3v1 (ffmpeg's default is v2.4, which cheap players read less reliably), plain tags only (no chapters, no description), cover art at most 500 px wide as baseline JPEG. |

Order matters. yt-dlp cuts with timestamps from the original video, and it
refuses to cut a file whose length changed. So yt-dlp downloads and cuts the
original audio first, and then `convert.ts` does the **single** lossy encode
with all the steps above. That's one encode, as before, with every option
under our control. Everything happens in `work\<id>\`, and only the
finished MP3 is moved (one rename) into `staging\<id>\`, so staging never
holds a half-written song.

Robustness:
- **SponsorBlock never costs a song.** If its API is unreachable, yt-dlp
  still produces the uncut file but exits with code 1; the app keeps that
  file. If the cut itself fails, the song is downloaded again without
  SponsorBlock (`downloadOutcome`, unit-tested).
- **A bad cover picture** means the song is encoded again without it.
- **A truncated encode is rejected.** It's caught by comparing playing times
  with ffprobe, instead of being copied to the stick.
- **Missing DLLs.** If ffmpeg's DLLs went missing (antivirus), the error is
  reported as "tools not ready", which reinstalls ffmpeg.

"Even out volume" and "Skip intros and talking" (SponsorBlock plus silence
trim) are switches in Settings, both on by default. They apply to songs
whose download starts from then on (a song is converted with the options in
effect when its download started). The compatibility steps are always on.

Checked with a real encode (`tests/convert.test.ts`, which runs when
ffmpeg is installed): the output has an ID3v2.3 header, is 44.1 kHz with
500 px art, and its length shows the 2 s of leading silence and most of the
4 s tail removed while the music and a 1 s mid-song gap are kept. Loudness
isn't measured by the test.

## Managed tools (`tools.ts`)

| Tool | Source | Update check |
| --- | --- | --- |
| yt-dlp | `yt-dlp_win.zip` (onedir), `SHA2-256SUMS` | every launch, hourly, before each batch of downloads (if the last check is over an hour old), and immediately when a download fails with a "YouTube changed" error (the download is then retried) |
| ffmpeg | `yt-dlp/FFmpeg-Builds` gpl-shared, `checksums.sha256` | every 30 days |
| Node.js | latest LTS from nodejs.org, `SHASUMS256.txt` | every 7 days |

- **Stable vs. nightly:** if the newest *stable* yt-dlp is the one failing,
  the app switches to yt-dlp's nightly builds, where fixes land first. It
  records which stable release was broken and switches back automatically as
  soon as a newer stable release is published.
- **Startup speed:** none of these checks block startup. Tool state is read
  from `tools.json` without spawning anything, and the first check runs 1.5 s
  after the window is up.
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

## Window code layout (`src/mainview/`)

The code is plain DOM with no framework, one module per concern.
`index.ts` is only the entry point: it connects the RPC messages, binds the
global keys and boots the window.

| File | Holds |
| --- | --- |
| `dom.ts` | `el` / `esc`, the write-only-if-different setters, `reconcile` / `replaceRow`, the rAF `schedule`, and delegated `onAction` clicks |
| `vlist.ts` | The keyed virtual list, used by My songs |
| `store.ts` | Shared state, small topics (`usb`, `queue`, `backup`, `tools`, `player`) and the USB phase helpers |
| `lookups.ts` | Cached "already added / on the USB?" checks, and which USB file each History song is (and back) |
| `songs.ts` | How a song is shown: title and artist (ID3 tags first), the second line, the tooltip and what the filter matches. Shared by My songs and the player bar |
| `api.ts` | The typed RPC calls (a promise each, even while the app starts) |
| `ui.ts` | Toasts, `outcome` (one way to report a result), `run` (busy button plus error toast), the confirm dialog, empty states, the code chip and filter boxes |
| `nav.ts` | The screen registry: `showView`, and `whenShown`, which re-renders only the screen on view |
| `player.ts`, `add.ts`, `report.ts`, `banners.ts`, `sidebar.ts` | Shared pieces (`report.ts` has the "Report a problem…" dialog; `sidebar.ts` derives the "All songs copied" moment from the queue; `add.ts` ignores a second click while an add is on its way) |
| `setup.ts` | The first-run setup screen, the overall setup percentage and "Try again" for the tools (also used by the banner and Settings) |
| `views/*.ts` | One module per screen: library ("My songs"), health (its notice), search, queue (Downloads), settings |

The bundle is built as an IIFE (`format: "iife"` in `electrobun.config.ts`),
so top-level names never land on `window`.

## UI principles

The app should feel like a simple appliance, not a tool:
See `docs/DESIGN.md` for the visual and copy rules (tokens, components,
icons, wording).

- **One obvious action per screen.** Rarely needed actions (sort, delete
  several, open in Explorer, check the USB) live in one "⋯" menu, not as
  buttons in the header; a row's rare action (Remove from History…) lives in
  that row's "⋯".
- **Four screens:** Find music, My songs, Downloads, Settings. My songs is
  one list of everything the user has: the songs on the USB and the songs in
  History, matched by `lookups.ts` (stored file name, and the names the old
  app used). Each row is on the USB and in History, on the USB only (a file
  the app didn't add), or in History only ("Not on your USB", with "Add to
  USB"). "All · On USB · Not on USB" narrows it. Without a readable USB it
  lists History, so songs can still be added for later. A saved last view of
  the old History screen ('backup') opens My songs.
- **Songs read like a music player.** Rows (and the player bar) show the ID3
  title and artist when the file has tags, which the main process reads
  (health check, or right away for songs just copied) and caches; the file
  name is shown only when it adds something.
- **No meaningless choices.** A song that's already on the stick shows
  "On your USB" instead of offering to add a duplicate.
- **Plain language first.** Technical detail (tool versions, raw yt-dlp output)
  is one "details" click away, never on screen by default.
- **Show something only when it matters.** Banners, notices and batch buttons
  ("Retry all failed", "Cancel all waiting") appear only when the situation
  they're for exists.
- **Every problem says what to do next.** A full stick offers "Free up space…",
  which opens "delete several" with the biggest songs first. A locked stick
  says to slide its lock switch. Offline says it carries on by itself. Raw
  errors and tool names stay behind "Details" and in the log file; only the
  short problem code is on screen.
- **Buttons toggle the way you'd expect.** A search result's thumbnail
  previews it (a play button is always on it) and shows stop while it plays,
  and the playing song's play button becomes pause.
- **A clear "done" moment.** When everything queued has been copied, Safely
  remove turns primary with "All songs copied" above it, until the user
  ejects, adds songs or the USB goes away. It's derived in the window from the
  queue and USB state; when the window isn't in front, the main process shows
  a Windows notification instead (`onBatchCopied`).
- **One way to report a problem.** Settings has one "Report a problem…"
  button. Its dialog offers the best way first (email when the build has a
  support address, otherwise copy) and the rest under "Other ways": save to
  the Desktop, GitHub (with its "this is public" question), copy, logs.
  Problem-code chips still copy the report for their code.
- **Each problem is said once.** No badge plus banner plus message for the
  same thing, and the Settings "!" badge appears only when the user must act
  there.
- **Tidy song names.** YouTube clutter such as "(Official Video)", "[HD]" or
  "| Official Audio" is removed from names, which show up on car displays.
  Meaningful tags like "(Live)", "(Remix)" or "(Remastered)" are kept.
- **First launch opens on "Find music"**, the user's goal, not on an empty
  USB screen. On the very first run the setup screen comes first and nothing
  else can be used until the tools are ready, so no search or song silently
  waits behind a banner.

The `ux` review renders every screen in about 40 states (first run, offline,
no stick, empty stick, damaged, unreadable, locked, full, two sticks, every
dialog and banner, small window) so each one can be judged as a
point-and-click user would.

## UI performance

- **Virtualised lists.** My songs renders only the rows in view, keyed by a
  stable id (the History id, else the file's path, so a row keeps its key
  when the USB is plugged in). With 2,000 songs plus 2,000 History entries
  that's about 20 rows and about 370 DOM nodes (each icon is a small inline
  SVG) instead of about 40,000, and switching views stays instant on a slow
  PC. The merged list is rebuilt only when the song list, History or "is the
  USB read?" changes, and sorted with one `Intl.Collator`.
- **Slim queue pushes.** Updates omit raw error text, which can be KBs per
  song. The text is fetched only when "details" is opened. Progress ticks are
  throttled, and the list isn't rebuilt on USB polls.
- **Cached health checks.** The health check remembers each file's verdict by
  size and modified time. Re-plugging a big stick costs a directory scan,
  not thousands of reads. Repair always re-reads everything.
- **Small bundles.** Both bundles are minified, and everything else is plain
  DOM with one stylesheet.

### Minimal redraws

The goal: the screen changes only where something visible changed. Every
update ends in a render function, batched to one per animation frame. None of
them touches the page unless the result differs from what is already there.

- **Unchanged updates aren't sent.** The stick is polled every 2 s (8 s if
  the fast kernel32 detection isn't available). A status
  identical to the last one sent is never sent to the window, so the window
  does no work for it.
- **Single values are written only if different.** Text, visibility, class,
  `disabled`, attributes and HTML blocks go through `setText`, `setHidden`,
  `setClass`, `setDisabled`, `setAttr` and `setHtml`. Writing the same value
  still makes the browser re-check styles and layout, so same-value writes
  are skipped.
- **Lists are keyed** (`reconcile`). Rows are matched by id. Only rows whose
  HTML changed are replaced, new ones are inserted, and gone ones removed.
  Everything else stays untouched. A replaced row keeps its already-decoded
  thumbnail and its keyboard focus (on the same action, else the row's first
  control); when a focused row goes away, focus moves to the next row, else
  the previous one. In the long lists, scrolling by one row adds one row and
  removes one.
- **Downloads is two keyed lists**, active songs and finished ones, so a song
  that finishes is one row removed and one inserted, instead of moving every
  row between its old and new place.
- **Progress ticks** update the bar and the status text in place. Only a
  change of stage (downloading → converting → copying) replaces the row.
- **Lookups are cached.** "Is this added / on the stick?" uses sets that are
  rebuilt only when the queue, History or song list changes. Refreshing 48
  search results costs 48 lookups, not 48 × the size of each list.

Measured in the test harness with 2,000 songs:

| Update | Page changes |
| --- | --- |
| Identical USB status, queue, tools or History (every screen) | 0 |
| Repeated progress tick | 0 |
| A progress tick | 2 (bar + text) |
| One song changes stage | 1 row of 5 replaced |
| One song finishes at the top of 300 (Downloads) | 1 removed + 1 inserted (it was every row) |
| A song is added (search results) | only its row (plus any row whose state changed) |
| Free space changed (My songs; nothing on other screens) | 2 (bar + text) |
| Scrolling My songs by one row | +1 / −1 row of 30 |
| Returning to search results | none to the rows |

Why not signals (Preact Signals, Solid)? Signals would make the same DOM
writes. The only thing they'd save is building and comparing a few short
strings for the areas that may have changed. That costs microseconds, while
a redraw costs milliseconds. They'd also mean a dependency and a rewrite of
the whole window.

### Low-resource tuning, checked against the sources

| Change | Why (source) |
| --- | --- |
| Progress bars animate `transform: scaleX()` instead of `width` | Only `transform`/`opacity` animate on the compositor without layout or paint (web.dev, "Stick to compositor-only properties") |
| Transitions name their properties instead of `all` | `all` also transitions layout properties when they change |
| Search results and Downloads rows use `content-visibility: auto` | The browser skips rendering rows that are off screen (web.dev, "content-visibility") |
| Thumbnails load YouTube's 120×90 image, with a fixed size | They're shown at 64×36. That's about ¼ of the pixels to download and decode, and no reflow when they arrive |
| Hidden window: no per-tick DOM updates, one render when shown again | MDN, Page Visibility API |
| No WebView2 command-line flags; GPU left on | Microsoft's WebView2 performance guidance: flags are for testing, and the GPU path is the fast path |
| Power-throttling opt-out for the app and its tools | Microsoft, "SetProcessInformation" / "Quality of Service" (see Process priority) |

Looked at and deliberately **not** changed:
- **Bun `smol` mode.** Bun documents it as reducing memory "at the cost of
  performance" (more frequent GC). The main process is small. CPU time goes
  to yt-dlp and USB writes, so trading CPU for a few MB is the wrong way
  round here.
- **MP3 quality `-V 0` (~245 kbps).** Hydrogenaudio lists `-V 0` to `-V 3` as
  normally transparent. `-V 2` (~190 kbps) would make files about 20%
  smaller, but it changes what the user gets, so it stays a product
  decision rather than a performance tweak.
- **yt-dlp `--http-chunk-size`, `-N`, `--throttled-rate`.** yt-dlp's
  YouTube extractor already downloads in chunks, and `-N` only affects
  fragmented (DASH/HLS) formats, not the plain https audio formats used here.
  `--throttled-rate` would re-extract needlessly on a genuinely slow
  connection; stalls are already handled by the idle watchdog.

## UI/UX — gaps found and how they were fixed

| Gap | Fix |
| --- | --- |
| Downloads needed a "Download to USB" click and a plugged-in stick | Downloads start immediately; copying happens automatically when the stick appears |
| yt-dlp had to be installed and updated by hand | Fully automatic, with a first-run setup screen (and a small banner for later installs) |
| `confirm()` dialogs froze the UI | Non-blocking modal |
| Raw yt-dlp errors | Plain-language errors, with "details" on demand and a Retry button |
| Separate players for library and preview; both could play at once | One player bar; preview has "Add to USB" |
| No way to tell what's already queued or on the stick | Search results show "Added" or "On your USB" |
| History couldn't restore a lost stick in one go | "Add N missing songs to USB" |
| No eject; no "don't unplug" warning | "Safely remove" button and a "Copying · don't unplug" indicator |
| Only one drive considered; letter changes broke things | Drive picker when several sticks are attached; volume-serial identity |
| No filter for large libraries or history | A filter box on My songs (which includes History) |
| Pasting a link or playlist did nothing useful | Links list their videos; "Add all" for playlists |
| Queue lost on restart | Persistent queue; finished downloads wait for the stick without re-downloading |
| Damaged or unreadable sticks were invisible | Health check with one-click Repair |
| Theme only dark/light | System / dark / light |

### Full flow audit

The user flows were traced end to end in four groups, three of them by
independent reviewers:
1. Finding, previewing and adding music.
2. The download queue.
3. The stick, repair and History.
4. Startup, shutdown and updates.

Fixes from that pass include:
- **Erasing a stick:** a stick that was merely unplugged during repair is
  never offered for formatting. The format dialog names the drive and states
  that it erases everything. Formatting is never started automatically.
- **Wrong stick:** destructive actions carry the id of the stick the user was
  looking at, and the stick is re-checked at that drive letter right before
  acting.
- **Mac/Linux/BitLocker drives:** they're flagged as "not damaged — don't
  format".
- **Write-protected sticks:** they're detected. Songs wait with a note instead
  of failing.
- **Damaged-song replacement:** it's tied to the stick it was found on, and it
  falls back to a normal copy if the damaged file's folder is gone.
- **History after a copy:** History is pushed to the UI immediately, so
  search and My songs show "On your USB" right away and nothing gets
  re-downloaded.
- **Old file names:** "Add N missing songs to USB" stays disabled until the
  stick has been fully read and the old version's names matched.
- **Stalls and offline:** a stalled download reads as a network wait, not a
  cryptic error. Age-restricted and bot-check errors no longer switch yt-dlp
  to nightly.
- **Search:** link detection moved to the main process ("youtube rewind" is a
  search, not a link). Channel links list their videos and can never download
  a whole channel.
- **Preview:** each preview gets a fresh stream after 30 minutes. A preview
  that's already playing keeps working for hours, and a failed stream is
  re-fetched and resumed where it stopped.
- **Large queues:** the Downloads list no longer rebuilds hundreds of rows on
  every USB poll. Batched updates and compact JSON keep a big queue cheap.

### Added flows (second pass)
- **Downloads:** "Retry all failed" and "Cancel all waiting". Download speed
  and time left are shown while downloading.
- **My songs** (then "On my USB"): sorting (name, newest, largest), deleting several songs at once
  (shows how much space it frees), "Open in File Explorer", and playing the
  next song automatically.
- **Search:** a "More results" button.
- **Notifications:** a Windows notification when a batch finishes copying,
  shown only if the app isn't in front.
- **Settings:** History export/import (survives a dead PC, if the exported
  file is kept somewhere else) and "Check for updates". "Open logs folder" is
  under "Other ways" in the "Report a problem…" dialog. The log file is at
  `%LOCALAPPDATA%\usb-music-manager\logs\app.log`.

### Possible next steps
- Per-song artist/title editing before copying (ID3 tags).
- Optional folder-per-artist layout on the stick.
- Measure RAM and startup on a real low-end Windows 10 machine and decide on
  the Rust main-process port with numbers.
