import type { Song } from '../../shared/types';
import { api } from '../api';
import { el, esc, onAction, setAttr, setDisabled, setHidden, setStyle, setText } from '../dom';
import { formatBytes, plural } from '../format';
import { defineView, whenShown } from '../nav';
import { isPaused, isPlaying, playUsb, setNextSong, stopPlayer, togglePause } from '../player';
import { isAttached, isReady, loadPref, savePref, setUsb, state, subscribe } from '../store';
import { icon } from '../icons';
import { bindFilter, confirmDialog, emptyState, findMusicButton, label, loadingState, outcome, run, toast } from '../ui';
import { VirtualList } from '../vlist';
import { onFreeUpSpace, renderHealth } from './health';

// ============================================================
// "On my USB": the songs on the stick, how much room is left, and the
// health notice. Rarely needed actions live in the "⋯" menu.
// ============================================================

type Sort = 'name' | 'newest' | 'largest';
const SORTS: Record<Sort, (a: Song, b: Song) => number> = {
  name: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }),
  newest: (a, b) => b.mtimeMs - a.mtimeMs,
  largest: (a, b) => b.size - a.size,
};
const isSort = (v: string | null | undefined): v is Sort => !!v && v in SORTS;

let filter = '';
let sort: Sort = (() => { const v = loadPref('librarySort'); return isSort(v) ? v : 'name'; })();
/** "Delete several" mode. */
let selecting = false;
const selected = new Set<string>();
/** relPaths in the order shown (for "Select all" and playing the next song). */
let order: string[] = [];
/** What the list currently shows; unchanged → only the visible rows are refreshed. */
let shownKey = '';
let shownView = '';

const list = new VirtualList<Song>(el('song-list'), songRow, s => s.relPath);

function songRow(s: Song): string {
  const folder = s.relPath.includes('/') ? `${s.relPath.slice(0, s.relPath.lastIndexOf('/'))} · ` : '';
  const playing = isPlaying('usb', s.relPath);
  const meta = `<div class="row-body"><div class="row-title" title="${esc(s.title)}">${esc(s.title)}</div><div class="row-meta">${esc(folder)}${formatBytes(s.size)}</div></div>`;
  if (selecting) {
    const on = selected.has(s.relPath);
    return `<div class="row selectable${on ? ' selected' : ''}" data-rel="${esc(s.relPath)}" data-action="toggle-select" role="checkbox" tabindex="0" aria-checked="${on}">
      <input type="checkbox" class="row-check" tabindex="-1" aria-hidden="true"${on ? ' checked' : ''}>${meta}</div>`;
  }
  const pause = playing && !isPaused();
  return `<div class="row${playing ? ' playing' : ''}" data-rel="${esc(s.relPath)}">
    <span class="row-lead">${icon.music}</span>${meta}
    <div class="row-actions">
      <button class="btn-icon" data-action="play" title="${pause ? 'Pause' : 'Play'}" aria-label="${pause ? 'Pause' : 'Play'} ${esc(s.title)}">${pause ? icon.pause : icon.play}</button>
      <button class="btn-icon danger" data-action="delete" title="Delete from USB" aria-label="Delete ${esc(s.title)} from your USB">${icon.trash}</button>
    </div></div>`;
}

