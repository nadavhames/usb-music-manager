# USB Music Manager

Find music on YouTube and put it on a USB MP3 player (made for running, but
any USB stick or player works) without thinking about file formats, folders
or tools.

- **Find music**: search, or paste a YouTube link or playlist. Click a cover
  to hear a preview.
- **Add to USB**: songs download and convert to MP3 in the background right
  away, even if the USB isn't plugged in. They're copied over automatically
  the moment it is. Safely remove lights up when everything is copied.
- **My songs**: everything on the USB plus every song you've ever added
  (History), with title, artist and album from the songs' tags. Play or delete
  songs on the USB; lost or replaced the USB? One click adds the missing songs
  back.
- **USB health check and repair**: damaged USBs (including ones written by
  v0.0.x of this app) are detected when plugged in and can be repaired in one
  click; Repair also downloads damaged songs from your History again. A USB
  set up on a Mac or Linux computer is recognised as not damaged.
- **Made for running MP3 players**: every song gets even volume, the talking
  and intros of music videos cut out (SponsorBlock), no dead silence at the
  start or end, and tags and cover art that cheap players read reliably.
  Both sound options can be switched off in Settings.
- **Zero maintenance**: yt-dlp, ffmpeg and Node.js are installed on first
  launch and kept up to date automatically (checksum-verified); if YouTube
  breaks yt-dlp, the app updates it by itself.

Built for Windows 10 first (works on modest hardware), also runs on Linux.

## Development

Requires [Bun](https://bun.sh). Electrobun 2 fetches its SDK/toolchain
(the "Hutch" devkit) on first use.

```bash
bun install
```

```bash
bun run dev
```

```bash
bun run test
```

```bash
bun run build:stable
```

Release builds for Windows are produced by `.github/workflows/release.yml`
when a `v*` tag is pushed.

## Where things live (Windows)

| What | Where |
| --- | --- |
| Settings, History, download queue | `%APPDATA%\usb-music-manager\` |
| yt-dlp / ffmpeg / Node.js | `%LOCALAPPDATA%\usb-music-manager\tools\` |
| Songs being downloaded and converted | `%LOCALAPPDATA%\usb-music-manager\work\` |
| Finished songs waiting for the USB | `%LOCALAPPDATA%\usb-music-manager\staging\` |
| Log file | `%LOCALAPPDATA%\usb-music-manager\logs\app.log` |

Data files are written atomically with a `.bak` copy; a damaged file is
recovered automatically and the broken copy kept as `*.corrupt-<time>`.

## When something goes wrong

Every problem shows a short code like **`D22-7KQ4`** that can be read out over
the phone:
- **`D22`** says what happened (here: a download failed because the video is
  age-restricted).
- **`7KQ4`** finds the full details in the log.

The user can also send, copy or save a full problem report from
**Settings → Something not working? → Report a problem…**. See [docs/ERROR_CODES.md](docs/ERROR_CODES.md)
for the code list and how to read a report.

Optional, set as repository secrets for release builds (never commit them):

| Secret | Effect |
| --- | --- |
| `USB_MUSIC_SUPPORT_EMAIL` | "Report a problem…" offers email first. "Open email" opens the user's mail app addressed to you. |
| `USB_MUSIC_REPORT_KEY` | A free [Web3Forms](https://web3forms.com) access key for that address. The button becomes "Send report" and sends it in one click. |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for design decisions.
