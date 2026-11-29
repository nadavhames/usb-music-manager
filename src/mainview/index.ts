import { Electroview } from 'electrobun/view';
import type {
  AppRPC, AppSettings, BackupSong, QueueItem, QueueStatus, RepairResult, Song, Theme, ToolsStatus,
  UsbOperation, UsbStatus, YoutubeSearchResult,
} from '../shared/types';

// ============================================================
// 1. STATE
// ============================================================

type View = 'library' | 'search' | 'queue' | 'backup' | 'settings';

const state = {
  view: 'library' as View,
  usb: { phase: 'absent', activity: null, healthRunning: false, drives: [], songsVersion: -1 } as UsbStatus,
  songs: [] as Song[],
  renderedSongsKey: '',
  queue: [] as QueueItem[],
  backup: [] as BackupSong[],
  backupLoaded: false,
  results: [] as YoutubeSearchResult[],
  resultsFromLink: false,
  searching: false,
  searchError: '',
  lastQuery: '',
  pendingQuery: '',
  history: loadHistory(),
  tools: null as ToolsStatus | null,
  settings: null as AppSettings | null,
  theme: 'system' as Theme,
  player: { kind: null as 'usb' | 'preview' | null, key: '', title: '', thumb: '' },
  expanded: new Set<string>(),
  libraryFilter: '',
  healthExpanded: false,
  repairResult: null as null | { text: string; ok: boolean; at: number },
  backupFilter: '',
};

// ============================================================
// 2. RPC
// ============================================================

const rpc = Electroview.defineRPC<AppRPC>({
  maxRequestTime: 120_000,
  handlers: {
    requests: {},
    messages: {
      queueUpdated({ items }) {
        state.queue = items;
        onQueueChanged();
      },
      queueProgress({ id, progress, status }) {
        const item = state.queue.find(i => i.id === id);
        if (!item) return;
        item.progress = progress;
        item.status = status;
        patchQueueRow(item);
      },
      usbStatusChanged({ status }) {
        applyUsbStatus(status);
      },
      toolsStatusChanged({ status }) {
        state.tools = status;
        renderToolsUi();
        if (status.canSearch && state.pendingQuery) {
          const q = state.pendingQuery;
          state.pendingQuery = '';
          runSearch(q);
        }
        if (state.view === 'queue') renderQueue();
      },
      backupChanged() {
        if (state.backupLoaded) loadBackup();
      },
      updateAvailable({ version }) {
        el('update-banner-text').textContent = `Version ${version} is available.`;
        el('update-banner').hidden = false;
      },
      notify({ msg, level }) { toast(msg, level); },
      usbOperationResult({ op, result }) { onUsbOperationResult(op, result); },
    },
  },
});

const ev = new Electroview({ rpc });

function req(): NonNullable<typeof ev.rpc>['request'] {
  if (!ev.rpc) throw new Error('App is still starting — try again in a moment.');
  return ev.rpc.request;
}
const api = {
  getUsbStatus:      () => req().getUsbStatus({}),
  refreshUsb:        () => req().refreshUsb({}),
  selectDrive:       (id: string) => req().selectDrive({ id }),
  ejectUsb:          () => req().ejectUsb({}),
  deleteSong:        (relPath: string) => req().deleteSong({ relPath }),
  checkHealth:       () => req().checkUsbHealth({}),
  repair:            () => req().repairUsb({}),
  format:            () => req().formatUsb({}),
  search:            (query: string) => req().searchYoutube({ query }),
  previewUrl:        (youtubeUrl: string) => req().getYoutubePreviewUrl({ youtubeUrl }),
  add:               (items: { url: string; title: string; thumbnail?: string }[]) => req().addToQueue({ items }),
  cancel:            (id: string) => req().cancelQueueItem({ id }),
  retry:             (id: string) => req().retryQueueItem({ id }),
  remove:            (id: string) => req().removeQueueItem({ id }),
  clearFinished:     () => req().clearFinished({}),
  getQueue:          () => req().getQueue({}),
  getBackup:         () => req().getBackupList({}),
  removeBackup:      (id: string) => req().removeFromBackup({ id }),
  restore:           (ids: string[]) => req().restoreFromBackup({ ids }),
  getSettings:       () => req().getSettings({}),
  setTheme:          (theme: Theme) => req().setTheme({ theme }),
  getTools:          () => req().getToolsStatus({}),
  checkUpdates:      () => req().checkToolUpdates({}),
  applyUpdate:       () => req().applyUpdate({}),
};

