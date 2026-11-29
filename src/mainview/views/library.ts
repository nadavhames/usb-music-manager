import type { BackupSong, Song } from '../../shared/types';
import { addSongs } from '../add';
import { api } from '../api';
import { el, esc, onAction, setAttr, setDisabled, setHidden, setHtml, setStyle, setText } from '../dom';
import { errMsg, formatBytes, plural } from '../format';
import { ADD_LABELS, addState, historyOf, isOnUsb, usbFileOf } from '../lookups';
import { defineView, showView, whenShown } from '../nav';
import { isPaused, isPlaying, playUsb, setNextSong, stopPlayer, togglePause } from '../player';
import { isAttached, isReady, loadPref, savePref, setBackup, setUsb, state, subscribe } from '../store';
import { icon } from '../icons';
import { songMeta, songSearchText, songTitle, songTooltip } from '../songs';
import { bindFilter, confirmDialog, emptyState, findMusicButton, label, loadingState, outcome, pill, run, setLabel, thumbImg, toast, toastProblem } from '../ui';
import { VirtualList } from '../vlist';
import { onFreeUpSpace, renderHealth, watchManualCheck } from './health';

// ============================================================
// "My songs": every song the user has — the songs on the stick and their
// History (everything ever added), in one list. Each row is on the USB and in
// History, on the USB only (e.g. copied there by hand), or in History only
// (not on this USB: "Add to USB"). The header has the space card and "Add N
// missing songs to USB"; rarely needed actions live in the "⋯" menus.
// ============================================================

/** One row: a file on the stick, a History song, or both. */
interface Entry {
  /** Stable: the History id when there is one (it survives plugging the USB in), else the file's path. */
  key: string;
  /** On the stick (only once the stick has been read). */
  song?: Song;
  /** In History. */
  hist?: BackupSong;
  title: string;
  /** Lower-case text the filter matches: title, artist, album, file name. */
  find: string;
  /** For "Newest first": when it was added (or copied, for files the app didn't add). */
  added: number;
  size: number;
}

type Sort = 'name' | 'newest' | 'largest';
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const byName = (a: Entry, b: Entry): number => collator.compare(a.title, b.title) || (a.key < b.key ? -1 : 1);
const SORTS: Record<Sort, (a: Entry, b: Entry) => number> = {
  name: byName,
  newest: (a, b) => b.added - a.added || byName(a, b),
  largest: (a, b) => b.size - a.size || byName(a, b),
};
const isSort = (v: string | null | undefined): v is Sort => !!v && v in SORTS;

/** All · On USB · Not on USB (only offered while a USB is ready and there is History). */
type Scope = 'all' | 'on' | 'off';
const isScope = (v: string | undefined): v is Scope => v === 'all' || v === 'on' || v === 'off';

let filter = '';
/** The user's chosen sort ("Free up space…" shows the biggest first only while selecting). */
const savedSort = (): Sort => { const v = loadPref('librarySort'); return isSort(v) ? v : 'name'; };
let sort: Sort = savedSort();
let scope: Scope = 'all';
/** "Delete several" mode (only the songs on the USB are listed). */
let selecting = false;
const selected = new Set<string>();
/** relPaths of the songs on the USB in the order shown (for "Select all" and playing the next song). */
let order: string[] = [];
/** What the list currently shows; unchanged → only the visible rows are refreshed. */
let shownKey = '';
let shownView = '';

const list = new VirtualList<Entry>(el('song-list'), entryRow, e => e.key);

// ── The merged list (rebuilt only when the songs, History or "is the USB read?" change) ──

let built: { songs: Song[]; backup: BackupSong[]; ready: boolean; entries: Entry[]; byKey: Map<string, Entry>; version: number } | null = null;

