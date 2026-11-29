# Problem codes

Every problem the app shows comes with a code like **`D22-7KQ4`**, made for
reading out over the phone:

| Part | Meaning |
| --- | --- |
| `D` | **Where** it happened (area) |
| `22` | **What** happened (kind) |
| `7KQ4` | **Which time.** It identifies this one occurrence in the log and in the problem report. The letters are chosen so they don't sound alike on the phone. |

The first three characters alone tell you the scenario. To see the exact
details, ask for the problem report:
- **Settings → Something not working? → Report a problem…** opens a dialog
  with the best way first ("Send report" or "Open email" when the build has a
  support address, otherwise "Copy problem report"). The others are under
  "Other ways": save to the Desktop, report on GitHub, copy, open the logs
  folder.
- **Clicking any code** in the app copies the report with that problem first.

The same code also appears in the log (`%LOCALAPPDATA%\usb-music-manager\logs\app.log`)
as `[incident D22-7KQ4]`, followed by the full detail.

**Tip:** paste a code or a report into a conversation with Claude, together
with this repository, and say "what does this mean / please fix it".

## Areas (first letter)

| Letter | Where | Code path |
| --- | --- | --- |
| S | Searching YouTube | `ytdlp.ts searchYoutube` via `rpc.ts` |
| P | Previewing a song | `ytdlp.ts getPreview`, `fileServer.ts proxyPreview` |
| D | Downloading / converting a song | `queue.ts downloadOne/encodeOne/onDownloadError`, `ytdlp.ts fetchAudio/encodeToStaging`, `convert.ts encodeMp3` |
| C | Copying a song onto the USB | `queue.ts copyOne`, `usbWriter.ts copyToUsb` |
| U | Other USB actions: delete, eject, scan, open | `usbController.ts`, `usbWriter.ts` |
| R | Repairing a USB | `repair.ts repairUsb` |
| F | Formatting a USB | `repair.ts formatUsb` |
| T | Setting up / updating yt-dlp, ffmpeg, Node.js | `tools.ts doEnsure` |
| H | History export / import | `data.ts`, `rpc.ts` (export/import handlers) |
| A | Anything else (app update, reports…) | `rpc.ts`, `appUpdate.ts`, `support.ts` |

## Kinds (two digits)

| No. | Meaning | Typical cause / what to do |
| --- | --- | --- |
| 01 | Network problem | No internet, DNS or server errors. The app retries by itself. |
| 02 | Download stalled | Nothing arrived for 15 minutes (connection dropped, PC slept). Retried automatically. |
| 03 | YouTube bot check | YouTube is blocking this network ("confirm you're not a bot"). Wait; try another network. |
| 05 | Tools not ready | yt-dlp / ffmpeg / Node.js still installing or missing. |
| 06 | Tool keeps disappearing | Antivirus quarantining the tools. Add an exception for `%LOCALAPPDATA%\usb-music-manager\tools`. |
| 07 | Downloader outdated | YouTube changed and yt-dlp can't handle it yet ("unable to extract…", "please report this issue"). The app updates yt-dlp at once (and falls back to its nightly build), then retries the song once. If it persists, a fixed yt-dlp isn't out yet. |
| 10 | USB missing | The stick was removed or swapped mid-way. |
| 11 | USB full | Not enough free space for the song. |
| 12 | USB write-protected | Lock switch on, or a read-only file system. |
| 13 | USB read/write error | I/O error on the stick (failing stick, bad port, unplugged mid-write). Try Repair, another port, or another stick. |
| 14 | File too big for FAT32 | Over 4 GB (very long mixes). |
| 15 | USB unreadable | RAW or corrupted file system, or a Mac/Linux/BitLocker drive. |
| 16 | USB busy | Another USB operation was running. |
| 17 | Permission declined | Reserved. (A refused Windows admin prompt for repair or format isn't a problem: the app just says to try again.) |
| 20 | Video problem (other) | See the detail: yt-dlp's message for this video. |
| 21 | Private video | — |
| 22 | Age-restricted video | Needs sign-in; not supported. |
| 23 | Video removed / unavailable | — |
| 24 | Members-only video | — |
| 25 | Live stream / premiere | Wait until it ends. |
| 26 | Blocked in this country | — |
| 27 | No playable audio | yt-dlp found no audio format. The app first updates yt-dlp and retries once (see 07); check the tools line in the report. |
| 28 | Not a YouTube link | Unsupported URL. |
| 30 | PC disk full | The local staging folder can't be written. |
| 40 | Known internal error | A handled failure. The report's `detail` has the specifics. |
| 99 | **Unexpected — a bug** | The report has the stack trace. Fix the code. |

## What a report contains

- **Codes** of the most recent problems.
- **Versions:** the app, Windows, and the tools (yt-dlp with its stable/nightly
  channel, ffmpeg, Node.js).
- **State:** the stick (phase, file system, free space, read-only, health) and
  the download queue counts.
- **Recent problems:** for each, the message shown, the context (song, link,
  action, file system) and the raw detail (yt-dlp output or stack trace).
- **The log:** the last 150 lines.

The Windows user name and home folder are replaced with `<user>` and
`%USERPROFILE%`. Song names and YouTube links are included, because they're
usually needed to reproduce a problem.

## Sending reports

| Way | Needs | Notes |
| --- | --- | --- |
| Read the code over the phone | nothing | Gives the scenario; the 4-letter part finds the details later. |
| **Copy problem report** → paste into WhatsApp/email | nothing | Private, always works. |
| **Save report to Desktop** → attach to an email | nothing | For people who prefer attachments. |
| **Open email** | build secret `USB_MUSIC_SUPPORT_EMAIL` | Opens the user's mail app addressed to you; the full report is pasted from the clipboard. |
| **Send report** (one click) | build secrets `USB_MUSIC_SUPPORT_EMAIL` + `USB_MUSIC_REPORT_KEY` (a free Web3Forms access key for your address) | Sent from the app's browser view (Web3Forms' free plan doesn't allow server-side sending). A leaked key can only email *you*. Falls back to the mail app on failure. **Not yet tested end to end.** |
| **Report on GitHub** | a GitHub account | Opens a pre-filled issue; the full report is pasted. **Public**, so the dialog warns about song names. |