// ============================================================
// 3. HELPERS
// ============================================================

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function esc(s: string | undefined): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function ago(ts?: number): string {
  if (!ts) return 'never';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${plural(Math.round(s / 86400), 'day')} ago`;
}

function videoKey(url: string): string {
  const m = url.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1]! : url.trim();
}

function plural(n: number, word: string): string { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function toast(msg: string, type: 'info' | 'error' = 'info'): void {
  const t = document.createElement('div');
  t.className = `toast ${type === 'error' ? 'error' : ''}`;
  t.textContent = msg;
  el('toasts').appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, type === 'error' ? 6000 : 3000);
}

function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/** Non-blocking confirm. window.confirm() freezes the whole UI thread. */
function confirmDialog(title: string, body: string, okLabel = 'Delete'): Promise<boolean> {
  const dlg = el<HTMLDialogElement>('confirm-dialog');
  el('confirm-title').textContent = title;
  el('confirm-body').textContent = body;
  el('confirm-ok').textContent = okLabel;
  return new Promise(resolve => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
  });
}

/** Coalesce renders to one per animation frame. */
const pending = new Set<() => void>();
function schedule(fn: () => void): void {
  if (pending.has(fn)) return;
  pending.add(fn);
  if (pending.size === 1) requestAnimationFrame(() => { const fns = [...pending]; pending.clear(); fns.forEach(f => f()); });
}

function emptyState(icon: string, title: string, hint = '', action = ''): string {
  return `<div class="empty-state"><div class="empty-icon">${icon}</div><p><b>${esc(title)}</b></p>${hint ? `<p class="hint">${esc(hint)}</p>` : ''}${action}</div>`;
}
const findMusicBtn = `<button class="btn btn-primary" data-action="goto-search">🔍 Find music</button>`;

// USB phase helpers — the backend's UsbController owns the state machine.
const isAttached = (u: UsbStatus) => u.phase !== 'absent';
const isReady = (u: UsbStatus) => u.phase === 'ready';
const inMaintenance = (u: UsbStatus) => u.phase === 'ejecting' || u.phase === 'repairing' || u.phase === 'formatting';

// ============================================================
// 4. THEME
// ============================================================

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme(): void {
  const resolved = state.theme === 'system' ? (darkQuery.matches ? 'dark' : 'light') : state.theme;
  document.documentElement.dataset['theme'] = resolved;
  document.querySelectorAll<HTMLButtonElement>('[data-theme-btn]').forEach(b => {
    b.classList.toggle('active', b.dataset['themeBtn'] === state.theme);
  });
}
darkQuery.addEventListener('change', applyTheme);

// ============================================================
// 5. USB (sidebar panel + library)
// ============================================================

let notifiedHealthKey = '';
function applyUsbStatus(status: UsbStatus): void {
  const h = status.health;
  if (h && (h.state === 'damaged' || h.state === 'unreadable') && status.drive && !inMaintenance(status)) {
    const key = `${status.drive.id}|${h.checkedAt}`;
    if (key !== notifiedHealthKey && state.view !== 'library') {
      toast('Problems found on your USB — open “On my USB” to repair it.', 'error');
    }
    notifiedHealthKey = key;
  }
  if (status.songs) state.songs = status.songs;
  else if (!isAttached(status)) state.songs = [];
  state.usb = status;
  schedule(renderUsbPanel);
  if (state.view === 'library') schedule(renderLibrary);
  if (state.view === 'backup') schedule(renderBackup);
  if (state.view === 'queue') schedule(renderQueue);
  if (state.view === 'search') schedule(updateResultButtons);
}

function renderUsbPanel(): void {
  const u = state.usb;
  const ind = el('usb-indicator');
  const unhealthy = u.phase === 'unreadable' || (isReady(u) && u.health?.state === 'damaged');
  const writing = u.activity === 'copy' || u.activity === 'delete' || u.phase === 'repairing' || u.phase === 'formatting';
  ind.className = `usb-indicator ${unhealthy ? 'warn' : writing ? 'busy' : isAttached(u) ? 'connected' : 'disconnected'}`;

  if (u.phase === 'ejecting') {
    el('usb-name').textContent = 'Ejecting…';
    el('usb-sub').textContent = u.maintenanceStep ?? 'Please wait';
  } else if (u.phase === 'repairing' || u.phase === 'formatting') {
    el('usb-name').textContent = u.phase === 'repairing' ? 'Repairing USB…' : 'Formatting USB…';
    el('usb-sub').textContent = 'Don’t unplug it';
  } else if (u.phase === 'unreadable' && u.drive) {
    el('usb-name').textContent = u.drive.label || 'USB drive';
    el('usb-sub').textContent = '⚠ Needs repair';
  } else if (isReady(u) && u.drive) {
    el('usb-name').textContent = u.drive.label || `USB (${u.drive.path.replace(/\\$/, '')})`;
    el('usb-sub').textContent = `${formatBytes(u.drive.freeBytes)} free`;
  } else if (u.ejectedLabel) {
    el('usb-name').textContent = '✓ Safe to remove';
    el('usb-sub').textContent = `You can unplug ${u.ejectedLabel} now.`;
  } else {
    el('usb-name').textContent = 'No USB plugged in';
    el('usb-sub').textContent = 'Plug in a USB stick';
  }

  el('usb-busy').hidden = !writing;
  el('usb-busy').textContent = u.phase === 'repairing' ? '⚠ Repairing — don’t unplug'
    : u.phase === 'formatting' ? '⚠ Formatting — don’t unplug' : '⚠ Copying — don’t unplug';
  el('eject-btn').hidden = !(u.phase === 'ready' || u.phase === 'unreadable');

  const sel = el<HTMLSelectElement>('drive-select');
  sel.hidden = u.drives.length < 2;
  if (u.drives.length >= 2) {
    sel.innerHTML = u.drives.map(d =>
      `<option value="${esc(d.id)}" ${d.id === u.drive?.id ? 'selected' : ''}>${esc(d.label || d.path)} — ${formatBytes(d.freeBytes)} free</option>`).join('');
  }
}

function renderLibrary(): void {
  const u = state.usb;
  const list = el('song-list');

  // Space card
  const card = el('space-card');
  if (isReady(u) && u.drive && u.drive.totalBytes) {
    card.hidden = false;
    const used = ((u.drive.totalBytes - u.drive.freeBytes) / u.drive.totalBytes) * 100;
    el('space-bar').style.width = `${used.toFixed(1)}%`;
    el('space-bar').classList.toggle('full', !!u.isFull);
    el('space-free').textContent = `${formatBytes(u.drive.freeBytes)} free of ${formatBytes(u.drive.totalBytes)}`;
    el('space-fits').textContent = u.isFull ? 'Full' : `room for ~${u.estimatedSongsFit ?? 0} more`;
  } else {
    card.hidden = true;
  }

  el('library-filter').hidden = !(isReady(u) && state.songs.length > 8);
  const summary = el('library-summary');
  renderHealth();

  if (!isAttached(u)) {
    summary.hidden = true;
    state.renderedSongsKey = '';
    list.innerHTML = emptyState('🔌', u.ejectedLabel ? 'USB safely removed' : 'Plug in your USB stick',
      'Songs you add are downloaded right away and copied to the USB automatically when it’s plugged in.', findMusicBtn);
    return;
  }
  if (!isReady(u)) { // unreadable or under maintenance: the health notice explains
    summary.hidden = true;
    state.renderedSongsKey = '';
    list.innerHTML = '';
    return;
  }
  if (u.activity === 'scan' && !state.songs.length) {
    summary.hidden = true;
    state.renderedSongsKey = '';
    list.innerHTML = `<div class="loading-state"><div class="spinner"></div>Reading your USB…</div>`;
    return;
  }
  if (!state.songs.length) {
    summary.hidden = true;
    state.renderedSongsKey = '';
    list.innerHTML = emptyState('🎵', 'No music on this USB yet', 'Find songs and they’ll be put on it automatically.', findMusicBtn);
    return;
  }

  const filter = state.libraryFilter.trim().toLowerCase();
  const key = `${u.songsVersion}|${filter}`;
  const songs = filter ? state.songs.filter(s => s.relPath.toLowerCase().includes(filter)) : state.songs;
  const total = state.songs.reduce((n, s) => n + s.size, 0);
  summary.hidden = false;
  summary.innerHTML = `<span>${plural(state.songs.length, 'song')} · ${formatBytes(total)}${filter ? ` · showing ${songs.length}` : ''}</span>`;

  if (key === state.renderedSongsKey) { markPlaying(); return; }
  state.renderedSongsKey = key;

  if (!songs.length) { list.innerHTML = emptyState('🔎', 'No songs match your filter'); return; }
  const sorted = [...songs].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }));
  list.innerHTML = sorted.map(s => {
    const folder = s.relPath.includes('/') ? s.relPath.slice(0, s.relPath.lastIndexOf('/')) + ' · ' : '';
    return `<div class="row" data-rel="${esc(s.relPath)}">
      <span class="row-icon">🎵</span>
      <div class="row-body"><div class="row-title">${esc(s.title)}</div><div class="row-meta">${esc(folder)}${formatBytes(s.size)}</div></div>
      <div class="row-actions">
        <button class="btn-icon" data-action="play" title="Play" aria-label="Play ${esc(s.title)}">▶</button>
        <button class="btn-icon btn-danger" data-action="delete" title="Delete from USB" aria-label="Delete ${esc(s.title)}">🗑</button>
      </div></div>`;
  }).join('');
  markPlaying();
}

function markPlaying(): void {
  document.querySelectorAll('#song-list .row.playing').forEach(r => r.classList.remove('playing'));
  if (state.player.kind !== 'usb') return;
  const row = document.querySelector(`#song-list .row[data-rel="${CSS.escape(state.player.key)}"]`);
  row?.classList.add('playing');
}