function entries(): { entries: Entry[]; byKey: Map<string, Entry>; version: number } {
  const ready = isReady(state.usb);
  if (built?.songs === state.songs && built.backup === state.backup && built.ready === ready) return built;
  const out: Entry[] = [];
  for (const b of state.backup) {
    const song = ready ? usbFileOf(b) : undefined;
    const title = song ? songTitle(song, b) : b.title;
    const t = Date.parse(b.downloadedAt);
    out.push({ key: `h:${b.id}`, song, hist: b, title, find: song ? songSearchText(song, b) : b.title.toLowerCase(),
      added: Number.isNaN(t) ? song?.mtimeMs ?? 0 : t, size: song?.size ?? 0 });
  }
  if (ready) {
    for (const s of state.songs) {
      if (historyOf(s)) continue;
      out.push({ key: `f:${s.relPath}`, song: s, title: songTitle(s, undefined), find: songSearchText(s), added: s.mtimeMs, size: s.size });
    }
  }
  const byKey = new Map(out.map(e => [e.key, e]));
  built = { songs: state.songs, backup: state.backup, ready, entries: out, byKey, version: (built?.version ?? 0) + 1 };
  return built;
}

// ── Rows ──

function addedOn(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `Added ${d.toLocaleDateString()}`;
}

const EMPTY_SLOT = '<span class="icon-slot"></span>';

function entryRow(e: Entry): string {
  const s = e.song;
  const title = esc(e.title);
  const meta = s ? songMeta(s, e.title)
    : `<div class="row-meta">${esc([isReady(state.usb) ? 'Not on your USB' : '', addedOn(e.hist!.downloadedAt)].filter(Boolean).join(' · '))}</div>`;
  const body = `<div class="row-body" title="${s ? songTooltip(s, e.title) : title}"><div class="row-title">${title}</div>${meta}</div>`;
  if (selecting && s) {
    const on = selected.has(s.relPath);
    return `<div class="row selectable${on ? ' selected' : ''}" data-rel="${esc(s.relPath)}" data-action="toggle-select" role="checkbox" tabindex="0" aria-checked="${on}">
      <input type="checkbox" class="row-check" tabindex="-1" aria-hidden="true"${on ? ' checked' : ''}>${body}</div>`;
  }
  const playing = !!s && isPlaying('usb', s.relPath);
  const lead = e.hist?.thumbnail ? thumbImg(e.hist.thumbnail) : `<span class="row-lead wide">${icon.music}</span>`;

  // The status (or "Add to USB") in a fixed slot, then the icon actions in fixed slots, so rows line up.
  // With no History every row is simply on the USB: no status and no "⋯" (the screen looks as it always did).
  const history = state.backup.length > 0;
  let slot: string;
  if (s) slot = history ? pill(ADD_LABELS['on-usb'], 'ok', 'check') : '';
  else {
    const st = addState(e.hist!.youtubeUrl);
    slot = st === 'none'
      ? `<button class="btn btn-secondary" data-action="readd" aria-label="Add ${title} to USB">${label(ADD_LABELS.none, 'download')}</button>`
      : pill(ADD_LABELS[st], st === 'on-usb' ? 'ok' : 'info', 'check');
  }
  const pause = playing && !isPaused();
  // Without a readable USB no row can be played or deleted: no empty slots either.
  const slots = isReady(state.usb);
  const play = s ? `<button class="btn-icon" data-action="play" title="${pause ? 'Pause' : 'Play'}" aria-label="${pause ? 'Pause' : 'Play'} ${title}">${pause ? icon.pause : icon.play}</button>` : slots ? EMPTY_SLOT : '';
  const del = s ? `<button class="btn-icon danger" data-action="delete" title="Delete from USB" aria-label="Delete ${title} from your USB">${icon.trash}</button>` : slots ? EMPTY_SLOT : '';
  const more = e.hist ? `<button class="btn-icon" data-action="row-menu" title="More options" aria-label="More options for ${title}" aria-haspopup="menu" aria-expanded="false">${icon.more}</button>` : history ? EMPTY_SLOT : '';
  return `<div class="row${playing ? ' playing' : ''}"${s ? ` data-rel="${esc(s.relPath)}"` : ''}>
    ${lead}${body}
    <div class="row-actions">${slot ? `<span class="add-slot">${slot}</span>` : ''}${play}${del}${more}</div></div>`;
}

// ── Header: space card and "Add N missing songs to USB" ──

function renderSpace(): void {
  const d = state.usb.drive;
  const card = el('space-card');
  if (!isReady(state.usb) || !d?.totalBytes) { setHidden(card, true); return; }
  setHidden(card, false);
  const bar = el('space-bar');
  setStyle(bar, '--p', ((d.totalBytes - d.freeBytes) / d.totalBytes).toFixed(3));
  bar.classList.toggle('full', !!state.usb.isFull);
  setText(el('space-free'), `${formatBytes(d.freeBytes)} free of ${formatBytes(d.totalBytes)}`);
  setText(el('space-fits'), state.usb.isFull ? 'Full' : `Room for about ${plural(state.usb.estimatedSongsFit ?? 0, 'more song')}`);
}

