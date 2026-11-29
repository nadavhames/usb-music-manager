# Design language

The window should feel like a calm appliance: few elements, one obvious
action per area, plain words. This page is the rulebook for every screen.
`src/mainview/index.css` holds the tokens and components, `ui.ts` the shared
building blocks, and `icons.ts` the icon set. Build new UI from those. Don't
add one-off styles.

The performance rules in `docs/ARCHITECTURE.md` ("UI performance", "Minimal
redraws", "Low-resource tuning") still apply to everything below.

## Tokens

All colours are CSS custom properties on `:root` (dark, the default) and
`[data-theme="light"]`. **No literal colours outside those two blocks.**

| Role | Token | Use |
| --- | --- | --- |
| Window | `--bg` | Behind everything |
| Surface 1 | `--surface` | Sidebar, cards, inputs, secondary buttons, menus, dialogs, toasts |
| Surface 2 | `--surface-2` | Hover on rows and nav, lead tiles, code chips |
| Surface 3 | `--surface-3` | Hover on quiet (ghost and icon) buttons, tracks, thumbnail placeholders |
| Lines | `--border`, `--border-strong` | Cards use `--border`. Controls (inputs, secondary buttons) use `--border-strong` |
| Text | `--text`, `--text-muted` | Two levels only. Muted is for meta, hints, counts and labels |
| Accent | `--accent` | Accent text, links, icons, progress, active nav |
| | `--accent-strong` + `--on-accent` | Fills behind white text: primary buttons, switches, badges |
| | `--accent-soft` | Tinted backgrounds: active nav, info notices, selected rows |
| Meaning | `--ok` `--warn` `--bad` (+ `-soft`) | Status text, notices, pills. *Info* is the accent |
| | `--bad-strong` + `--on-bad` | Danger buttons |
| | `--warn-strong` + `--on-warn` | The warning badge |
| Overlay | `--scrim`, `--shadow` | Dialog backdrop. One soft shadow for floating things (menu, dialog, toast) |

Contrast: every text token is at least 4.5:1 (WCAG AA) on `--bg`,
`--surface`, `--surface-2` and its own `-soft` tint, in both themes. White on
`--accent-strong` and `--bad-strong` is at least 4.9:1. Check the numbers
again when a colour changes.

## Type scale

The UI font is Segoe UI (system UI elsewhere), on a 20px line for body text.

| Step | Size / weight | For |
| --- | --- | --- |
| `--fs-xl` | 20 / 600 | Page title (`h1` in the view header) |
| `--fs-lg` | 16 / 600 | Dialog title, empty-state title, app name |
| `--fs-md` | 14 / 500 | Row title, nav item, search box |
| `--fs-sm` | 13 / 400 | Body, buttons (500), notices, toolbar text, menu items, toasts |
| `--fs-xs` | 12 / 400 | Row meta, hints, pills, badges, the player label |
| Section label | 12 / 600, uppercase, 0.06em | Settings section headings, menu group label (`.section-label`) |

Monospace (Consolas) is only for problem codes, the version number and raw
error details.

## Spacing, sizes, radius

- **Spacing:** 4 / 8 / 12 / 16 / 24 / 32 (`--sp-1` … `--sp-6`). Nothing in between.
- **Page gutter:** `--pad-x` (24px, 16px below 860px), the same in headers,
  toolbars, notices and lists.
- **Heights:** view header `--header-h` 64, toolbar `--toolbar-h` 48, list
  row `--row-h` 56 (fixed: the virtual lists depend on it), banner 48,
  every control `--control-h` 32.
- **Radius:** `--r-sm` 4 (thumbnails, chips, code), `--r-md` 6 (controls),
  `--r-lg` 8 (cards: notices, settings rows, menus, dialogs, toasts),
  `--r-full` (pills, badges, switch).
- **Borders:** always 1px. Cards get `--border`, controls `--border-strong`,
  and lists separate their rows with a bottom `--border`.

## Layout of a view

```
┌ view header ─ title (left) ────────────── the view's main control (right) ┐
│ notice (only while its situation exists)                                   │
├ toolbar ── count (left) ───────────── filter · batch actions · menu (right)┤
│ list rows …                                                                │
```

- Every view has the same 64px header: `h1` on the left, and on the right the
  one thing the view is about. That's the search box (Find music), the space
  meter (On my USB) and "Add N missing songs to USB" (History). No subtitles.
- The toolbar is the same on On my USB, Downloads and History: muted count
  text on the left ("9 songs · 41.2 MB"), then the filter box, batch buttons
  and the "More options" menu on the right. It's hidden when the list is
  empty.
- Notices sit between the header and the toolbar, in the gutter.

## Components

### Buttons

| Kind | Class | Use |
| --- | --- | --- |
| Primary | `.btn.btn-primary` | The one main action of an area (header, notice, dialog, empty state, player bar). **At most one per area** |
| Secondary | `.btn.btn-secondary` | Every other labelled action, including per-row actions such as "Add to USB" and "Retry" |
| Ghost | `.btn.btn-ghost` | Low-emphasis labelled actions next to a stronger one ("Preview", "Select all") |
| Danger | `.btn.btn-danger` | The confirming step of a destructive action ("Delete", "Delete selected…"). It takes the primary's place |
| Icon | `.btn-icon` (+ `.danger`) | Repeated per-row actions: play/pause, delete, cancel, remove, close, "More options". Always has an `aria-label` and a `title` |
| Link | `.link-btn` | Inline text actions: "Details", "Clear", the report links in Settings |

- All buttons are 32px high with 13px/500 text. There are no small or large
  variants.
- **Order in a group:** links, then secondary, then the primary (or danger)
  last, on the right. Dialogs read "Cancel" then the confirm button.
- **In a row:** labelled actions first, inside fixed-width slots so they line
  up from row to row. The remove, cancel or delete icon always comes last.
- **Icons on labelled buttons** only when the icon repeats one the user
  already knows from the nav or a row: Find music (search), Add to USB
  (download), Preview/Stop (play/stop), Retry (retry), Safely remove
  (eject), Delete selected (trash).
- **States** are the same on every control: hover changes the background,
  `:active` moves it down 1px, `:focus-visible` shows a 2px accent ring,
  disabled is 50% opacity, and busy (`aria-busy`) is disabled plus a spinner
  and an "…ing…" label. Use `run(work, { button, label })` and `setBusy()`.
  Don't hand-roll this.
- Set button labels with `setLabel(btn, text, icon)`, not `setText`, so the
  icon survives and unchanged labels aren't rewritten.

### Status

- **Pill** (`pill(text, tone, icon)`): a state in a row or list, such as
  "Added" (info), "On your USB" (ok), "Up to date" (ok), "Problem" (bad) or
  "Not installed" (warn). It's never clickable.
- **Badge** (`.badge`, `.badge.warn`): only on nav items. It shows a count
  of active downloads or "!".
- **Code chip** (`codeChip(code)`): a problem code. Clicking it copies the
  report. It sits under the message it belongs to.
- **Status line in a row**: `--fs-xs`, coloured by tone with `.tone-*`.
  Running is info, done is ok, failed is bad, and plain waiting is muted.
- **Spinner** (`.spinner`): the only loading indicator. It takes the text
  colour around it. Don't show a spinner next to a progress bar for the
  same thing.
- **Progress** (`.progress-track` > `.progress-bar`): scaled with
  `transform`, set through `--p`. The same bar is used for downloads,
  first-time setup and the space meter (`.full` turns it red).

### Notices and banners

One anatomy: **tone icon · title + text · actions on the right**
(`noticeHtml` / `showNotice` in `ui.ts`). Banners are the same component,
full width at the top (`.notice.banner`).

- Tones: `info` (accent, ⓘ), `ok` (check), `warn` (triangle), `bad`
  (triangle). A running task shows the spinner instead of the icon.
- The title says what's going on ("Your USB is full"). The text says what to
  do next, in one or two short sentences.
- There's at most one primary action. Dismissing is a secondary "Dismiss"
  (or "Later" for an update).
- A notice shows only while its situation exists, and each problem is said
  once (no badge plus banner plus notice for the same thing).

### Empty and loading states

- **Empty** (`emptyState(icon, title, hint, actions, tone)`): a 48px tinted
  circle with a 24px icon, then the title (16/600), a one-sentence hint, and
  one action centred underneath. The action is primary for "go do the thing"
  ("Find music") and secondary for "try again" or "show all". Errors use the
  `bad` tone.
- **Loading** (`loadingState(text)`): a spinner and a sentence ending in "…",
  in the same place as the empty state.

### Rows

```
[lead 64×36 thumb or 36×36 icon tile]  Title (14/500, one line, ellipsis)   [slots…] [icon]
                                       Meta (12, muted: "Daft Punk · 3:10")
```

- Every list uses `.row` with the same padding, the same bottom border and
  the same hover background (`--surface-2`). Selected rows use
  `--accent-soft`.
- Lead: a YouTube thumbnail (Find music, Downloads, History) or a 36px icon
  tile (On my USB). In select mode, a checkbox takes the lead's place.
- The playing row turns its title and lead tile to the accent.

### Dialogs, menus, toasts

- **Dialog** (`confirmDialog`): title as a question, one or two plain
  sentences, then "Cancel" and the confirm button. Destructive actions use
  `tone: 'danger'`, and focus starts on Cancel. When the confirm label
  starts with "Cancel…", rename the other button (`cancel: 'Keep them'`).
- **Menu** ("More options"): 32px items, radio items show a check, and
  actions are aligned with the radio labels.
- **Toast** (`toast`, `toastProblem`, `outcome`): one surface card,
  bottom right, three at most. Errors get the alert icon and the problem
  code in brackets.

## Iconography

- One set, drawn in code (`icons.ts`): 24×24 grid, 2px round stroke, shown at
  16px (18 in the nav, 24 in empty states). Play, pause, stop and "more" are
  filled. Icons take `currentColor`.
- **No emoji and no text glyphs** (✓ ⚠ ▶ ✕ 🗑 …) anywhere in the UI. They
  render differently on each Windows version and look out of place next to
  UI text.
- Icons are decorative (`aria-hidden`). An icon-only button must have an
  `aria-label` and a `title`, and a non-obvious action always has a text
  label.
- Each icon is one constant string, reused. In static HTML, write
  `<i data-icon="name"></i>`; `fillIcons()` swaps it at start-up. Add an icon
  only when an existing one can't carry the meaning, and keep it to a single
  `<path>`.

## Copy

- **Sentence case** everywhere: titles, buttons, menu items and section
  labels (the uppercase look is CSS). Screen names keep their capitals:
  Find music, On my USB, Downloads, History, Settings. When you refer to one
  in text, put it in curly quotes: open “On my USB”.
- **One word per thing:**
  - **USB** is the device ("your USB", "Plug in your USB"). Never "stick",
    "USB stick" or "drive", except when quoting Windows.
  - **Song** is what the user handles. Use "video" only where it's about
    YouTube itself.
  - **History** is the list of everything ever added.
- **One verb per action:**

  | Action | Words |
  | --- | --- |
  | Download a song and copy it to the USB | **Add to USB** (also "Add all to USB", "Add 3 missing songs to USB") |
  | Already queued / already there | **Added** / **On your USB** |
  | Take a song off the USB | **Delete** (asks first) |
  | Take an entry off a list (History, Downloads) | **Remove** |
  | Stop a download | **Cancel** |
  | Try a failed thing again | **Retry** (per song), **Try again** (search, setup) |
  | Hide a message | **Dismiss** |
  | Eject | **Safely remove** |

- **"…" (U+2026)** goes on actions that open a dialog or need more input
  ("Repair USB…", "Import…", "Delete selected…"), and on ongoing states
  ("Checking…", "Downloading… 35%"). It doesn't go on placeholders or on
  plain actions.
- **Separators:** " · " between metadata parts ("9 songs · 41.2 MB",
  "Downloaded · waiting for your USB"). Don't use dashes as separators.
- **Punctuation:** curly quotes “ ” and apostrophes ’. Use "and", not "&".
  No capitals for emphasis.
- **Voice:** short, plain sentences that say what happens next ("They’re
  copied automatically when you plug it in"). Use contractions
  (couldn’t, isn’t, they’re). Failures read "Couldn’t …". Error codes and
  tool names stay out of sight until "Details".

## Dos and don'ts

| Do | Don't |
| --- | --- |
| Use a token for every colour, size, radius and gap | Write literal colours or off-scale pixel values in components |
| Give each area one primary action | Fill a list with blue buttons |
| Reuse `notice`, `emptyState`, `pill`, `run`, `confirmDialog` | Build a one-off banner, spinner or dialog |
| Keep icons in `icons.ts` and reuse the string | Use emoji or text symbols, or recreate SVG per row |
| Show a state once, in the place it belongs | Repeat it in a badge, a banner and a toast |
| Animate only `transform` and `opacity`, and name the properties | Use `transition: all`, blur or heavy shadows |
| Keep `--row-h` in sync with the row's real height | Let a virtual-list row grow (details go in Downloads, which isn't virtualised) |