// ============================================================
// 5b. USB HEALTH + REPAIR
// ============================================================

function renderHealth(): void {
  const u = state.usb;
  const box = el('health-notice');
  const h = u.health;
  const r = state.repairResult && Date.now() - state.repairResult.at < 120_000 ? state.repairResult : null;

  if (!isAttached(u)) { box.hidden = true; return; }

  if (u.phase === 'repairing' || u.phase === 'formatting' || u.phase === 'ejecting') {
    box.hidden = false;
    box.className = 'notice health';
    const what = u.phase === 'repairing' ? 'Repairing your USB…' : u.phase === 'formatting' ? 'Formatting your USB…' : 'Ejecting…';
    box.innerHTML = `<div class="health-row"><span class="spinner"></span><span class="health-text"><b>${what}</b> ${esc(u.maintenanceStep ?? '')}</span></div>
      <div class="hint">Keep the USB plugged in. This can take a few minutes on large sticks.</div>`;
    return;
  }

  const unreadable = h?.state === 'unreadable' || u.drive?.readable === false;
  const needs = unreadable || h?.state === 'damaged' || h?.state === 'warn';

  if (!needs) {
    if (r) {
      box.hidden = false;
      box.className = `notice health ${r.ok ? 'ok' : 'bad'}`;
      box.innerHTML = `<div class="health-row"><span class="health-text">${esc(r.text)}</span><button class="link-btn" data-action="dismiss-repair">dismiss</button></div>`;
    } else if (u.healthRunning && !h) {
      box.hidden = false;
      box.className = 'notice health';
      box.innerHTML = `<div class="health-row"><span class="spinner"></span><span class="health-text">Checking this USB for problems…</span></div>`;
    } else {
      box.hidden = true;
    }
    return;
  }

  box.hidden = false;
  box.className = `notice health ${unreadable || h?.state === 'damaged' ? 'bad' : ''}`;
  const title = unreadable ? '⚠ Windows can’t read this USB'
    : h?.state === 'damaged' ? '⚠ This USB has problems' : 'This USB needs a tidy-up';
  const text = unreadable
    ? `${esc(u.drive?.problem ?? h?.summary ?? '')} Repair will try to fix it and keep your songs.`
    : `${esc(h?.summary ?? '')} Repair fixes this and keeps your good songs${h?.damaged.some(d => d.historyId) ? '; damaged ones are downloaded again automatically' : ''}.`;

  const details: string[] = [];
  if (h && state.healthExpanded) {
    for (const d of h.damaged.slice(0, 50)) details.push(`<li><b>${esc(d.title)}</b> — ${esc(d.reason)}${d.historyId ? ' <i>(will be re-downloaded)</i>' : ''}</li>`);
    if (h.junk.length) details.push(`<li>${h.junk.length} leftover temporary file(s), e.g. ${esc(h.junk.slice(0, 3).join(', '))}</li>`);
    if (h.recoverable.length) details.push(`<li>${h.recoverable.length} song fragment(s) saved by an earlier Windows disk check can be recovered</li>`);
    if (h.fsErrors) details.push('<li>The USB’s file system has errors (usually from unplugging it while it was being written)</li>');
  }
  const formatBtn = (unreadable && r && !r.ok) || (r && /format/i.test(r.text))
    ? `<button class="btn btn-ghost btn-sm" data-action="format">Format &amp; restore songs…</button>` : '';

  box.innerHTML = `
    <div class="health-row">
      <span class="health-text"><b>${title}</b><br>${text}</span>
      <button class="btn btn-primary btn-sm" data-action="repair">🛠 Repair USB</button>
      ${formatBtn}
      ${h && !unreadable ? `<button class="link-btn" data-action="health-details">${state.healthExpanded ? 'hide details' : 'details'}</button>` : ''}
    </div>
    ${r ? `<div class="hint">${esc(r.text)}</div>` : ''}
    ${details.length ? `<ul class="health-list">${details.join('')}</ul>` : ''}`;
}