/** History songs that aren't on the USB and aren't already in Downloads. */
const missingSongs = (): BackupSong[] => state.backup.filter(b => !isOnUsb(b) && addState(b.youtubeUrl) === 'none');

function renderRestore(): void {
  const btn = el<HTMLButtonElement>('restore-all-btn');
  const ready = isReady(state.usb);
  // Until the stick has been fully read (and old names matched), "missing"
  // would wrongly be everything → duplicate downloads. Wait for it.
  const settling = state.usb.activity === 'scan' || state.usb.healthRunning;
  const missing = ready ? missingSongs().length : 0;
  // Shown while there is something to add (or something to wait for); "nothing missing" needs no button.
  setHidden(btn, !state.backup.length || selecting || (ready && !settling && !missing));
  setDisabled(btn, !ready || settling || !missing);
  setAttr(btn, 'aria-busy', ready && settling ? 'true' : null);
  if (!ready) {
    // Plugged in but not usable yet: say why instead of asking to plug it in.
    if (!isAttached(state.usb)) setLabel(btn, 'Plug in your USB to add them', 'plug');
    else if (state.usb.phase === 'unreadable') setLabel(btn, state.usb.drive?.foreign ? 'Format your USB to add them' : 'Repair your USB to add them', 'alert');
    else setLabel(btn, 'Wait for your USB to add them', 'plug');
  }
  else if (settling) setHtml(btn, `<span class="spinner"></span>${esc('Checking what’s on your USB…')}`);
  else if (missing) setLabel(btn, `Add ${plural(missing, 'missing song')} to USB`, 'download');
}

function renderSelectBar(): void {
  setHidden(el('select-bar'), !selecting);
  if (!selecting) return;
  let bytes = 0;
  for (const s of state.songs) if (selected.has(s.relPath)) bytes += s.size;
  const n = selected.size;
  setText(el('select-count'), n ? `${plural(n, 'song')} selected · frees ${formatBytes(bytes)}` : 'Select the songs to delete');
  setText(el('select-all-btn'), order.length && order.every(r => selected.has(r)) ? 'Select none' : 'Select all');
  setDisabled(el('delete-selected-btn'), n === 0);
}

/** Show a message instead of songs. */
function message(html: string): void {
  shownKey = '';
  order = [];
  list.showMessage(html);
}

const showAll = (text = 'Show all songs'): string => `<button class="btn btn-secondary" data-action="clear-filter">${label(text)}</button>`;