function renderSpace(): void {
  const d = state.usb.drive;
  const card = el('space-card');
  if (!isReady(state.usb) || !d?.totalBytes) { setHidden(card, true); return; }
  setHidden(card, false);
  const bar = el('space-bar');
  setStyle(bar, '--p', ((d.totalBytes - d.freeBytes) / d.totalBytes).toFixed(3));
  bar.classList.toggle('full', !!state.usb.isFull);
  setText(el('space-free'), `${formatBytes(d.freeBytes)} free of ${formatBytes(d.totalBytes)}`);
  setText(el('space-fits'), state.usb.isFull ? 'Full' : `Room for about ${state.usb.estimatedSongsFit ?? 0} more songs`);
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

function render(): void {
  const u = state.usb;
  const ready = isReady(u);
  if (selecting && !ready) { selecting = false; selected.clear(); }
  renderSpace();
  renderHealth();
  setAttr(el('view-library'), 'data-selecting', String(selecting));
  setHidden(el('library-toolbar'), !ready || selecting);
  setHidden(el('library-filter'), !(ready && state.songs.length > 8));
  document.querySelectorAll<HTMLElement>('#library-menu [data-sort]').forEach(b => setAttr(b, 'aria-checked', String(b.dataset['sort'] === sort)));

  if (!isAttached(u)) {
    renderSelectBar();
    message(u.ejectedLabel
      ? emptyState('check', 'Your USB was safely removed', 'You can unplug it now. Songs you add are copied the next time you plug it in.', findMusicButton)
      : emptyState('plug', 'Plug in your USB', 'Songs you add are downloaded right away and copied to your USB when you plug it in.', findMusicButton));
    return;
  }
  if (!ready) { renderSelectBar(); message(''); return; } // unreadable or busy: the health notice explains
  if (!state.songs.length) {
    renderSelectBar();
    message(u.activity === 'scan' ? loadingState('Reading your USB…')
      : emptyState('music', 'No songs on this USB yet', 'Find songs and they’re copied to it automatically.', findMusicButton));
    return;
  }

  const songs = filter ? state.songs.filter(s => s.relPath.toLowerCase().includes(filter)) : state.songs;
  const total = state.songs.reduce((n, s) => n + s.size, 0);
  setText(el('library-count'), `${plural(state.songs.length, 'song')} · ${formatBytes(total)}${filter ? ` · ${songs.length} shown` : ''}`);

  const view = `${filter}|${sort}|${selecting}`;
  const key = `${u.drive?.id}|${u.songsVersion}|${view}`;
  if (key === shownKey) { list.refresh(); renderSelectBar(); return; }
  if (!songs.length) {
    message(emptyState('search', `No songs match “${filter}”`, '', `<button class="btn btn-secondary" data-action="clear-filter">${label('Show all songs')}</button>`));
    shownView = '';
    renderSelectBar();
    return;
  }
  const sorted = [...songs].sort(SORTS[sort]);
  order = sorted.map(s => s.relPath);
  list.setItems(sorted, view !== shownView); // a new filter or sort starts at the top
  shownKey = key;
  shownView = view;
  renderSelectBar();
}

function setSelecting(on: boolean): void {
  selecting = on;
  selected.clear();
  render();
}

/** "Free up space…": straight into "delete several", biggest songs first. */
function freeUpSpace(): void {
  sort = 'largest';
  setSelecting(true);
}

async function deleteOne(song: Song, button: HTMLButtonElement): Promise<void> {
  const ok = await confirmDialog({
    title: 'Delete from USB?',
    body: `“${song.title}” is removed from your USB. It stays in your History, so you can add it back later.`,
    ok: 'Delete',
  });
  if (!ok) return;
  if (isPlaying('usb', song.relPath)) stopPlayer();
  const r = await run(() => api.deleteSong(song.relPath, state.usb.drive?.id), { button });
  if (r) outcome(r.success, null, r, 'Couldn’t delete the song.');
}

async function deleteSelected(): Promise<void> {
  const rels = [...selected];
  if (!rels.length) return;
  const ok = await confirmDialog({
    title: `Delete ${plural(rels.length, 'song')} from your USB?`,
    body: 'They stay in your History, so you can add them back later.',
    ok: 'Delete',
  });
  if (!ok) return;
  if (state.player.kind === 'usb' && selected.has(state.player.key)) stopPlayer();
  const r = await run(() => api.deleteSongs(rels, state.usb.drive?.id), { button: el<HTMLButtonElement>('delete-selected-btn') });
  if (!r) return;
  outcome(!r.error, `Deleted ${plural(r.deleted, 'song')}`, r, 'Couldn’t delete the songs.');
  setSelecting(false);
}

function toggleSelected(rel: string): void {
  if (selected.has(rel)) selected.delete(rel); else selected.add(rel);
  list.refresh();
  renderSelectBar();
}

function initMenu(): void {
  const menu = el<HTMLDetailsElement>('library-menu');
  const close = (): void => { menu.open = false; };
  onAction(menu, (action, target) => {
    close();
    const v = target.dataset['sort'];
    if (action === 'sort' && isSort(v)) { sort = v; savePref('librarySort', sort); render(); }
    else if (action === 'select') setSelecting(true);
    else if (action === 'open-folder') void run(() => api.openUsbFolder()).then(r => { if (r) outcome(r.success, null, r, 'Couldn’t open the USB.'); });
    else if (action === 'check') { toast('Checking your USB…'); void run(() => api.checkHealth()).then(s => { if (s) setUsb(s); }); }
  });
  document.addEventListener('click', e => { if (menu.open && !menu.contains(e.target as Node)) close(); });
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu.open) { e.stopPropagation(); close(); menu.querySelector('summary')?.focus(); }
  });
}

export function initLibrary(): void {
  defineView('library', { render });
  onFreeUpSpace(freeUpSpace);
  setNextSong(rel => {
    const next = order[order.indexOf(rel) + 1];
    return next ? state.songs.find(s => s.relPath === next) : undefined;
  });
  subscribe('usb', whenShown('library', render));
  subscribe('queue', whenShown('library', renderHealth)); // "N songs waiting" on a full stick
  subscribe('player', whenShown('library', () => list.refresh()));

  const songList = el('song-list');
  onAction(songList, (action, target) => {
    if (action === 'clear-filter') { const f = el<HTMLInputElement>('library-filter'); f.value = ''; filter = ''; render(); f.focus(); return; }
    const rel = target.closest<HTMLElement>('.row[data-rel]')?.dataset['rel'];
    if (rel === undefined) return;
    if (action === 'toggle-select') { toggleSelected(rel); return; }
    const song = state.songs.find(s => s.relPath === rel);
    if (!song) return;
    if (action === 'play') { if (isPlaying('usb', rel)) togglePause(); else playUsb(song); }
    if (action === 'delete') void deleteOne(song, target as HTMLButtonElement);
  });
  songList.addEventListener('keydown', e => {
    const row = (e.target as Element).closest<HTMLElement>('.row[data-action="toggle-select"]');
    if (row && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); toggleSelected(row.dataset['rel']!); }
  });

  bindFilter(el<HTMLInputElement>('library-filter'), text => { filter = text; render(); });
  initMenu();
  el('select-cancel-btn').addEventListener('click', () => setSelecting(false));
  el('select-all-btn').addEventListener('click', () => {
    const all = order.every(r => selected.has(r));
    for (const r of order) { if (all) selected.delete(r); else selected.add(r); }
    list.refresh();
    renderSelectBar();
  });
  el('delete-selected-btn').addEventListener('click', () => void deleteSelected());
}