function startRepair(): void {
  const u = state.usb;
  const needsAdmin = u.drive?.readable === false || u.health?.fsErrors || u.health?.state === 'unreadable';
  const body = needsAdmin
    ? 'The app will run Windows’ own disk repair (chkdsk) on this USB, then clean up leftovers and replace damaged songs. Windows will ask for permission — choose “Yes”. Keep the USB plugged in. Note: fixing the file system can lose parts of files that are already damaged; anything Windows saves is recovered as “Recovered song …”, and damaged songs from your History are downloaded again.'
    : 'The app will remove leftover temporary files, recover song fragments and re-download damaged songs. Your good songs are not touched.';
  void confirmDialog('Repair this USB?', body, 'Repair').then(okd => {
    if (!okd) return;
    if (state.player.kind === 'usb') stopPlayer();
    state.repairResult = null;
    return api.repair().then(r => { if (!r.started) toast(r.error ?? 'Could not start the repair.', 'error'); });
  }).catch(e => toast(errMsg(e), 'error'));
}

function onUsbOperationResult(op: UsbOperation, res: RepairResult): void {
  if (op === 'eject') {
    toast(res.summary, res.success ? 'info' : 'error');
    return;
  }
  state.repairResult = { text: res.summary, ok: res.success, at: Date.now() };
  renderHealth();
  if (op === 'repair' && res.needsFormat) { askFormat(); return; }
  toast(res.success ? (op === 'repair' ? 'USB repaired' : 'USB formatted') : res.summary, res.success ? 'info' : 'error');
  if (op === 'format' && res.success && res.requeued) showView('queue');
}

function askFormat(): void {
  const n = state.backup.length;
  void confirmDialog(
    'Format this USB and restore your songs?',
    `Windows couldn’t repair it, so the songs on it can’t be read. Formatting erases the USB and makes it usable again; then the app puts ${n ? `all ${plural(n, 'song')}` : 'your songs'} from your History back on it automatically.`,
    'Format & restore',
  ).then(okd => {
    if (!okd) return;
    return api.format().then(r => { if (!r.started) toast(r.error ?? 'Could not start formatting.', 'error'); });
  }).catch(e => toast(errMsg(e), 'error'));
}

// ============================================================
// 6. PLAYER (one for both USB songs and previews)
// ============================================================

const player = () => el<HTMLAudioElement>('player');

function playUsb(relPath: string, title: string): void {
  const s = state.settings;
  if (!s) return;
  const url = `http://127.0.0.1:${s.fileServerPort}/${s.fileServerToken}/${encodeURIComponent(relPath)}`;
  state.player = { kind: 'usb', key: relPath, title, thumb: '' };
  showPlayer('Playing from USB', title, false);
  player().src = url;
  player().play().catch(() => toast('Press play on the bar below to start.', 'info'));
  markPlaying();
}

function playPreview(url: string, title: string, thumb: string): void {
  state.player = { kind: 'preview', key: url, title, thumb };
  showPlayer('Preview — loading…', title, true);
  player().removeAttribute('src');
  api.previewUrl(url)
    .then(res => {
      if (state.player.key !== url) return; // user moved on
      const s = state.settings;
      if (!res.path || !s) { el('player-label').textContent = 'Preview unavailable'; toast(res.error ?? 'Preview unavailable', 'error'); return; }
      el('player-label').textContent = 'Preview';
      player().src = `http://127.0.0.1:${s.fileServerPort}/${s.fileServerToken}/${res.path}`;
      player().play().catch(() => { /* user can press play */ });
    })
    .catch(e => { el('player-label').textContent = 'Preview failed'; toast(errMsg(e), 'error'); });
}

function showPlayer(label: string, title: string, canAdd: boolean): void {
  el('player-bar').hidden = false;
  el('player-label').textContent = label;
  el('player-title').textContent = title;
  el('player-add-btn').hidden = !canAdd;
}

function stopPlayer(): void {
  const p = player();
  p.pause();
  // Fully release the file — an open handle would block "Safely remove".
  p.removeAttribute('src');
  p.load();
  state.player = { kind: null, key: '', title: '', thumb: '' };
  el('player-bar').hidden = true;
  markPlaying();
}

// ============================================================
// 7. SEARCH
// ============================================================