function render(): void {
  const u = state.usb;
  const ready = isReady(u);
  if (selecting && !ready) { selecting = false; selected.clear(); sort = savedSort(); }
  renderSpace();
  renderHealth();
  renderRestore();
  setAttr(el('view-library'), 'data-selecting', String(selecting));
  document.querySelectorAll<HTMLElement>('#library-menu [data-sort]').forEach(b => setAttr(b, 'aria-checked', String(b.dataset['sort'] === sort)));
  document.querySelectorAll<HTMLElement>('#library-menu .usb-only').forEach(b => setHidden(b, !ready));

  const all = entries();
  if (menuFor && !all.byKey.has(menuFor.key)) closeRowMenu(); // its song is gone
  const reading = ready && u.activity === 'scan' && !state.songs.length;
  setHidden(el('library-toolbar'), !all.entries.length || reading || selecting);
  if (reading) { renderSelectBar(); message(loadingState('Reading your USB…')); return; }
  if (!all.entries.length) {
    renderSelectBar();
    if (!isAttached(u)) {
      message(u.ejectedLabel
        ? emptyState('check', 'Your USB was safely removed', 'You can unplug it now. Songs you add are copied the next time you plug it in.', findMusicButton)
        : emptyState('plug', 'Plug in your USB', 'Songs you add are downloaded right away and copied to your USB when you plug it in.', findMusicButton));
    } else if (!ready) message(''); // unreadable or busy: the health notice explains
    else message(emptyState('music', 'No songs on this USB yet', 'Find songs and they’re copied to it automatically.', findMusicButton));
    return;
  }

  // The scope buttons only make sense when both kinds of row can exist.
  const scoped = ready && state.backup.length > 0 && !selecting;
  const sc: Scope = scoped ? scope : 'all';
  let rows = selecting ? all.entries.filter(e => e.song) : all.entries;
  if (filter) rows = rows.filter(e => e.find.includes(filter));
  let on = 0;
  for (const e of rows) if (e.song) on++;
  setHidden(el('library-scope'), !scoped);
  if (scoped) {
    const counts: Record<Scope, number> = { all: rows.length, on, off: rows.length - on };
    el('library-scope').querySelectorAll<HTMLElement>('[data-scope]').forEach(b => {
      const s = b.dataset['scope'] as Scope;
      setAttr(b, 'aria-pressed', String(s === sc));
      setText(b.querySelector('.seg-count')!, String(counts[s]));
    });
    setText(el('library-count'), '');
  } else {
    // "9 songs · 41.2 MB" (USB songs only), or how many History songs there are (no USB).
    const total = ready ? state.songs.length : all.entries.length;
    setText(el('library-count'), `${plural(total, 'song')}${ready ? ` · ${formatBytes(state.songs.reduce((n, s) => n + s.size, 0))}` : ''}${filter ? ` · ${rows.length} shown` : ''}`);
  }
  setHidden(el('library-filter'), all.entries.length <= 8 && !filter);
  if (sc !== 'all') rows = rows.filter(e => !!e.song === (sc === 'on'));

  const view = `${filter}|${sort}|${sc}|${selecting}`;
  const key = `${all.version}|${view}`;
  if (key === shownKey) { list.refresh(); renderSelectBar(); return; }
  if (!rows.length) {
    message(filter ? emptyState('search', `No songs match “${filter}”`, '', showAll())
      : sc === 'off' ? emptyState('check', 'Everything is on your USB', 'Every song in your History is on this USB.', showAll())
      : emptyState('music', 'No songs on this USB yet', 'Add songs and they’re copied to it automatically.', showAll()));
    shownView = '';
    renderSelectBar();
    return;
  }
  const sorted = [...rows].sort(SORTS[sort]);
  order = [];
  for (const e of sorted) if (e.song) order.push(e.song.relPath);
  list.setItems(sorted, view !== shownView); // a new filter, sort or scope starts at the top
  shownKey = key;
  shownView = view;
  renderSelectBar();
}

function setSelecting(on: boolean): void {
  selecting = on;
  selected.clear();
  if (on) {
    // The filter box is hidden while selecting: don't leave a filter applied that nobody can see.
    el<HTMLInputElement>('library-filter').value = '';
    filter = '';
  } else {
    sort = savedSort(); // "Free up space…" sorted by size only for the selection
  }
  render();
}

/** "Free up space…": straight into "delete several", biggest songs first. */
function freeUpSpace(): void {
  sort = 'largest';
  setSelecting(true);
}

/** Say so when the USB was swapped while a "Delete?" question was open: nothing is deleted then. */
function sameUsb(driveId: string | undefined): boolean {
  if (isReady(state.usb) && state.usb.drive?.id === driveId) return true;
  toast('Your USB changed, so nothing was deleted. Please try again.', 'error');
  return false;
}

// ── Actions ──

async function deleteOne(e: Entry, button: HTMLButtonElement): Promise<void> {
  const song = e.song!;
  const driveId = state.usb.drive?.id; // the USB the user is looking at, not whichever is there after the question
  const ok = await confirmDialog({
    title: 'Delete from USB?',
    body: `“${e.title}” is removed from your USB. `
      + (e.hist ? 'It stays in “My songs”, so you can add it back later.' : 'This app didn’t add it, so it can’t be added back from here.'),
    ok: 'Delete',
  });
  if (!ok || !sameUsb(driveId)) return;
  if (isPlaying('usb', song.relPath)) stopPlayer();
  const r = await run(() => api.deleteSong(song.relPath, driveId), { button });
  if (r) outcome(r.success, null, r, 'Couldn’t delete the song.');
}

