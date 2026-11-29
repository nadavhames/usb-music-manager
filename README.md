# USB Music Manager

Find music on YouTube and put it on a USB stick (for a car stereo, an MP3
player, …) without thinking about file formats, folders or tools.

- **Find music** — search, or paste a YouTube link or playlist. Preview before adding.
- **Add to USB** — songs download and convert to MP3 in the background right
  away, even if the stick isn't plugged in. They're copied over automatically
  the moment it is.
- **On my USB** — see, play and delete what's on the stick; safely eject it.
- **History** — every song you've ever added. Lost or replaced the stick? One
  click puts them all back.
- **USB health check & repair** — damaged sticks (including ones written by
  v0.0.x of this app) are detected when plugged in and can be repaired in one
  click; damaged songs are re-downloaded automatically.
- **Made for running MP3 players** — every song gets even volume, the talking
  and intros of music videos cut out (SponsorBlock), no dead silence at the
  start or end, and tags/cover art that cheap players read reliably.
- **Zero maintenance** — yt-dlp, ffmpeg and Node.js are installed and kept up
  to date automatically (checksum-verified).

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
bun test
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
| Downloads in progress / waiting for the USB | `%LOCALAPPDATA%\usb-music-manager\staging\` |

Data files are written atomically with a `.bak` copy; a damaged file is
recovered automatically and the broken copy kept as `*.corrupt-<time>`.

## When something goes wrong

Every problem shows a short code like **`D22-7KQ4`** that can be read out over
the phone:
- **`D22`** says what happened (here: a download failed because the video is
  age-restricted).
- **`7KQ4`** finds the full details in the log.

The user can also copy, save or send a full problem report from
**Settings → Something not working?**. See [docs/ERROR_CODES.md](docs/ERROR_CODES.md)
for the code list and how to read a report.

Optional, set as repository secrets for release builds (never commit them):

| Secret | Effect |
| --- | --- |
| `USB_MUSIC_SUPPORT_EMAIL` | Adds "Email the developer". It opens the user's mail app addressed to you. |
| `USB_MUSIC_REPORT_KEY` | A free [Web3Forms](https://web3forms.com) access key for that address. The report is then sent in one click, after a consent step. |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for design decisions.