function loadHistory(): string[] {
  try { const v = JSON.parse(localStorage.getItem('searchHistory') ?? '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, 8) : []; }
  catch { return []; }
}
function saveHistory(): void {
  try { localStorage.setItem('searchHistory', JSON.stringify(state.history)); } catch { /* ignore */ }
}

function isLink(q: string): boolean { return /^(https?:\/\/|www\.|youtu\.?be)/i.test(q.trim()); }

let searchSeq = 0;
function runSearch(query: string): void {
  const q = query.trim();
  if (!q) return;
  el<HTMLInputElement>('search-input').value = q;
  if (state.tools && !state.tools.canSearch) {
    state.pendingQuery = q;
    state.results = [];
    state.searchError = '';
    state.searching = true;
    renderSearch();
    return;
  }
  const seq = ++searchSeq;
  state.searching = true;
  state.searchError = '';
  state.lastQuery = q;
  renderSearch();
  api.search(q)
    .then(res => {
      if (seq !== searchSeq) return;
      state.results = res.results;
      state.resultsFromLink = isLink(q);
      state.searchError = res.error ?? '';
      if (res.results.length && !isLink(q)) {
        state.history = [q, ...state.history.filter(h => h !== q)].slice(0, 8);
        saveHistory();
      }
    })
    .catch(e => { if (seq === searchSeq) { state.results = []; state.searchError = errMsg(e); } })
    .finally(() => { if (seq === searchSeq) { state.searching = false; renderSearch(); } });
}

function renderSearchHistory(): void {
  const wrap = el('search-history');
  wrap.hidden = !state.history.length;
  el('search-history-chips').innerHTML = state.history
    .map(q => `<button class="history-chip" data-action="history" data-q="${esc(q)}">${esc(q)}</button>`).join('');
}

function resultState(r: YoutubeSearchResult): 'queued' | 'on-usb' | 'none' {
  const key = videoKey(r.url);
  if (state.queue.some(i => videoKey(i.youtubeUrl) === key && !['error', 'cancelled', 'complete'].includes(i.status))) return 'queued';
  const b = state.backup.find(x => videoKey(x.youtubeUrl) === key);
  if (b && onUsbSet().has(b.filename.toLowerCase())) return 'on-usb';
  return 'none';
}

function addButton(r: YoutubeSearchResult): string {
  const st = resultState(r);
  if (st === 'queued') return `<button class="btn btn-ghost btn-sm" disabled>✓ Added</button>`;
  if (st === 'on-usb') return `<button class="btn btn-ghost btn-sm" data-action="add">On USB · add again</button>`;
  return `<button class="btn btn-primary btn-sm" data-action="add">⬇ Add to USB</button>`;
}

function renderSearch(): void {
  renderSearchHistory();
  const list = el('search-results');
  const summary = el('search-summary');
  el<HTMLButtonElement>('search-btn').disabled = false;

  if (state.searching) {
    summary.hidden = true;
    const setup = state.pendingQuery ? 'Setting up the downloader (first run only) — your search will run automatically…' : `Searching for “${esc(state.lastQuery)}”…`;
    list.innerHTML = `<div class="loading-state"><div class="spinner"></div>${setup}</div>`;
    return;
  }
  if (state.searchError && !state.results.length) {
    summary.hidden = true;
    list.innerHTML = emptyState('⚠', state.searchError, 'Check your internet connection and try again.',
      `<button class="btn btn-ghost" data-action="retry-search">Try again</button>`);
    return;
  }
  if (!state.results.length) {
    summary.hidden = true;
    list.innerHTML = state.lastQuery
      ? emptyState('🤷', `Nothing found for “${state.lastQuery}”`, 'Try different words.')
      : emptyState('🎧', 'Find a song to put on your USB', 'Type a song or artist above — or paste a YouTube link or playlist.');
    return;
  }

  summary.hidden = !(state.resultsFromLink && state.results.length > 1);
  el('search-summary-text').textContent = `${plural(state.results.length, 'video')} in this link`;

  list.innerHTML = state.results.map((r, i) => `
    <div class="row" data-idx="${i}">
      ${r.thumbnail ? `<img class="row-thumb" src="${esc(r.thumbnail)}" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">` : '<div class="row-thumb"></div>'}
      <div class="row-body">
        <div class="row-title" title="${esc(r.title)}">${esc(r.title)}</div>
        <div class="row-meta">${esc([r.channelName, r.duration].filter(Boolean).join(' · '))}</div>
      </div>
      <div class="row-actions">
        <button class="btn btn-ghost btn-sm" data-action="preview">▶ Preview</button>
        <span class="add-slot">${addButton(r)}</span>
      </div>
    </div>`).join('');
}

function updateResultButtons(): void {
  document.querySelectorAll<HTMLElement>('#search-results .row[data-idx]').forEach(row => {
    const r = state.results[Number(row.dataset['idx'])];
    const slot = row.querySelector('.add-slot');
    if (r && slot) slot.innerHTML = addButton(r);
  });
}

function addResults(rs: YoutubeSearchResult[]): void {
  if (!rs.length) return;
  api.add(rs.map(r => ({ url: r.url, title: r.title, thumbnail: r.thumbnail })))
    .then(({ added, skipped }) => {
      if (added) toast(added === 1 ? `Added “${rs[0]!.title}”` : `Added ${added} songs`);
      else if (skipped) toast('Already in your downloads');
    })
    .catch(e => toast(errMsg(e), 'error'));
}

// ============================================================
// 8. DOWNLOADS (queue)
// ============================================================

const ACTIVE: QueueStatus[] = ['pending', 'downloading', 'converting', 'waiting-usb', 'copying'];

function onQueueChanged(): void {
  schedule(updateBadges);
  if (state.view === 'queue') schedule(renderQueue);
  if (state.view === 'search') schedule(updateResultButtons);
}

function updateBadges(): void {
  const active = state.queue.filter(i => ACTIVE.includes(i.status)).length;
  const b = el('queue-badge');
  b.textContent = String(active);
  b.hidden = active === 0;
  const errs = state.queue.filter(i => i.status === 'error').length;
  b.classList.toggle('badge-warn', errs > 0 && active === 0);
  if (errs > 0 && active === 0) { b.textContent = '!'; b.hidden = false; }
}

function statusText(i: QueueItem): string {
  const toolsReady = state.tools?.ready ?? true;
  switch (i.status) {
    case 'pending':     return toolsReady ? 'Waiting…' : 'Waiting for downloader setup…';
    case 'downloading': return `Downloading… ${i.progress}%`;
    case 'converting':  return 'Converting to MP3…';
    case 'waiting-usb': return i.error ? i.error : isReady(state.usb) ? 'Ready — copying shortly' : 'Downloaded · plug in your USB to copy it';
    case 'copying':     return `Copying to USB… ${i.progress}%`;
    case 'complete':    return `✓ On your USB${i.usbFilename ? ` as ${i.usbFilename}` : ''}`;
    case 'error':       return i.error ?? 'Failed';
    case 'cancelled':   return 'Cancelled';
  }
}

function showsBar(s: QueueStatus): boolean { return s === 'downloading' || s === 'copying' || s === 'converting'; }

function queueRow(i: QueueItem): string {
  const bar = showsBar(i.status)
    ? `<div class="progress-bar-wrap"><div class="progress-bar${i.status === 'converting' ? ' indeterminate' : ''}" style="width:${i.progress}%"></div></div>` : '';
  const actions: string[] = [];
  if (ACTIVE.includes(i.status)) actions.push(`<button class="btn-icon" data-action="cancel" title="Cancel" aria-label="Cancel">✕</button>`);
  if (i.status === 'error' || i.status === 'cancelled') {
    actions.push(`<button class="btn btn-ghost btn-sm" data-action="retry">↻ Retry</button>`);
    actions.push(`<button class="btn-icon" data-action="remove" title="Remove from list" aria-label="Remove">🗑</button>`);
  }
  if (i.status === 'error' && i.errorDetail) actions.unshift(`<button class="link-btn" data-action="details">${state.expanded.has(i.id) ? 'hide details' : 'details'}</button>`);
  const cls = i.status === 'waiting-usb' && i.error ? 'error' : i.status;
  return `<div class="row" data-qid="${esc(i.id)}">
    ${i.thumbnail ? `<img class="row-thumb" src="${esc(i.thumbnail)}" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">` : '<div class="row-thumb"></div>'}
    <div class="row-body">
      <div class="row-title" title="${esc(i.title)}">${esc(i.title)}</div>
      <div class="q-status ${cls}">${i.status === 'downloading' || i.status === 'copying' || i.status === 'converting' ? '<span class="spinner"></span>' : ''}<span class="q-text">${esc(statusText(i))}</span></div>
      ${bar}
      ${i.status === 'error' && state.expanded.has(i.id) ? `<pre class="q-detail">${esc(i.errorDetail)}</pre>` : ''}
    </div>
    <div class="row-actions">${actions.join('')}</div>
  </div>`;
}

/** Cheap in-place update for progress ticks (no list re-render). */
function patchQueueRow(i: QueueItem): void {
  if (state.view !== 'queue') return;
  const row = document.querySelector<HTMLElement>(`#queue-list .row[data-qid="${CSS.escape(i.id)}"]`);
  if (!row) return;
  const bar = row.querySelector<HTMLElement>('.progress-bar');
  if (bar) { bar.style.width = `${i.progress}%`; bar.classList.toggle('indeterminate', i.status === 'converting'); }
  const txt = row.querySelector('.q-text');
  if (txt) txt.textContent = statusText(i);
}

function renderQueue(): void {
  const list = el('queue-list');
  const q = state.queue;
  const active = q.filter(i => ACTIVE.includes(i.status));
  const waiting = q.filter(i => i.status === 'waiting-usb');
  const finished = q.filter(i => !ACTIVE.includes(i.status));

  const parts: string[] = [];
  const dl = q.filter(i => i.status === 'downloading' || i.status === 'converting').length;
  const pend = q.filter(i => i.status === 'pending').length;
  if (dl) parts.push(`${dl} downloading`);
  if (pend) parts.push(`${pend} waiting`);
  if (waiting.length) parts.push(`${waiting.length} ready for USB`);
  el('queue-summary').textContent = parts.join(' · ');
  el('clear-finished-btn').hidden = finished.length === 0;

  const notice = el('queue-notice');
  const usbFull = waiting.some(i => i.error);
  if (usbFull) {
    notice.hidden = false; notice.className = 'notice warn';
    notice.textContent = 'Your USB is full. Delete some songs from “On my USB” and the rest will be copied automatically.';
  } else if (waiting.length && !isReady(state.usb)) {
    notice.hidden = false; notice.className = 'notice';
    notice.textContent = `${plural(waiting.length, 'song')} downloaded and waiting. Plug in your USB and they’ll be copied automatically.`;
  } else if (state.tools && !state.tools.ready && active.length) {
    notice.hidden = false; notice.className = 'notice';
    notice.textContent = 'Setting up the downloader (first run only). Downloads will start by themselves in a moment.';
  } else {
    notice.hidden = true;
  }

  if (!q.length) {
    list.innerHTML = emptyState('✅', 'Nothing downloading', 'Songs you add show up here while they download and copy to your USB.', findMusicBtn);
    return;
  }
  // Active first (in order), then finished newest-first.
  const ordered = [...active, ...finished.sort((a, b) => b.addedAt - a.addedAt)];
  list.innerHTML = ordered.map(queueRow).join('');
}

// ============================================================
// 9. HISTORY (backup)
// ============================================================

function loadBackup(): void {
  api.getBackup()
    .then(list => { state.backup = list; state.backupLoaded = true; })
    .catch(e => toast(`Could not load history: ${errMsg(e)}`, 'error'))
    .finally(() => {
      if (state.view === 'backup') renderBackup();
      if (state.view === 'search') updateResultButtons();
    });
}

/** Lower-cased relative paths of songs on the stick (History stores relative paths). */
function onUsbSet(): Set<string> { return new Set(state.songs.map(s => s.relPath.toLowerCase())); }

function renderBackup(): void {
  const list = el('backup-list');
  if (!state.backupLoaded) { list.innerHTML = `<div class="loading-state"><div class="spinner"></div>Loading…</div>`; return; }

  const onUsb = onUsbSet();
  const missing = state.backup.filter(b => !onUsb.has(b.filename.toLowerCase()));
  const btn = el<HTMLButtonElement>('restore-all-btn');
  btn.disabled = !missing.length || !isReady(state.usb);
  btn.textContent = !isReady(state.usb) ? '⬇ Plug in USB to restore' :
    missing.length ? `⬇ Put ${plural(missing.length, 'missing song')} back on USB` : '✓ Everything is on your USB';

  if (!state.backup.length) {
    list.innerHTML = emptyState('📂', 'No history yet', 'Every song you add is remembered here, so you can restore it to a new USB later.', findMusicBtn);
    return;
  }
  const f = state.backupFilter.trim().toLowerCase();
  const rows = f ? state.backup.filter(b => b.title.toLowerCase().includes(f)) : state.backup;
  if (!rows.length) { list.innerHTML = emptyState('🔎', 'Nothing matches your filter'); return; }

  list.innerHTML = rows.map(b => {
    const there = isReady(state.usb) && onUsb.has(b.filename.toLowerCase());
    return `<div class="row" data-bid="${esc(b.id)}">
      ${b.thumbnail ? `<img class="row-thumb" src="${esc(b.thumbnail)}" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">` : '<div class="row-thumb"></div>'}
      <div class="row-body">
        <div class="row-title" title="${esc(b.title)}">${esc(b.title)}</div>
        <div class="row-meta">Added ${new Date(b.downloadedAt).toLocaleDateString()}</div>
      </div>
      <div class="row-actions">
        ${isReady(state.usb) ? `<span class="pill ${there ? 'ok' : ''}">${there ? 'On USB' : 'Not on USB'}</span>` : ''}
        <button class="btn btn-ghost btn-sm" data-action="readd">⬇ Add again</button>
        <button class="btn-icon btn-danger" data-action="forget" title="Remove from history" aria-label="Remove from history">🗑</button>
      </div></div>`;
  }).join('');
}

// ============================================================
// 10. SETTINGS + SETUP BANNER
// ============================================================

function renderToolsUi(): void {
  const t = state.tools;
  if (!t) return;

  // Top banner only while something essential is being installed or broken.
  const installing = t.tools.filter(x => x.status === 'installing');
  const broken = t.tools.filter(x => x.status === 'error');
  const banner = el('setup-banner');
  if (installing.length) {
    banner.hidden = false;
    banner.className = 'banner banner-info';
    const cur = installing[0]!;
    el('setup-text').textContent = `First-time setup: downloading ${cur.label.split(' (')[0]}… (this happens once)`;
    el('setup-bar').style.width = `${cur.progress ?? 0}%`;
    banner.querySelector('.spinner')?.removeAttribute('hidden');
  } else if (broken.length && !t.ready) {
    banner.hidden = false;
    banner.className = 'banner banner-warn';
    el('setup-text').textContent = `Couldn’t set up the downloader: ${broken[0]!.error ?? 'unknown error'}`;
    el('setup-bar').style.width = '0%';
  } else {
    banner.hidden = true;
  }

  el('settings-badge').hidden = !broken.length;

  el('tools-list').innerHTML = t.tools.map(x => {
    let pill = '';
    if (x.status === 'updating') pill = `<span class="pill">Checking for updates…</span>`;
    else if (x.status === 'ready') pill = `<span class="pill ok">Up to date</span>`;
    else if (x.status === 'installing') pill = `<span class="pill">Installing ${x.progress ?? 0}%</span>`;
    else if (x.status === 'error') pill = `<span class="pill err">Problem</span>`;
    else pill = `<span class="pill warn">Not installed</span>`;
    const meta = x.status === 'error' ? esc(x.error) :
      [x.version ? `Version ${esc(x.version)}` : '',
        x.channel === 'nightly' ? 'nightly build (temporary — YouTube broke the stable one; switches back at the next stable release)' : '',
        x.source === 'system' ? 'system copy' : x.checkedAt ? `checked ${ago(x.checkedAt)}` : ''].filter(Boolean).join(' · ');
    return `<div class="tool-row"><div class="row-body"><div class="row-title">${esc(x.label)}</div><div class="row-meta">${meta}</div></div>${pill}</div>`;
  }).join('');
}

function renderSettings(): void {
  applyTheme();
  renderToolsUi();
  el('app-version').textContent = state.settings?.appVersion ?? '–';
}

// ============================================================
// 11. NAVIGATION
// ============================================================

const RENDER: Record<View, () => void> = {
  library: renderLibrary, search: renderSearch, queue: renderQueue, backup: renderBackup, settings: renderSettings,
};

function showView(name: View): void {
  state.view = name;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
  document.querySelectorAll<HTMLElement>('.nav-item').forEach(n => n.classList.toggle('active', n.dataset['view'] === name));
  if (name === 'library') state.renderedSongsKey = '';
  RENDER[name]();
  if (name === 'search') setTimeout(() => el('search-input').focus(), 0);
  if (name === 'backup' && !state.backupLoaded) loadBackup();
  try { localStorage.setItem('lastView', name); } catch { /* ignore */ }
}

// ============================================================
// 12. EVENTS (delegated — one listener per list, not per row)
// ============================================================

function bindEvents(): void {
  document.querySelectorAll<HTMLElement>('.nav-item[data-view]').forEach(b =>
    b.addEventListener('click', () => showView(b.dataset['view'] as View)));

  // Any "Find music" call-to-action anywhere.
  document.addEventListener('click', e => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-action="goto-search"]');
    if (t) showView('search');
  });

  // Keyboard: Ctrl+F or "/" → search.
  document.addEventListener('keydown', e => {
    const inField = (e.target as HTMLElement).matches('input, textarea, select');
    if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.key === '/' && !inField)) {
      e.preventDefault();
      showView('search');
    }
  });

  // ── Library ──
  el('song-list').addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    const row = btn?.closest<HTMLElement>('.row[data-rel]');
    if (!btn || !row) return;
    const rel = row.dataset['rel']!;
    const song = state.songs.find(s => s.relPath === rel);
    if (!song) return;
    if (btn.dataset['action'] === 'play') playUsb(rel, song.title);
    if (btn.dataset['action'] === 'delete') {
      void confirmDialog('Delete from USB?', `“${song.title}” will be removed from the USB. It stays in your History, so you can add it back later.`)
        .then(okd => {
          if (!okd) return;
          if (state.player.kind === 'usb' && state.player.key === rel) stopPlayer();
          (btn as HTMLButtonElement).disabled = true;
          return api.deleteSong(rel).then(r => { if (!r.success) toast(r.error ?? 'Delete failed', 'error'); });
        })
        .catch(err => toast(errMsg(err), 'error'));
    }
  });
  el('library-filter').addEventListener('input', e => {
    state.libraryFilter = (e.target as HTMLInputElement).value;
    renderLibrary();
  });
  el('health-notice').addEventListener('click', e => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset['action'];
    if (a === 'repair') startRepair();
    if (a === 'format') askFormat();
    if (a === 'health-details') { state.healthExpanded = !state.healthExpanded; renderHealth(); }
    if (a === 'dismiss-repair') { state.repairResult = null; renderHealth(); }
  });
  el('refresh-usb-btn').addEventListener('click', () => {
    api.checkHealth().then(applyUsbStatus).catch(e => toast(errMsg(e), 'error'));
  });

  // ── USB panel ──
  el('drive-select').addEventListener('change', e => {
    api.selectDrive((e.target as HTMLSelectElement).value).then(applyUsbStatus).catch(err => toast(errMsg(err), 'error'));
  });
  el('eject-btn').addEventListener('click', () => {
    if (state.player.kind === 'usb') stopPlayer();
    const btn = el<HTMLButtonElement>('eject-btn');
    btn.disabled = true;
    api.ejectUsb()
      .then(r => { if (!r.started) toast(r.error ?? 'Could not eject', 'error'); })
      .catch(e => toast(errMsg(e), 'error'))
      .finally(() => { btn.disabled = false; });
  });

  // ── Search ──
  el('search-form').addEventListener('submit', e => {
    e.preventDefault();
    runSearch(el<HTMLInputElement>('search-input').value);
  });
  el('search-history').addEventListener('click', e => {
    const t = e.target as HTMLElement;
    if (t.id === 'clear-history-btn') { state.history = []; saveHistory(); renderSearchHistory(); return; }
    const chip = t.closest<HTMLElement>('[data-action="history"]');
    if (chip) runSearch(chip.dataset['q']!);
  });
  el('search-results').addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    if (!btn) return;
    if (btn.dataset['action'] === 'retry-search') { runSearch(state.lastQuery); return; }
    const row = btn.closest<HTMLElement>('.row[data-idx]');
    const r = row ? state.results[Number(row.dataset['idx'])] : undefined;
    if (!r) return;
    if (btn.dataset['action'] === 'preview') playPreview(r.url, r.title, r.thumbnail);
    if (btn.dataset['action'] === 'add') addResults([r]);
  });
  el('add-all-btn').addEventListener('click', () => addResults(state.results.filter(r => resultState(r) === 'none')));

  // ── Player ──
  el('player-close').addEventListener('click', stopPlayer);
  el('player-add-btn').addEventListener('click', () => {
    const p = state.player;
    if (p.kind === 'preview') addResults([{ id: '', url: p.key, title: p.title, thumbnail: p.thumb, duration: '', channelName: '' }]);
  });
  player().addEventListener('ended', () => { if (state.player.kind === 'usb') markPlaying(); });
  player().addEventListener('error', () => {
    if (!state.player.kind || !player().getAttribute('src')) return;
    toast(state.player.kind === 'preview' ? 'This preview can’t be played.' : 'Could not play this file.', 'error');
  });

  // ── Downloads ──
  el('queue-list').addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    const row = btn?.closest<HTMLElement>('.row[data-qid]');
    if (!btn || !row) return;
    const id = row.dataset['qid']!;
    const action = btn.dataset['action'];
    if (action === 'details') {
      if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id);
      renderQueue();
      return;
    }
    (btn as HTMLButtonElement).disabled = true;
    const call = action === 'cancel' ? api.cancel(id) : action === 'retry' ? api.retry(id) : action === 'remove' ? api.remove(id) : null;
    call?.catch(err => toast(errMsg(err), 'error'));
  });
  el('clear-finished-btn').addEventListener('click', () => { api.clearFinished().catch(e => toast(errMsg(e), 'error')); });

  // ── History ──
  el('backup-filter').addEventListener('input', e => {
    state.backupFilter = (e.target as HTMLInputElement).value;
    renderBackup();
  });
  el('backup-list').addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    const row = btn?.closest<HTMLElement>('.row[data-bid]');
    if (!btn || !row) return;
    const b = state.backup.find(x => x.id === row.dataset['bid']);
    if (!b) return;
    if (btn.dataset['action'] === 'readd') {
      api.add([{ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail }])
        .then(r => toast(r.added ? `Added “${b.title}”` : 'Already in your downloads'))
        .catch(err => toast(errMsg(err), 'error'));
    }
    if (btn.dataset['action'] === 'forget') {
      void confirmDialog('Remove from history?', `“${b.title}” will be removed from your History. Files on the USB are not touched.`, 'Remove')
        .then(okd => {
          if (!okd) return;
          return api.removeBackup(b.id).then(() => {
            state.backup = state.backup.filter(x => x.id !== b.id);
            renderBackup();
          });
        })
        .catch(err => toast(errMsg(err), 'error'));
    }
  });
  el('restore-all-btn').addEventListener('click', () => {
    const onUsb = onUsbSet();
    const ids = state.backup.filter(b => !onUsb.has(b.filename.toLowerCase())).map(b => b.id);
    api.restore(ids)
      .then(r => { toast(r.added ? `Restoring ${plural(r.added, 'song')} — see Downloads` : 'Nothing to restore'); if (r.added) showView('queue'); })
      .catch(err => toast(errMsg(err), 'error'));
  });

  // ── Settings ──
  document.querySelectorAll<HTMLButtonElement>('[data-theme-btn]').forEach(btn => btn.addEventListener('click', () => {
    state.theme = btn.dataset['themeBtn'] as Theme;
    applyTheme();
    api.setTheme(state.theme).catch(() => { /* cosmetic */ });
  }));
  el('check-updates-btn').addEventListener('click', () => {
    const btn = el<HTMLButtonElement>('check-updates-btn');
    btn.disabled = true;
    el('check-updates-result').textContent = 'Checking…';
    api.checkUpdates()
      .then(() => { el('check-updates-result').textContent = 'Checking… results appear above.'; })
      .catch(e => { el('check-updates-result').textContent = errMsg(e); })
      .finally(() => { setTimeout(() => { btn.disabled = false; el('check-updates-result').textContent = ''; }, 5000); });
  });

  // ── Banners ──
  el('update-install-btn').addEventListener('click', () => {
    const btn = el<HTMLButtonElement>('update-install-btn');
    btn.disabled = true;
    btn.textContent = 'Downloading…';
    api.applyUpdate()
      .then(r => { if (!r.success) throw new Error(r.error ?? 'Update failed'); })
      .catch(e => { toast(errMsg(e), 'error'); btn.disabled = false; btn.textContent = 'Update & restart'; });
  });
  el('update-dismiss-btn').addEventListener('click', () => { el('update-banner').hidden = true; });
  el('recovered-dismiss-btn').addEventListener('click', () => { el('recovered-banner').hidden = true; });
}

// ============================================================
// 13. BOOT — render immediately, load data in parallel
// ============================================================

function boot(): void {
  bindEvents();
  let last: View = 'library';
  try { const v = localStorage.getItem('lastView'); if (v && v in RENDER) last = v as View; } catch { /* ignore */ }
  showView(last === 'settings' ? 'library' : last);
  renderUsbPanel();

  void api.getSettings().then(s => {
    state.settings = s;
    state.theme = s.theme;
    applyTheme();
    el('app-version').textContent = s.appVersion;
    if (s.recoveredFiles.length) {
      el('recovered-text').textContent = 'Some app data was damaged (probably by a crash or power cut) and was restored from an automatic backup copy.';
      el('recovered-banner').hidden = false;
    }
  }).catch(() => applyTheme());

  void api.getUsbStatus().then(applyUsbStatus).catch(() => { /* push will arrive */ });
  void api.getQueue().then(q => { state.queue = q; onQueueChanged(); }).catch(() => { /* push will arrive */ });
  void api.getTools().then(t => { state.tools = t; renderToolsUi(); }).catch(() => { /* push will arrive */ });
  loadBackup(); // small; lets search results show "On USB"
}

applyTheme();
boot();