async function deleteSelected(): Promise<void> {
  const rels = [...selected];
  if (!rels.length) return;
  const unknown = state.songs.filter(s => selected.has(s.relPath) && !historyOf(s)).length;
  const driveId = state.usb.drive?.id;
  const ok = await confirmDialog({
    title: `Delete ${plural(rels.length, 'song')} from your USB?`,
    body: unknown === 0 ? 'They stay in “My songs”, so you can add them back later.'
      : unknown === rels.length ? 'This app didn’t add them, so they can’t be added back from here.'
      : `${unknown} of them weren’t added by this app and can’t be added back from here. The rest stay in “My songs”.`,
    ok: 'Delete',
  });
  if (!ok) return;
  if (!sameUsb(driveId)) { setSelecting(false); return; } // the selection was of the other USB's songs
  if (state.player.kind === 'usb' && selected.has(state.player.key)) stopPlayer();
  const r = await run(() => api.deleteSongs(rels, driveId), { button: el<HTMLButtonElement>('delete-selected-btn') });
  if (!r) return;
  const failed = rels.length - r.deleted;
  if (r.deleted && failed > 0) toastProblem(`Deleted ${plural(r.deleted, 'song')}. ${failed} couldn’t be deleted.`, r.incident);
  else outcome(!r.error && failed <= 0, `Deleted ${plural(r.deleted, 'song')}`, r, 'Couldn’t delete the songs.');
  setSelecting(false);
}

async function forget(e: Entry): Promise<void> {
  const b = e.hist!;
  const ok = await confirmDialog({
    title: 'Remove from History?',
    body: e.song ? `“${e.title}” is no longer remembered by the app. It stays on your USB.`
      : `“${e.title}” is removed from “My songs”. You can find it again in “Find music”.`,
    ok: 'Remove',
  });
  if (!ok) return;
  const r = await run(() => api.removeBackup(b.id));
  if (r) setBackup(state.backup.filter(x => x.id !== b.id));
}

async function restoreMissing(): Promise<void> {
  const ids = missingSongs().map(b => b.id);
  if (!ids.length) return;
  const r = await run(() => api.restore(ids), { button: el<HTMLButtonElement>('restore-all-btn') });
  if (!r) return;
  toast(r.added ? `Adding ${plural(r.added, 'song')} to your USB. See “Downloads”.` : r.skipped ? 'Already in “Downloads”' : 'Nothing to add');
  if (r.added) showView('queue');
}

export async function loadBackup(): Promise<void> {
  try { setBackup(await api.getBackup()); } catch (e) { toast(`Couldn’t load your History: ${errMsg(e)}`, 'error'); }
}

function toggleSelected(rel: string): void {
  if (selected.has(rel)) selected.delete(rel); else selected.add(rel);
  list.refresh();
  renderSelectBar();
}

function clearFilter(): void {
  const f = el<HTMLInputElement>('library-filter');
  f.value = '';
  filter = '';
  scope = 'all';
  render();
  if (!f.hidden) f.focus();
}

// ── Menus: "More options" in the toolbar, and one shared per-row menu ──

function initMenu(): void {
  const menu = el<HTMLDetailsElement>('library-menu');
  const close = (): void => { menu.open = false; };
  onAction(menu, (action, target) => {
    close();
    const v = target.dataset['sort'];
    if (action === 'sort' && isSort(v)) { sort = v; savePref('librarySort', sort); render(); }
    else if (action === 'select') setSelecting(true);
    else if (action === 'open-folder') void run(() => api.openUsbFolder()).then(r => { if (r) outcome(r.success, null, r, 'Couldn’t open the USB.'); });
    else if (action === 'check') {
      toast('Checking your USB…');
      watchManualCheck(); // says "No problems found" when it ends well
      void run(() => api.checkHealth()).then(s => { if (s) setUsb(s); });
    }
  });
  document.addEventListener('click', e => { if (menu.open && !menu.contains(e.target as Node)) close(); });
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu.open) { e.stopPropagation(); close(); menu.querySelector('summary')?.focus(); }
  });
}

/** The row whose "⋯" opened the row menu, and that button (focus goes back to it). */
let menuFor: { key: string; button: HTMLElement } | null = null;

function openRowMenu(key: string, button: HTMLElement): void {
  const m = el('row-menu');
  if (menuFor?.key === key) { closeRowMenu(true); return; } // second click closes (the row may have been redrawn)
  closeRowMenu();
  menuFor = { key, button };
  setAttr(button, 'aria-expanded', 'true');
  setHidden(m, false);
  const r = button.getBoundingClientRect();
  const below = r.bottom + 4 + m.offsetHeight <= window.innerHeight;
  setStyle(m, 'top', `${below ? r.bottom + 4 : r.top - 4 - m.offsetHeight}px`);
  setStyle(m, 'right', `${Math.max(8, window.innerWidth - r.right)}px`);
  m.querySelector<HTMLElement>('button')?.focus();
}

/** The row's "⋯" as it is now (the row may have been redrawn while its menu was open). */
function rowMenuButton(key: string, old: HTMLElement): HTMLElement | null {
  if (old.isConnected) return old;
  const row = Array.from(el('song-list').querySelectorAll<HTMLElement>('.row')).find(r => r.dataset['k'] === key);
  return row?.querySelector<HTMLElement>('[data-action="row-menu"]') ?? null;
}

function closeRowMenu(refocus = false): void {
  if (!menuFor) return;
  const { key } = menuFor;
  const button = rowMenuButton(key, menuFor.button);
  menuFor = null;
  setHidden(el('row-menu'), true);
  if (button) setAttr(button, 'aria-expanded', 'false');
  if (refocus) button?.focus();
}

function initRowMenu(): void {
  const m = el('row-menu');
  onAction(m, action => {
    const e = menuFor ? entries().byKey.get(menuFor.key) : undefined;
    closeRowMenu(true);
    if (e && action === 'forget') void forget(e);
  });
  m.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closeRowMenu(true); } });
  document.addEventListener('click', e => {
    if (!menuFor) return;
    const t = e.target as Node;
    const button = rowMenuButton(menuFor.key, menuFor.button);
    if (!m.contains(t) && !button?.contains(t)) closeRowMenu();
  });
  el('song-list').addEventListener('scroll', () => closeRowMenu(), { passive: true });
  window.addEventListener('resize', () => closeRowMenu());
}

export function initLibrary(): void {
  defineView('library', { render, onShow: () => { if (!state.backupLoaded) void loadBackup(); } });
  onFreeUpSpace(freeUpSpace);
  setNextSong(rel => {
    const next = order[order.indexOf(rel) + 1];
    return next ? state.songs.find(s => s.relPath === next) : undefined;
  });
  // The queue changes the "Added" pills and the full notice's "N songs waiting".
  subscribe(['usb', 'backup', 'queue'], whenShown('library', render));
  subscribe('player', whenShown('library', () => list.refresh()));

  const songList = el('song-list');
  onAction(songList, (action, target) => {
    if (action === 'clear-filter') { clearFilter(); return; }
    const row = target.closest<HTMLElement>('.row');
    if (action === 'toggle-select') { const rel = row?.dataset['rel']; if (rel !== undefined) toggleSelected(rel); return; }
    const e = entries().byKey.get(row?.dataset['k'] ?? '');
    if (!e) return;
    const s = e.song;
    if (action === 'play' && s) { if (isPlaying('usb', s.relPath)) togglePause(); else playUsb(s); }
    else if (action === 'delete' && s) void deleteOne(e, target as HTMLButtonElement);
    else if (action === 'readd' && e.hist) void addSongs([{ url: e.hist.youtubeUrl, title: e.hist.title, thumbnail: e.hist.thumbnail }], target as HTMLButtonElement);
    else if (action === 'row-menu') openRowMenu(e.key, target);
  });
  songList.addEventListener('keydown', e => {
    const row = (e.target as Element).closest<HTMLElement>('.row[data-action="toggle-select"]');
    if (row && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); toggleSelected(row.dataset['rel']!); }
  });

  onAction(el('library-scope'), (_action, target) => {
    const v = target.dataset['scope'];
    if (isScope(v) && v !== scope) { scope = v; render(); }
  });
  bindFilter(el<HTMLInputElement>('library-filter'), text => { filter = text; render(); });
  initMenu();
  initRowMenu();
  el('restore-all-btn').addEventListener('click', () => void restoreMissing());
  el('select-cancel-btn').addEventListener('click', () => setSelecting(false));
  el('select-all-btn').addEventListener('click', () => {
    const all = order.every(r => selected.has(r));
    for (const r of order) { if (all) selected.delete(r); else selected.add(r); }
    list.refresh();
    renderSelectBar();
  });
  el('delete-selected-btn').addEventListener('click', () => void deleteSelected());
}
