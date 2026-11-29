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
  resultsArePlaylist: false,
  playlistUrl: '',
  searchErrorCode: '',
  searchIncident: '',
  previewRetried: false,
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
  librarySort: (() => { try { const v = localStorage.getItem('librarySort'); return v === 'newest' || v === 'largest' ? v : 'name'; } catch { return 'name'; } })() as 'name' | 'newest' | 'largest',
  libraryOrder: [] as string[],
  selecting: false,
  selected: new Set<string>(),
  searchCount: 12,
  detailCache: new Map<string, string>(),
  healthExpanded: false,
  /** Drive id for which Repair concluded formatting is the only option. */
  needsFormatFor: '',
  repairResult: null as null | { text: string; ok: boolean; at: number; incident?: string },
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
      queueProgress({ id, progress, status, note }) {
        const item = state.queue.find(i => i.id === id);
        if (!item) return;
        item.progress = progress;
        item.status = status;
        item.progressNote = note;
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
        } else if (state.pendingQuery && state.view === 'search') {
          renderSearch(); // e.g. setup failed → show why, with "Try again"
        }
        if (state.view === 'queue') renderQueue();
      },
      backupChanged() {
        if (state.backupLoaded) loadBackup();
      },
      updateAvailable({ version }) {
        setText(el('update-banner-text'), `Version ${version} is available.`);
        setHidden(el('update-banner'), false);
      },
      notify({ msg, level }) { toast(msg, level); },
      usbOperationResult({ op, result }) { onUsbOperationResult(op, result); },
      closePending({ reason }) {
        setText(el('close-text'), reason === 'copy'
          ? 'Finishing the song being copied to your USB — the app will close by itself in a moment.'
          : `The USB ${reason === 'repair' ? 'repair' : 'format'} is still running — the app will close when it finishes.`);
        setHidden(el('close-banner'), false);
      },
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
  ejectUsb:          (driveId?: string) => req().ejectUsb({ driveId }),
  deleteSong:        (relPath: string, driveId?: string) => req().deleteSong({ relPath, driveId }),
  checkHealth:       () => req().checkUsbHealth({}),
  repair:            (driveId?: string) => req().repairUsb({ driveId }),
  format:            (driveId?: string) => req().formatUsb({ driveId }),
  resumeDownloads:   () => req().resumeDownloads({}),
  search:            (query: string, count?: number) => req().searchYoutube({ query, count }),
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
  closeNow:          () => req().closeNow({}),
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
  setClass(t, `toast ${type === 'error' ? 'error' : ''}`);
  setText(t, msg);
  el('toasts').appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, type === 'error' ? 6000 : 3000);
}

function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/**
 * Thumbnails are shown at 64×36: ask YouTube for its 120×90 image instead of
 * 320×180 (~¼ of the pixels to download and decode), with a fixed size so
 * nothing reflows when it arrives.
 */
function thumbImg(url: string | undefined): string {
  if (!url) return '<div class="row-thumb"></div>';
  const small = url.replace(/\/(mq|hq|sd|maxres)default\.jpg$/, '/default.jpg');
  return `<img class="row-thumb" src="${esc(small)}" width="64" height="36" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">`;
}

/**
 * A problem code someone can read out over the phone ("D22-7KQ4").
 * Clicking it copies the full problem report for that code.
 */
function codeChip(code?: string): string {
  return code ? `<button class="code-chip" data-report-code="${esc(code)}" title="Click to copy a problem report you can paste into a message">Code ${esc(code)}</button>` : '';
}
/** Error toast with its problem code (toasts can't be clicked, so the code is text). */
function toastProblem(msg: string, code?: string): void {
  toast(code ? `${msg} (code ${code})` : msg, 'error');
}
/**
 * One-click: post the report from this (browser) view to the developer's
 * Web3Forms address — their free plan only accepts browser-side sending.
 * Anything going wrong falls back to opening the user's email program.
 */
async function emailReport(code?: string): Promise<void> {
  const fallback = () => req().openReportEmail({ code })
    .then(r => toast(r.success ? 'Your email program opened — paste the report (Ctrl+V) and press Send.' : (r.error ?? 'Could not open email'), r.success ? 'info' : 'error'));
  try {
    const p = await req().getEmailReport({ code });
    if (!p.formKey) { await fallback(); return; }
    const res = await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ access_key: p.formKey, subject: p.subject, from_name: 'USB Music Manager', message: p.report }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = await res.json().catch(() => ({})) as { success?: boolean };
    if (res.ok && j.success) toast('Report sent — thank you!');
    else await fallback();
  } catch {
    await fallback();
  }
}

function copyReport(code?: string): void {
  void req().copyProblemReport({ code })
    .then(r => toast(r.success ? 'Problem report copied — paste it into an email or message to whoever helps you with this app.' : (r.error ?? 'Could not copy the report'), r.success ? 'info' : 'error'))
    .catch(e => toast(errMsg(e), 'error'));
}

/** Non-blocking confirm. window.confirm() freezes the whole UI thread. */
function confirmDialog(title: string, body: string, okLabel = 'Delete', tone: 'danger' | 'primary' = 'danger'): Promise<boolean> {
  const dlg = el<HTMLDialogElement>('confirm-dialog');
  setText(el('confirm-title'), title);
  setText(el('confirm-body'), body);
  setText(el('confirm-ok'), okLabel);
  // Red only for actions that remove something; blue for safe ones.
  setClass(el('confirm-ok'), `btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`);
  return new Promise(resolve => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
  });
}

// ============================================================
// Minimal redraws
//
// Every state change ends in a render function, batched to one per animation
// frame. Those functions never touch the DOM unless the result differs from
// what is already there:
//  - setText / setHidden / setClass / setHtml skip writes of the same value
//    (a same-value write still invalidates style/layout in the browser);
//  - lists are keyed: only rows whose HTML changed are replaced, new rows are
//    inserted, gone rows removed — the rest are not touched (and a replaced
//    row keeps its already-decoded thumbnail).
// The result is the same set of DOM writes a signals/fine-grained framework
// would make, without a framework: the only extra cost is building a few
// small strings for the parts that may have changed.
// ============================================================

const htmlCache = new WeakMap<Element, string>();
function setHtml(node: Element, html: string): void {
  if (htmlCache.get(node) === html) return;
  node.innerHTML = html;
  htmlCache.set(node, html);
}
function setText(node: Element, text: string): void { if (node.textContent !== text) node.textContent = text; }
function setHidden(node: HTMLElement, hidden: boolean): void { if (node.hidden !== hidden) node.hidden = hidden; }
function setClass(node: Element, cls: string): void { if (node.className !== cls) node.className = cls; }
function setDisabled(node: Element, disabled: boolean): void { const b = node as HTMLButtonElement; if (b.disabled !== disabled) b.disabled = disabled; }
function setAttr(node: Element, name: string, value: string): void { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }

const rowHtml = new WeakMap<Element, string>();
const parser = document.createElement('template');
function fromHtml(html: string): HTMLElement {
  parser.innerHTML = html;
  const node = parser.content.firstElementChild as HTMLElement;
  parser.content.replaceChildren();
  return node;
}

/** Replace a row with fresh HTML, keeping focus and the decoded thumbnail. */
function replaceRow(old: HTMLElement, html: string, key: string): HTMLElement {
  const fresh = fromHtml(html);
  fresh.dataset['k'] = key;
  rowHtml.set(fresh, html);
  const oldImg = old.querySelector<HTMLImageElement>('img.row-thumb');
  const newImg = fresh.querySelector<HTMLImageElement>('img.row-thumb');
  if (oldImg && newImg && oldImg.getAttribute('src') === newImg.getAttribute('src')) newImg.replaceWith(oldImg);
  const focused = old.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset['action'] : undefined;
  old.replaceWith(fresh);
  if (focused) fresh.querySelector<HTMLElement>(`[data-action="${focused}"]`)?.focus();
  return fresh;
}

/** Make `host`'s children match `rows` (by key), touching only what changed. */
function reconcile(host: HTMLElement, rows: { key: string; html: string }[]): void {
  htmlCache.delete(host); // its content is now managed row by row
  const wanted = new Set<string>();
  for (const r of rows) wanted.add(r.key);
  // Drop rows that are gone *first*, so rows that stay are already in place
  // (scrolling by one row must not move the other 30).
  const existing = new Map<string, HTMLElement>();
  for (const c of Array.from(host.children) as HTMLElement[]) {
    const k = c.dataset['k'];
    if (k !== undefined && wanted.has(k) && !existing.has(k)) existing.set(k, c); else c.remove();
  }
  let i = 0;
  for (const { key, html } of rows) {
    let node = existing.get(key);
    if (node) existing.delete(key);
    if (!node) { node = fromHtml(html); node.dataset['k'] = key; rowHtml.set(node, html); }
    else if (rowHtml.get(node) !== html) node = replaceRow(node, html, key);
    const at = host.children[i];
    if (at !== node) host.insertBefore(node, at ?? null);
    i++;
  }
  for (const n of existing.values()) n.remove();
}

/** After patching a row in place, record what it now matches. */
function rowPatched(row: Element, html: string): void { rowHtml.set(row, html); }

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

// ============================================================
// Virtualised list: only the rows in view (plus a margin) exist in the DOM.
// A stick with 2,000 songs would otherwise be ~20,000 nodes to lay out,
// restyle and keep in memory — noticeable on a slow PC. Rows have a fixed
// height (--row-h), so positions are simple arithmetic.
// ============================================================

class VirtualList<T> {
  private items: T[] = [];
  private spacer: HTMLElement | null = null;
  private win: HTMLElement | null = null;
  private first = -1;
  private last = -1;
  private readonly rowH: number;

  constructor(private readonly host: HTMLElement, private readonly renderRow: (item: T, index: number) => string,
    private readonly keyOf: (item: T) => string) {
    this.rowH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row-h')) || 53;
    let pending = false;
    host.addEventListener('scroll', () => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => { pending = false; this.paint(false); });
    }, { passive: true });
    window.addEventListener('resize', () => this.paint(true));
  }

  setItems(items: T[], keepScroll = true): void {
    this.items = items;
    if (!this.spacer || !this.host.contains(this.spacer)) {
      this.host.innerHTML = '<div class="vlist-spacer"><div class="vlist-window"></div></div>';
      htmlCache.delete(this.host);
      this.spacer = this.host.firstElementChild as HTMLElement;
      this.win = this.spacer.firstElementChild as HTMLElement;
    }
    if (!keepScroll) this.host.scrollTop = 0;
    const h = `${items.length * this.rowH}px`;
    if (this.spacer.style.height !== h) this.spacer.style.height = h;
    this.paint(true);
  }

  /** Re-render the visible rows (e.g. selection or "playing" changed). */
  refresh(): void { this.paint(true); }

  /** Forget the DOM (the host is about to show something else, e.g. an empty state). */
  detach(): void { this.spacer = null; this.win = null; this.first = this.last = -1; }

  private paint(force: boolean): void {
    if (!this.win || !this.spacer) return;
    const top = this.host.scrollTop;
    const height = this.host.clientHeight || 600;
    const first = Math.max(0, Math.floor(top / this.rowH) - 10);
    const last = Math.min(this.items.length, Math.ceil((top + height) / this.rowH) + 10);
    if (!force && first === this.first && last === this.last) return;
    this.first = first; this.last = last;
    const t = `translateY(${first * this.rowH}px)`;
    if (this.win.style.transform !== t) this.win.style.transform = t;
    // Scrolling by a row adds one row and drops one; a refresh (selection,
    // "playing") replaces only the rows that changed.
    const rows: { key: string; html: string }[] = [];
    for (let i = first; i < last; i++) rows.push({ key: this.keyOf(this.items[i]!), html: this.renderRow(this.items[i]!, i) });
    reconcile(this.win, rows);
  }
}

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
  const prev = state.usb;
  // The stick playing from went away or changed: stop (the path would now
  // point at a different stick).
  if (state.player.kind === 'usb' && (status.phase !== 'ready' || status.drive?.id !== prev.drive?.id)) stopPlayer();
  if (status.songs) state.songs = status.songs;
  else if (!isAttached(status)) state.songs = [];
  state.usb = status;
  schedule(renderUsbPanel);
  if (state.view === 'library') schedule(renderLibrary);
  if (state.view === 'backup') schedule(renderBackup);
  // The Downloads list only depends on the stick's phase/write-ability — don't
  // rebuild hundreds of rows on every 2-second poll.
  const queueKey = (u: UsbStatus) => `${u.phase}|${u.drive?.id}|${u.drive?.readOnly}|${u.activity === 'copy'}`;
  if (state.view === 'queue' && queueKey(prev) !== queueKey(status)) schedule(renderQueue);
  if (state.view === 'search') schedule(updateResultButtons);
}

function renderUsbPanel(): void {
  const u = state.usb;
  const ind = el('usb-indicator');
  const unhealthy = u.phase === 'unreadable' || (isReady(u) && (u.health?.state === 'damaged' || !!u.drive?.readOnly));
  const writing = u.activity === 'copy' || u.activity === 'delete' || u.phase === 'repairing' || u.phase === 'formatting';
  setClass(ind, `usb-indicator ${unhealthy ? 'warn' : writing ? 'busy' : isAttached(u) ? 'connected' : 'disconnected'}`);

  if (u.phase === 'ejecting') {
    setText(el('usb-name'), 'Ejecting…');
    setText(el('usb-sub'), u.maintenanceStep ?? 'Please wait');
  } else if (u.phase === 'repairing' || u.phase === 'formatting') {
    setText(el('usb-name'), u.phase === 'repairing' ? 'Repairing USB…' : 'Formatting USB…');
    setText(el('usb-sub'), 'Don’t unplug it');
  } else if (u.phase === 'unreadable' && u.drive) {
    setText(el('usb-name'), u.drive.label || 'USB drive');
    setText(el('usb-sub'), '⚠ Needs repair');
  } else if (isReady(u) && u.drive) {
    setText(el('usb-name'), u.drive.label || `USB (${u.drive.path.replace(/\\$/, '')})`);
    setText(el('usb-sub'), u.drive.readOnly ? '🔒 Write-protected — check the lock switch' : `${formatBytes(u.drive.freeBytes)} free`);
  } else if (u.ejectedLabel) {
    setText(el('usb-name'), '✓ Safe to remove');
    setText(el('usb-sub'), `You can unplug ${u.ejectedLabel} now.`);
  } else {
    setText(el('usb-name'), 'No USB plugged in');
    setText(el('usb-sub'), 'Plug in a USB stick');
  }

  setHidden(el('usb-busy'), !writing);
  setText(el('usb-busy'), u.phase === 'repairing' ? '⚠ Repairing — don’t unplug'
    : u.phase === 'formatting' ? '⚠ Formatting — don’t unplug' : '⚠ Copying — don’t unplug');
  setHidden(el('eject-btn'), !(u.phase === 'ready' || u.phase === 'unreadable'));

  const sel = el<HTMLSelectElement>('drive-select');
  setHidden(sel, u.drives.length < 2);
  // With several sticks the picker shows the name — don't repeat it above.
  const pickerShowsIt = u.drives.length >= 2 && isReady(u) && !u.drive?.readOnly;
  setHidden(document.querySelector<HTMLElement>('.usb-row')!, pickerShowsIt);
  setDisabled(sel, inMaintenance(u));
  if (u.drives.length >= 2) {
    // Rewritten only when a drive or its free space changes (rewriting it
    // every poll would also close the list while the user has it open).
    setHtml(sel, u.drives.map(d =>
      `<option value="${esc(d.id)}">${esc(d.label || d.path)} — ${formatBytes(d.freeBytes)} free</option>`).join(''));
    const want = u.drive?.id ?? '';
    if (want && sel.value !== want) sel.value = want;
  }
}

function renderLibrary(): void {
  const u = state.usb;
  const list = el('song-list');

  // Space card
  const card = el('space-card');
  if (isReady(u) && u.drive && u.drive.totalBytes) {
    setHidden(card, false);
    const used = ((u.drive.totalBytes - u.drive.freeBytes) / u.drive.totalBytes) * 100;
    const w = `${used.toFixed(1)}%`;
    if (el('space-bar').style.width !== w) el('space-bar').style.width = w;
    el('space-bar').classList.toggle('full', !!u.isFull);
    setText(el('space-free'), `${formatBytes(u.drive.freeBytes)} free of ${formatBytes(u.drive.totalBytes)}`);
    setText(el('space-fits'), u.isFull ? 'Full' : `room for ~${u.estimatedSongsFit ?? 0} more`);
  } else {
    setHidden(card, true);
  }

  setHidden(el('library-filter'), !(isReady(u) && state.songs.length > 8));
  setHidden(el('library-menu'), !isReady(u) || state.selecting);
  document.querySelectorAll<HTMLElement>('#library-menu [data-sort]').forEach(b => setAttr(b, 'aria-checked', String(b.dataset['sort'] === state.librarySort)));
  if (state.selecting && !isReady(u)) { state.selecting = false; state.selected.clear(); }
  const summary = el('library-summary');
  renderHealth();

  if (!isAttached(u)) {
    setHidden(summary, true);
    state.renderedSongsKey = '';
    libraryList.detach();
    setHtml(list, emptyState('🔌', u.ejectedLabel ? 'USB safely removed' : 'Plug in your USB stick',
      'Songs you add are downloaded right away and copied to the USB automatically when it’s plugged in.', findMusicBtn));
    return;
  }
  if (!isReady(u)) { // unreadable or under maintenance: the health notice explains
    setHidden(summary, true);
    state.renderedSongsKey = '';
    libraryList.detach();
    setHtml(list, '');
    return;
  }
  if (u.activity === 'scan' && !state.songs.length) {
    setHidden(summary, true);
    state.renderedSongsKey = '';
    libraryList.detach();
    setHtml(list, `<div class="loading-state"><div class="spinner"></div>Reading your USB…</div>`);
    return;
  }
  if (!state.songs.length) {
    setHidden(summary, true);
    state.renderedSongsKey = '';
    libraryList.detach();
    setHtml(list, emptyState('🎵', 'No music on this USB yet', 'Find songs and they’ll be put on it automatically.', findMusicBtn));
    return;
  }

  const filter = state.libraryFilter.trim().toLowerCase();
  const key = `${u.songsVersion}|${filter}|${state.librarySort}|${state.selecting}`;
  const songs = filter ? state.songs.filter(s => s.relPath.toLowerCase().includes(filter)) : state.songs;
  const total = state.songs.reduce((n, s) => n + s.size, 0);
  setHidden(summary, state.selecting);
  setHtml(summary, `<span>${plural(state.songs.length, 'song')} · ${formatBytes(total)}${filter ? ` · showing ${songs.length}` : ''}</span>`);
  renderSelectBar();

  if (key === state.renderedSongsKey) { libraryList.refresh(); return; }
  state.renderedSongsKey = key;

  if (!songs.length) { libraryList.detach(); setHtml(list, emptyState('🔎', 'No songs match your filter')); state.libraryOrder = []; return; }
  const cmp: Record<typeof state.librarySort, (a: Song, b: Song) => number> = {
    name: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }),
    newest: (a, b) => b.mtimeMs - a.mtimeMs,
    largest: (a, b) => b.size - a.size,
  };
  const sorted = [...songs].sort(cmp[state.librarySort]);
  state.libraryOrder = sorted.map(s => s.relPath);
  libraryList.setItems(sorted);
}

function libraryRow(s: Song): string {
  const folder = s.relPath.includes('/') ? s.relPath.slice(0, s.relPath.lastIndexOf('/')) + ' · ' : '';
  const playing = state.player.kind === 'usb' && state.player.key === s.relPath;
  const sel = state.selected.has(s.relPath);
  const lead = state.selecting
    ? `<input type="checkbox" class="row-check" tabindex="-1" ${sel ? 'checked' : ''} aria-hidden="true">`
    : `<span class="row-icon">🎵</span>`;
  const actions = state.selecting ? '' : `
      <button class="btn-icon" data-action="play" title="${playing && !player().paused ? 'Pause' : 'Play'}" aria-label="${playing && !player().paused ? 'Pause' : 'Play'} ${esc(s.title)}">${playing && !player().paused ? '⏸' : '▶'}</button>
      <button class="btn-icon btn-danger" data-action="delete" title="Delete from USB" aria-label="Delete ${esc(s.title)}">🗑</button>`;
  return `<div class="row${playing ? ' playing' : ''}${sel ? ' selected' : ''}" data-rel="${esc(s.relPath)}"${state.selecting ? ' data-action="toggle-select" role="checkbox" tabindex="0" aria-checked="' + sel + '"' : ''}>
    ${lead}
    <div class="row-body"><div class="row-title">${esc(s.title)}</div><div class="row-meta">${esc(folder)}${formatBytes(s.size)}</div></div>
    <div class="row-actions">${actions}</div></div>`;
}

const libraryList = new VirtualList<Song>(el('song-list'), libraryRow, s => s.relPath);

function renderSelectBar(): void {
  const bar = el('select-bar');
  setHidden(bar, !state.selecting);
  if (!state.selecting) return;
  const n = state.selected.size;
  const bytes = state.songs.filter(s => state.selected.has(s.relPath)).reduce((t, s) => t + s.size, 0);
  setText(el('select-count'), n ? `${plural(n, 'song')} selected · frees ${formatBytes(bytes)}` : 'Tap songs to select them');
  setDisabled(el<HTMLButtonElement>('delete-selected-btn'), n === 0);
}

function markPlaying(): void {
  if (state.view === 'library') libraryList.refresh();
}

// ============================================================
// 5b. USB HEALTH + REPAIR
// ============================================================

function renderHealth(): void {
  const u = state.usb;
  const box = el('health-notice');
  const h = u.health;
  const r = state.repairResult && Date.now() - state.repairResult.at < 120_000 ? state.repairResult : null;

  if (!isAttached(u)) { setHidden(box, true); return; }

  if (u.phase === 'repairing' || u.phase === 'formatting' || u.phase === 'ejecting') {
    setHidden(box, false);
    setClass(box, 'notice health');
    const what = u.phase === 'repairing' ? 'Repairing your USB…' : u.phase === 'formatting' ? 'Formatting your USB…' : 'Ejecting…';
    setHtml(box, `<div class="health-row"><span class="spinner"></span><span class="health-text"><b>${what}</b> ${esc(u.maintenanceStep ?? '')}</span></div>
      <div class="hint">Keep the USB plugged in. This can take a few minutes on large sticks.</div>`);
    return;
  }

  const unreadable = h?.state === 'unreadable' || u.drive?.readable === false;
  const needs = unreadable || h?.state === 'damaged' || h?.state === 'warn' || state.needsFormatFor === u.drive?.id;

  if (!needs && isReady(u) && u.drive?.readOnly) {
    setHidden(box, false);
    setClass(box, 'notice health warn');
    setHtml(box, `<div class="health-row"><span class="health-text"><b>🔒 This USB is locked (write-protected)</b><br>
      Songs can’t be copied to it. Slide the small lock switch on the side of the stick, then unplug it and plug it back in.</span></div>`);
    return;
  }
  if (!needs && isReady(u) && u.isFull) {
    const waiting = state.queue.filter(i => i.status === 'waiting-usb').length;
    setHidden(box, false);
    setClass(box, 'notice health warn');
    setHtml(box, `<div class="health-row"><span class="health-text"><b>Your USB is full</b><br>
      ${waiting ? `${plural(waiting, 'song')} ${waiting === 1 ? 'is' : 'are'} waiting to be copied. ` : ''}Delete songs you don’t need to make room.</span>
      <button class="btn btn-primary btn-sm" data-action="free-space">Free up space…</button></div>`);
    return;
  }
  if (!needs) {
    if (r) {
      setHidden(box, false);
      setClass(box, `notice health ${r.ok ? 'ok' : 'bad'}`);
      setHtml(box, `<div class="health-row"><span class="health-text">${esc(r.text)} ${r.ok ? '' : codeChip(r.incident)}</span><button class="link-btn" data-action="dismiss-repair">dismiss</button></div>`);
    } else if (u.healthRunning) {
      setHidden(box, false);
      setClass(box, 'notice health');
      setHtml(box, `<div class="health-row"><span class="spinner"></span><span class="health-text">Checking this USB for problems…</span></div>`);
    } else {
      setHidden(box, true);
    }
    return;
  }

  setHidden(box, false);
  setClass(box, `notice health ${unreadable || h?.state === 'damaged' ? 'bad' : ''}`);
  const title = unreadable ? '⚠ Windows can’t read this USB'
    : h?.state === 'damaged' ? '⚠ This USB has problems' : 'This USB needs a tidy-up';
  const text = unreadable
    ? `${esc(u.drive?.problem ?? h?.summary ?? '')} If it is a damaged music stick, Repair will try to fix it and keep your songs.`
    : `${esc(h?.summary ?? '')} Repair fixes this and keeps your good songs${h?.damaged.some(d => d.historyId) ? '; damaged ones are downloaded again automatically' : ''}.`;

  const details: string[] = [];
  if (h && state.healthExpanded) {
    for (const d of h.damaged.slice(0, 50)) details.push(`<li><b>${esc(d.title)}</b> — ${esc(d.reason)}${d.historyId ? ' <i>(will be re-downloaded)</i>' : ''}</li>`);
    if (h.junk.length) details.push(`<li>${h.junk.length} leftover temporary file(s), e.g. ${esc(h.junk.slice(0, 3).join(', '))}</li>`);
    if (h.recoverable.length) details.push(`<li>${h.recoverable.length} song fragment(s) saved by an earlier Windows disk check can be recovered</li>`);
    if (h.fsErrors) details.push('<li>The USB’s file system has errors (usually from unplugging it while it was being written)</li>');
  }
  // Only after Repair concluded that formatting is the only option left.
  const formatBtn = state.needsFormatFor && state.needsFormatFor === u.drive?.id
    ? `<button class="btn btn-ghost btn-sm" data-action="format">Format &amp; restore songs…</button>` : '';

  setHtml(box, `
    <div class="health-row">
      <span class="health-text"><b>${title}</b><br>${text}</span>
      <button class="btn btn-primary btn-sm" data-action="repair">🛠 Repair USB</button>
      ${formatBtn}
      ${h && !unreadable ? `<button class="link-btn" data-action="health-details">${state.healthExpanded ? 'hide details' : 'details'}</button>` : ''}
    </div>
    ${u.healthRunning ? '<div class="hint"><span class="spinner"></span>Checking again…</div>' : ''}
    ${r ? `<div class="hint">${esc(r.text)} ${r.ok ? '' : codeChip(r.incident)}</div>` : ''}
    ${details.length ? `<ul class="health-list">${details.join('')}</ul>` : ''}`);
}

function startRepair(): void {
  const u = state.usb;
  const needsAdmin = u.drive?.readable === false || u.health?.fsErrors || u.health?.state === 'unreadable';
  const body = needsAdmin
    ? 'The app will run Windows’ own disk repair (chkdsk) on this USB, then clean up leftovers and replace damaged songs. Windows will ask for permission — choose “Yes”. Keep the USB plugged in. Note: fixing the file system can lose parts of files that are already damaged; anything Windows saves is recovered as “Recovered song …”, and damaged songs from your History are downloaded again.'
    : 'The app will remove leftover temporary files, recover song fragments and re-download damaged songs. Your good songs are not touched.';
  void confirmDialog('Repair this USB?', body, 'Repair', 'primary').then(okd => {
    if (!okd) return;
    if (state.player.kind === 'usb') stopPlayer();
    state.repairResult = null;
    return api.repair(u.drive?.id).then(r => { if (!r.started) toast(r.error ?? 'Could not start the repair.', 'error'); });
  }).catch(e => toast(errMsg(e), 'error'));
}

function onUsbOperationResult(op: UsbOperation, res: RepairResult): void {
  if (op === 'eject') {
    if (res.success) toast(res.summary); else toastProblem(res.summary, res.incident);
    return;
  }
  state.repairResult = { text: res.summary, ok: res.success, at: Date.now(), incident: res.incident };
  // Formatting is offered (never started by itself) only when Repair said it's the last option.
  state.needsFormatFor = op === 'repair' && res.needsFormat ? (state.usb.drive?.id ?? '') : '';
  renderHealth();
  if (res.cancelled) { toast(res.summary, 'info'); return; }
  if (res.success) toast(op === 'repair' ? 'USB repaired' : 'USB formatted');
  else toastProblem(res.summary, res.incident);
  if (op === 'format' && res.success && res.requeued) showView('queue');
}

function askFormat(): void {
  const n = state.backup.length;
  const d = state.usb.drive;
  if (!d) return;
  const name = `${d.label || 'USB drive'} (${d.path.replace(/\\$/, '')}${d.totalBytes ? `, ${formatBytes(d.totalBytes)}` : ''})`;
  void confirmDialog(
    `Erase ${name}?`,
    `Formatting ERASES EVERYTHING on ${name} — including any files that are not in your History. ` +
    `Only do this if it is your music stick and Windows can’t repair it. ` +
    `Afterwards the app puts ${n ? `all ${plural(n, 'song')}` : 'the songs'} from your History back on it automatically. ` +
    `If this drive came from a Mac or Linux computer or is encrypted, cancel — it isn’t broken.`,
    'Erase & restore',
  ).then(okd => {
    if (!okd) return;
    return api.format(d.id).then(r => { if (!r.started) toast(r.error ?? 'Could not start formatting.', 'error'); });
  }).catch(e => toast(errMsg(e), 'error'));
}

// ============================================================
// 6. PLAYER (one for both USB songs and previews)
// ============================================================

const player = () => el<HTMLAudioElement>('player');

function serverUrl(path: string): string | null {
  const s = state.settings;
  return s ? `http://127.0.0.1:${s.fileServerPort}/${s.fileServerToken}/${path}` : null;
}

/** Stop whatever is playing and release its file/stream (an open USB file blocks "Safely remove"). */
function releasePlayer(): void {
  const p = player();
  p.pause();
  p.removeAttribute('src');
  p.load();
}

function playUsb(relPath: string, title: string): void {
  const url = serverUrl(encodeURIComponent(relPath));
  if (!url) { toast('The app is still starting — try again in a moment.', 'error'); return; }
  releasePlayer();
  previewSeq++; // any preview still loading is now stale
  state.player = { kind: 'usb', key: relPath, title, thumb: '' };
  showPlayer('Playing from USB', title);
  player().src = url;
  player().play().catch(() => toast('Press play on the bar below to start.', 'info'));
  markPlaying();
}

let previewSeq = 0;
function playPreview(url: string, title: string, thumb: string, resumeAt = 0): void {
  releasePlayer();
  const seq = ++previewSeq;
  state.player = { kind: 'preview', key: url, title, thumb };
  state.previewRetried = resumeAt > 0;
  showPlayer('Preview — loading…', title);
  updatePreviewButtons();
  api.previewUrl(url)
    .then(res => {
      if (seq !== previewSeq) return; // the user moved on
      const src = res.path ? serverUrl(res.path) : null;
      if (!src) {
        if (res.errorCode === 'cancelled') return;
        setText(el('player-label'), 'Preview unavailable');
        setHidden(el('player-add-btn'), res.errorCode !== 'tools-not-ready'); // don't offer to add a broken video
        toastProblem(res.error ?? 'Preview unavailable', res.incident);
        return;
      }
      setText(el('player-label'), 'Preview');
      player().src = src;
      if (resumeAt) player().currentTime = resumeAt;
      player().play().catch(() => { /* user can press play */ });
    })
    .catch(e => { if (seq === previewSeq) { setText(el('player-label'), 'Preview failed'); toast(errMsg(e), 'error'); } });
}

function showPlayer(label: string, title: string): void {
  setHidden(el('player-bar'), false);
  setText(el('player-label'), label);
  setText(el('player-title'), title);
  updatePlayerAddButton();
}

/** The player bar's "Add to USB" mirrors the previewed song's state. */
function updatePlayerAddButton(): void {
  const btn = el<HTMLButtonElement>('player-add-btn');
  const p = state.player;
  if (p.kind !== 'preview') { setHidden(btn, true); return; }
  setHidden(btn, false);
  const st = resultState({ id: '', url: p.key, title: p.title, thumbnail: p.thumb, duration: '', channelName: '' });
  setDisabled(btn, st !== 'none');
  setText(btn, st === 'queued' ? '✓ Added' : st === 'on-usb' ? '✓ On your USB' : '⬇ Add to USB');
}

function stopPlayer(): void {
  releasePlayer();
  previewSeq++;
  state.player = { kind: null, key: '', title: '', thumb: '' };
  setHidden(el('player-bar'), true);
  markPlaying();
  updatePreviewButtons();
}

// ============================================================
// 7. SEARCH
// ============================================================

const MAX_QUERY = 300;

function loadHistory(): string[] {
  try { const v = JSON.parse(localStorage.getItem('searchHistory') ?? '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string').map(x => x.slice(0, MAX_QUERY)).slice(0, 8) : []; }
  catch { return []; }
}
function saveHistory(): void {
  try { localStorage.setItem('searchHistory', JSON.stringify(state.history)); } catch { /* ignore */ }
}

let searchSeq = 0;
function runSearch(query: string, count = 12): void {
  const q = query.trim().slice(0, MAX_QUERY);
  if (!q) return;
  state.searchCount = count;
  el<HTMLInputElement>('search-input').value = q;
  state.lastQuery = q;
  state.searchError = '';
  state.searchErrorCode = '';
  state.searchIncident = '';
  state.playlistUrl = '';
  if (state.tools && !state.tools.canSearch) {
    // yt-dlp is still being installed: remember the query, run it when ready.
    state.pendingQuery = q;
    state.results = [];
    state.searching = true;
    renderSearch();
    return;
  }
  const seq = ++searchSeq;
  state.searching = true;
  renderSearch();
  api.search(q, count)
    .then(res => {
      if (seq !== searchSeq || res.errorCode === 'cancelled') return;
      if (res.errorCode === 'tools-not-ready') { state.pendingQuery = q; return; } // retried when tools are ready
      state.results = res.results;
      state.resultsFromLink = res.isLink;
      state.resultsArePlaylist = res.isPlaylist;
      state.playlistUrl = res.playlistUrl ?? '';
      state.searchError = res.error ?? '';
      state.searchErrorCode = res.errorCode ?? '';
      state.searchIncident = res.incident ?? '';
      if (res.results.length && !res.isLink) {
        state.history = [q, ...state.history.filter(h => h !== q)].slice(0, 8);
        saveHistory();
      }
    })
    .catch(e => { if (seq === searchSeq) { state.results = []; state.searchError = errMsg(e); state.searchErrorCode = 'internal'; } })
    .finally(() => {
      if (seq !== searchSeq) return;
      state.searching = !!state.pendingQuery && state.pendingQuery === q;
      renderSearch();
    });
}

function renderSearchHistory(): void {
  const wrap = el('search-history');
  setHidden(wrap, !state.history.length);
  setHtml(el('search-history-chips'), state.history
    .map(q => `<button class="history-chip" data-action="history" data-q="${esc(q)}" title="${esc(q)}">${esc(q)}</button>`).join(''));
}

/**
 * Lookups used for every result row on every queue/USB update. Rebuilt only
 * when the underlying list is replaced, so a refresh costs O(rows), not
 * O(rows × queue × songs).
 */
let queuedKeys: { from: QueueItem[]; keys: Set<string> } | null = null;
let historyByKey: { from: BackupSong[]; map: Map<string, BackupSong> } | null = null;
function activeQueueKeys(): Set<string> {
  // Progress ticks mutate items in place but only between active stages,
  // so the set stays valid until the queue array itself is replaced.
  if (queuedKeys?.from !== state.queue) {
    queuedKeys = { from: state.queue, keys: new Set(state.queue.filter(i => !['error', 'cancelled', 'complete'].includes(i.status)).map(i => videoKey(i.youtubeUrl))) };
  }
  return queuedKeys.keys;
}
function historyFor(key: string): BackupSong | undefined {
  if (historyByKey?.from !== state.backup) {
    const map = new Map<string, BackupSong>();
    for (const b of state.backup) { const k = videoKey(b.youtubeUrl); if (!map.has(k)) map.set(k, b); }
    historyByKey = { from: state.backup, map };
  }
  return historyByKey.map.get(key);
}

function resultState(r: YoutubeSearchResult): 'queued' | 'on-usb' | 'none' {
  const key = videoKey(r.url);
  if (activeQueueKeys().has(key)) return 'queued';
  const b = historyFor(key);
  if (b && isOnUsb(b)) return 'on-usb';
  return 'none';
}

function addButton(r: YoutubeSearchResult): string {
  const st = resultState(r);
  const label = esc(r.title);
  if (st === 'queued') return `<button class="btn btn-ghost btn-sm" disabled aria-label="${label} — added">✓ Added</button>`;
  if (st === 'on-usb') return `<button class="btn btn-ghost btn-sm" disabled aria-label="${label} — already on your USB">✓ On your USB</button>`;
  return `<button class="btn btn-primary btn-sm" data-action="add" aria-label="Add ${label} to USB">⬇ Add to USB</button>`;
}

function previewButton(r: YoutubeSearchResult): string {
  const on = state.player.kind === 'preview' && state.player.key === r.url;
  return `<button class="btn btn-ghost btn-sm preview-slot" data-action="preview" aria-label="${on ? 'Stop preview of' : 'Preview'} ${esc(r.title)}">${on ? '■ Stop' : '▶ Preview'}</button>`;
}

/** Keep each row's Preview/Stop label in sync with the player. */
function updatePreviewButtons(): void { refreshSearchRows(); }

/** Re-render only the result rows whose Preview/Add state actually changed. */
function refreshSearchRows(): void {
  if (!state.results.length) return;
  document.querySelectorAll<HTMLElement>('#search-results .row[data-idx]').forEach(row => {
    const idx = Number(row.dataset['idx']);
    const r = state.results[idx];
    if (!r) return;
    const html = searchRow(r, idx);
    if (rowHtml.get(row) !== html) replaceRow(row, html, row.dataset['k'] ?? '');
  });
}

/** Hint under a search error, chosen by the error's kind. */
function searchHint(code: string): string {
  switch (code) {
    case 'network': return 'Once you’re back online, click Try again.';
    case 'video': return 'Check the link, or try searching by song name instead.';
    default: return 'Please try again.';
  }
}

function renderSearch(): void {
  renderSearchHistory();
  const list = el('search-results');
  const summary = el('search-summary');
  setDisabled(el<HTMLButtonElement>('search-btn'), false);

  if (state.searching) {
    setHidden(summary, true);
    const ytdlp = state.tools?.tools.find(t => t.name === 'ytdlp');
    if (state.pendingQuery && ytdlp?.status === 'error') {
      setHtml(list, emptyState('⚠', 'The downloader couldn’t be set up yet', `${ytdlp.error ?? ''} Your search will run as soon as it’s ready.`,
        `<button class="btn btn-ghost" data-action="retry-setup">Try again now</button>`));
      return;
    }
    const msg = state.pendingQuery
      ? 'Setting up the downloader (first run only) — your search will run automatically…'
      : `Searching for “${esc(state.lastQuery)}”…`;
    setHtml(list, `<div class="loading-state" role="status"><div class="spinner"></div>${msg}</div>`);
    return;
  }
  if (state.searchError && !state.results.length) {
    setHidden(summary, true);
    setHtml(list, emptyState('⚠', state.searchError, searchHint(state.searchErrorCode),
      `<button class="btn btn-ghost" data-action="retry-search">Try again</button>${state.searchIncident ? `<div>${codeChip(state.searchIncident)}</div>` : ''}`));
    return;
  }
  if (!state.results.length) {
    setHidden(summary, true);
    setHtml(list, state.lastQuery
      ? emptyState('🤷', `Nothing found for “${state.lastQuery}”`, 'Try different words.')
      : emptyState('🎧', 'Find a song to put on your USB', 'Type a song or artist above — or paste a YouTube link or playlist.'));
    return;
  }

  renderSearchSummary();
  const rows = state.results.map((r, i) => ({ key: `${i}|${r.url}`, html: searchRow(r, i) }));
  if (!state.resultsFromLink && state.results.length >= state.searchCount && state.searchCount < 48) {
    rows.push({ key: 'more', html: `<div class="more-results"><button class="btn btn-ghost" data-action="more-results">More results</button></div>` });
  }
  reconcile(list, rows);
}

function searchRow(r: YoutubeSearchResult, i: number): string {
  return `<div class="row" data-idx="${i}">
      ${thumbImg(r.thumbnail)}
      <div class="row-body">
        <div class="row-title" title="${esc(r.title)}">${esc(r.title)}</div>
        <div class="row-meta">${esc([r.channelName, r.duration].filter(Boolean).join(' · '))}</div>
      </div>
      <div class="row-actions">
        ${previewButton(r)}
        <span class="add-slot">${addButton(r)}</span>
      </div>
    </div>`;
}

/** Playlist bar: "Add N to USB" (only songs not already added) or "Show whole playlist". */
function renderSearchSummary(): void {
  const summary = el('search-summary');
  const btn = el<HTMLButtonElement>('add-all-btn');
  const showPl = el('show-playlist-btn');
  const fresh = state.results.filter(r => resultState(r) === 'none').length;
  if (state.resultsArePlaylist && state.results.length > 1) {
    setHidden(summary, false);
    setHidden(showPl, true);
    setText(el('search-summary-text'), `${plural(state.results.length, 'video')} in this playlist`);
    setHidden(btn, false);
    setDisabled(btn, fresh === 0);
    setText(btn, fresh === 0 ? '✓ All added' : `⬇ Add ${fresh === state.results.length ? 'all' : fresh} to USB`);
  } else if (state.playlistUrl) {
    setHidden(summary, false);
    setText(el('search-summary-text'), 'This video is part of a playlist.');
    setHidden(btn, true);
    setHidden(showPl, false);
  } else {
    setHidden(summary, true);
  }
}

function updateResultButtons(): void {
  refreshSearchRows();
  if (state.results.length) renderSearchSummary();
  updatePlayerAddButton();
}

function addResults(rs: YoutubeSearchResult[]): void {
  if (!rs.length) { toast('Everything here is already added.'); return; }
  api.add(rs.map(r => ({ url: r.url, title: r.title, thumbnail: r.thumbnail })))
    .then(({ added, skipped }) => {
      const extra = skipped ? ` (${skipped} already added)` : '';
      if (added === 1 && rs.length === 1) toast(`Added “${rs[0]!.title}”`);
      else if (added) toast(`Added ${plural(added, 'song')}${extra}`);
      else toast('Already in your downloads');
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
  setText(b, String(active));
  setHidden(b, active === 0);
  const errs = state.queue.filter(i => i.status === 'error').length;
  b.classList.toggle('badge-warn', errs > 0 && active === 0);
  if (errs > 0 && active === 0) { setText(b, '!'); setHidden(b, false); }
}

/** Why a downloaded song isn't being copied right now (null = it will be shortly). */
function usbWaitReason(): string | null {
  const u = state.usb;
  switch (u.phase) {
    case 'absent': return 'Downloaded · plug in your USB to copy it';
    case 'unreadable': return 'Downloaded · waiting — your USB needs repair (see “On my USB”)';
    case 'repairing': case 'formatting': return 'Downloaded · waiting for the USB repair to finish';
    case 'ejecting': return 'Downloaded · USB is being ejected';
    case 'ready': return u.drive?.readOnly ? 'Downloaded · the USB is write-protected (check its lock switch)' : null;
  }
}

function statusText(i: QueueItem): string {
  const toolsReady = state.tools?.ready ?? true;
  switch (i.status) {
    case 'pending':     return i.error ? 'Waiting for internet…' : toolsReady ? 'Waiting…' : 'Waiting for first-time setup…';
    case 'downloading': return `Downloading… ${i.progress}%${i.progressNote ? ` · ${i.progressNote}` : ''}`;
    case 'converting':  return 'Converting to MP3…';
    case 'waiting-usb': return usbWaitReason() ?? i.error ?? 'Ready — copying shortly';
    case 'copying':     return `Copying to USB… ${i.progress}%`;
    case 'complete':    return `✓ On your USB${i.usbFilename ? ` as ${i.usbFilename}` : ''}`;
    case 'error':       return i.error ?? 'Failed';
    case 'cancelled':   return 'Cancelled';
  }
}

function showsBar(s: QueueStatus): boolean { return s === 'downloading' || s === 'copying' || s === 'converting'; }

function queueRow(i: QueueItem): string {
  const bar = showsBar(i.status)
    ? `<div class="progress-bar-wrap"><div class="progress-bar${i.status === 'converting' ? ' indeterminate' : ''}" style="--p:${i.progress / 100}"></div></div>` : '';
  const actions: string[] = [];
  if (ACTIVE.includes(i.status)) actions.push(`<button class="btn-icon" data-action="cancel" title="Cancel" aria-label="Cancel">✕</button>`);
  if (i.status === 'error' || i.status === 'cancelled') {
    actions.push(`<button class="btn btn-ghost btn-sm" data-action="retry">↻ Retry</button>`);
    actions.push(`<button class="btn-icon" data-action="remove" title="Remove from list" aria-label="Remove">🗑</button>`);
  }
  if (i.status === 'error' && i.hasDetail) actions.unshift(`<button class="link-btn" data-action="details">${state.expanded.has(i.id) ? 'hide details' : 'details'}</button>`);
  const cls = i.status === 'waiting-usb' && i.error ? 'error' : i.status;
  return `<div class="row" data-qid="${esc(i.id)}" data-status="${i.status}">
    ${thumbImg(i.thumbnail)}
    <div class="row-body">
      <div class="row-title" title="${esc(i.title)}">${esc(i.title)}</div>
      <div class="q-status ${cls}">${i.status === 'downloading' || i.status === 'copying' || i.status === 'converting' ? '<span class="spinner"></span>' : ''}<span class="q-text">${esc(statusText(i))}</span></div>
      ${bar}
      ${i.status === 'error' && i.incident ? `<div class="q-code">${codeChip(i.incident)}</div>` : ''}
      ${i.status === 'error' && state.expanded.has(i.id) ? `<pre class="q-detail">${esc(state.detailCache.get(i.id) ?? 'Loading…')}</pre>` : ''}
    </div>
    <div class="row-actions">${actions.join('')}</div>
  </div>`;
}

/** Cheap in-place update for progress ticks (no list re-render). */
function patchQueueRow(i: QueueItem): void {
  // Minimised / hidden: nobody sees it — the list is rendered once on return.
  if (state.view !== 'queue' || document.visibilityState === 'hidden') return;
  const row = document.querySelector<HTMLElement>(`#queue-list .row[data-qid="${CSS.escape(i.id)}"]`);
  if (!row) return;
  const html = queueRow(i);
  // A new stage (downloading → converting → copying) changes the row's
  // structure: replace just this row. Otherwise move the bar and the text.
  if (row.dataset['status'] !== i.status) { replaceRow(row, html, i.id); return; }
  const bar = row.querySelector<HTMLElement>('.progress-bar');
  if (bar) {
    const p = String(i.progress / 100);
    if (bar.style.getPropertyValue('--p') !== p) bar.style.setProperty('--p', p);
  }
  const txt = row.querySelector('.q-text');
  if (txt) setText(txt, statusText(i));
  rowPatched(row, html);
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
  const copying = q.filter(i => i.status === 'copying').length;
  if (copying) parts.push(`${copying} copying to USB`);
  if (dl) parts.push(`${dl} downloading`);
  if (pend) parts.push(`${pend} waiting`);
  if (waiting.length) parts.push(`${waiting.length} ready for USB`);
  setText(el('queue-summary'), parts.join(' · '));
  setHidden(el('clear-finished-btn'), finished.length === 0);
  setHidden(el('retry-all-btn'), q.filter(i => i.status === 'error').length < 2);
  // A rare action: only offer it when there's a long list to cancel.
  setHidden(el('cancel-all-btn'), q.filter(i => i.status === 'pending' || i.status === 'waiting-usb').length < 5);

  const notice = el('queue-notice');
  const waitReason = waiting.length ? usbWaitReason() : null;
  const usbFull = isReady(state.usb) && waiting.some(i => i.error && /full/i.test(i.error));
  const offline = q.some(i => i.status === 'pending' && i.error);
  const brokenTool = state.tools?.tools.find(t => t.status === 'error');
  const show = (cls: string, text: string) => { setHidden(notice, false); setClass(notice, cls); setText(notice, text); };
  if (waitReason && state.usb.phase === 'absent') {
    show('notice', `${plural(waiting.length, 'song')} downloaded and waiting. Plug in your USB and they’ll be copied automatically.`);
  } else if (waitReason) {
    show('notice warn', `${plural(waiting.length, 'song')} downloaded and waiting: ${waitReason.replace(/^Downloaded · /, '')}.`);
  } else if (usbFull) {
    show('notice warn', 'Your USB is full. Delete some songs from “On my USB” and the rest will be copied automatically.');
  } else if (state.tools && !state.tools.ready && active.length) {
    show(brokenTool ? 'notice warn' : 'notice', brokenTool
      ? `The downloader isn’t ready: ${brokenTool.error ?? 'setup failed'} (Settings → “Check for updates now”).`
      : 'Setting up the downloader (first run only). Downloads will start by themselves in a moment.');
  } else if (offline) {
    show('notice warn', 'No internet connection — downloads continue automatically when it’s back.');
  } else {
    setHidden(notice, true);
  }

  if (!q.length) {
    setHtml(list, emptyState('✅', 'Nothing downloading', 'Songs you add show up here while they download and copy to your USB.', findMusicBtn));
    return;
  }
  // Active first (in order), then finished newest-first.
  const ordered = [...active, ...finished.sort((a, b) => b.addedAt - a.addedAt)];
  reconcile(list, ordered.map(i => ({ key: i.id, html: queueRow(i) })));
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
let onUsbCache: { from: Song[]; set: Set<string> } | null = null;
function onUsbSet(): Set<string> {
  if (onUsbCache?.from !== state.songs) onUsbCache = { from: state.songs, set: new Set(state.songs.map(s => s.relPath.toLowerCase())) };
  return onUsbCache.set;
}

/** Same rules as the main process (usbWriter.sanitizeFilename / health.legacySanitize). */
function safeName(t: string): string {
  return t.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[. ]+$/g, '').replace(/^[. ]+/g, '') || 'Untitled';
}
function legacyName(t: string): string { return t.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200); }

/** Is this History song on the stick under any name it could have (incl. the old app's naming)? */
const onUsbMemo = new WeakMap<BackupSong, { set: Set<string>; v: boolean }>();
function isOnUsb(b: BackupSong, onUsb = onUsbSet()): boolean {
  const m = onUsbMemo.get(b);
  if (m && m.set === onUsb) return m.v;
  const v = [b.filename, `${legacyName(b.title)}.mp3`, `${safeName(b.title)}.mp3`, `Music/${safeName(b.title)}.mp3`]
    .some(n => onUsb.has(n.toLowerCase()));
  onUsbMemo.set(b, { set: onUsb, v });
  return v;
}

function renderBackup(): void {
  const list = el('backup-list');
  if (!state.backupLoaded) { historyList.detach(); setHtml(list, `<div class="loading-state"><div class="spinner"></div>Loading…</div>`); return; }

  const onUsb = onUsbSet();
  const missing = state.backup.filter(b => !isOnUsb(b, onUsb));
  const btn = el<HTMLButtonElement>('restore-all-btn');
  // Until the stick has been fully read (and old names matched), "missing"
  // would wrongly be everything → duplicate downloads. Wait for it.
  const settling = state.usb.activity === 'scan' || state.usb.healthRunning;
  setDisabled(btn, !missing.length || !isReady(state.usb) || settling);
  setText(btn, !isReady(state.usb) ? '⬇ Plug in USB to restore'
    : settling ? 'Checking what’s on your USB…'
    : missing.length ? `⬇ Put ${plural(missing.length, 'missing song')} back on USB` : '✓ Everything is on your USB');

  if (!state.backup.length) {
    historyList.detach();
    setHtml(list, emptyState('📂', 'No history yet', 'Every song you add is remembered here, so you can restore it to a new USB later.', findMusicBtn));
    return;
  }
  const f = state.backupFilter.trim().toLowerCase();
  const rows = f ? state.backup.filter(b => b.title.toLowerCase().includes(f)) : state.backup;
  if (!rows.length) { historyList.detach(); setHtml(list, emptyState('🔎', 'Nothing matches your filter')); return; }

  historyOnUsb = onUsb;
  historyList.setItems(rows);
}

let historyOnUsb = new Set<string>();
function historyRow(b: BackupSong): string {
  const there = isReady(state.usb) && isOnUsb(b, historyOnUsb);
  return `<div class="row" data-bid="${esc(b.id)}">
      ${thumbImg(b.thumbnail)}
      <div class="row-body">
        <div class="row-title" title="${esc(b.title)}">${esc(b.title)}</div>
        <div class="row-meta">Added ${new Date(b.downloadedAt).toLocaleDateString()}</div>
      </div>
      <div class="row-actions">
        ${isReady(state.usb) ? `<span class="pill ${there ? 'ok' : ''}">${there ? 'On USB' : 'Not on USB'}</span>` : ''}
        ${there ? '' : `<button class="btn btn-ghost btn-sm" data-action="readd">⬇ Put on USB</button>`}
        <button class="btn-icon btn-danger" data-action="forget" title="Remove from history" aria-label="Remove ${esc(b.title)} from history">🗑</button>
      </div></div>`;
}
const historyList = new VirtualList<BackupSong>(el('backup-list'), historyRow, b => b.id);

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
  const spinner = banner.querySelector<HTMLElement>('.spinner');
  if (installing.length) {
    setHidden(banner, false);
    setClass(banner, 'banner banner-info');
    // One overall number, weighted by download size (yt-dlp ≈ 15 %, ffmpeg ≈ 60 %, Node ≈ 25 %).
    const weight: Record<string, number> = { ytdlp: 0.15, ffmpeg: 0.6, node: 0.25 };
    const overall = Math.round(t.tools.reduce((sum, x) =>
      sum + (weight[x.name] ?? 0) * (x.status === 'ready' || x.status === 'updating' ? 100 : x.status === 'installing' ? (x.progress ?? 0) : 0), 0));
    setText(el('setup-text'), `Getting ready for first use… ${overall}% (only happens once)`);
    el('setup-bar').style.setProperty('--p', String(overall / 100));
    setHidden(el('setup-progress'), false);
    setHidden(el('setup-retry-btn'), true);
    if (spinner) setHidden(spinner, false);
  } else if (broken.length && !t.ready) {
    setHidden(banner, false);
    setClass(banner, 'banner banner-warn');
    setText(el('setup-text'), `Couldn’t get ready: ${broken[0]!.error ?? 'unknown error'}${broken[0]!.incident ? ` (code ${broken[0]!.incident})` : ''}`);
    setHidden(el('setup-progress'), true);
    setHidden(el('setup-retry-btn'), false);
    if (spinner) setHidden(spinner, true);
  } else {
    setHidden(banner, true);
  }

  // A network problem fixes itself; only flag Settings when the user must act.
  setHidden(el('settings-badge'), !broken.some(x => !/internet connection/i.test(x.error ?? '')));

  // One plain-language line; the per-tool details are behind "details".
  const busy = t.tools.find(x => x.status === 'installing' || x.status === 'updating');
  const lastCheck = Math.min(...t.tools.map(x => x.checkedAt ?? Date.now()));
  setText(el('tools-summary'), broken.length ? `⚠ ${broken[0]!.error ?? 'Something needs attention'}${broken[0]!.incident ? ` (code ${broken[0]!.incident})` : ''}`
    : busy ? (busy.status === 'installing' ? `Setting up… ${busy.progress ?? 0}%` : 'Checking for updates…')
    : t.ready ? `✓ Ready and up to date (checked ${ago(lastCheck)})` : 'Getting ready…');

  setHtml(el('tools-list'), t.tools.map(x => {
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
  }).join(''));
}

function renderSettings(): void {
  applyTheme();
  renderToolsUi();
  setText(el('app-version'), state.settings?.appVersion ?? '–');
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

  // Back from minimised: one fresh render of whatever is on screen.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { RENDER[state.view](); renderUsbPanel(); updateBadges(); }
  });

  // Keyboard: Ctrl+F or "/" → search.
  document.addEventListener('keydown', e => {
    if (document.querySelector('dialog[open]')) return; // never switch views behind a modal
    const inField = (e.target as HTMLElement).matches('input, textarea, select');
    if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.key === '/' && !inField)) {
      e.preventDefault();
      if (state.view === 'search') { const i = el<HTMLInputElement>('search-input'); i.focus(); i.select(); }
      else showView('search');
    }
  });

  // ── Library ──
  el('song-list').addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-action]');
    const row = btn?.closest<HTMLElement>('.row[data-rel]');
    if (!btn || !row) return;
    const rel = row.dataset['rel']!;
    if (btn.dataset['action'] === 'toggle-select') {
      if (state.selected.has(rel)) state.selected.delete(rel); else state.selected.add(rel);
      libraryList.refresh();
      renderSelectBar();
      return;
    }
    const song = state.songs.find(s => s.relPath === rel);
    if (!song) return;
    if (btn.dataset['action'] === 'play') {
      // Clicking the playing song pauses/resumes it.
      if (state.player.kind === 'usb' && state.player.key === rel) { const p = player(); if (p.paused) void p.play(); else p.pause(); libraryList.refresh(); }
      else playUsb(rel, song.title);
    }
    if (btn.dataset['action'] === 'delete') {
      void confirmDialog('Delete from USB?', `“${song.title}” will be removed from the USB. It stays in your History, so you can add it back later.`)
        .then(okd => {
          if (!okd) return;
          if (state.player.kind === 'usb' && state.player.key === rel) stopPlayer();
          (btn as HTMLButtonElement).disabled = true;
          return api.deleteSong(rel, state.usb.drive?.id).then(r => { if (!r.success) toastProblem(r.error ?? 'Delete failed', r.incident); });
        })
        .catch(err => toast(errMsg(err), 'error'));
    }
  });
  el('song-list').addEventListener('keydown', e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.row[data-action="toggle-select"]');
    if (row && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); row.click(); }
  });
  const menu = el<HTMLDetailsElement>('library-menu');
  menu.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.menu-items button');
    if (!b) return;
    menu.open = false;
    const sort = b.dataset['sort'];
    if (sort) {
      state.librarySort = sort as typeof state.librarySort;
      try { localStorage.setItem('librarySort', state.librarySort); } catch { /* ignore */ }
      renderLibrary();
    }
  });
  document.addEventListener('click', e => { if (menu.open && !menu.contains(e.target as Node)) menu.open = false; });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && menu.open) menu.open = false; });
  el('select-mode-btn').addEventListener('click', () => { state.selecting = true; state.selected.clear(); renderLibrary(); });
  el('select-cancel-btn').addEventListener('click', () => { state.selecting = false; state.selected.clear(); renderLibrary(); });
  el('select-all-btn').addEventListener('click', () => {
    const visible = state.libraryOrder;
    const all = visible.every(r => state.selected.has(r));
    for (const r of visible) { if (all) state.selected.delete(r); else state.selected.add(r); }
    libraryList.refresh();
    renderSelectBar();
  });
  el('delete-selected-btn').addEventListener('click', () => {
    const rels = [...state.selected];
    if (!rels.length) return;
    void confirmDialog(`Delete ${plural(rels.length, 'song')} from the USB?`,
      'They stay in your History, so you can put them back later.', 'Delete')
      .then(okd => {
        if (!okd) return;
        if (state.player.kind === 'usb' && state.selected.has(state.player.key)) stopPlayer();
        return req().deleteSongs({ relPaths: rels, driveId: state.usb.drive?.id }).then(r => {
          if (r.error) toastProblem(r.error, (r as { incident?: string }).incident);
          else toast(`Deleted ${plural(r.deleted, 'song')}`);
          state.selecting = false;
          state.selected.clear();
          renderLibrary();
        });
      })
      .catch(err => toast(errMsg(err), 'error'));
  });
  el('open-usb-btn').addEventListener('click', () => {
    void req().openUsbFolder({}).then(r => { if (!r.success) toast(r.error ?? 'Could not open the USB.', 'error'); }).catch(() => {});
  });
  el('library-filter').addEventListener('input', e => {
    state.libraryFilter = (e.target as HTMLInputElement).value;
    renderLibrary();
  });
  el('health-notice').addEventListener('click', e => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset['action'];
    if (a === 'repair') startRepair();
    if (a === 'free-space') {
      // Straight into "delete several", biggest songs first.
      state.librarySort = 'largest';
      state.selecting = true;
      state.selected.clear();
      renderLibrary();
      toast('Tick the songs you want to delete, then press “Delete selected”.');
    }
    if (a === 'format') askFormat();
    if (a === 'health-details') { state.healthExpanded = !state.healthExpanded; renderHealth(); }
    if (a === 'dismiss-repair') { state.repairResult = null; renderHealth(); }
  });
  el('refresh-usb-btn').addEventListener('click', () => {
    toast('Checking your USB…');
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
    api.ejectUsb(state.usb.drive?.id)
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
    if (btn.dataset['action'] === 'retry-setup') { void api.checkUpdates().catch(e => toast(errMsg(e), 'error')); return; }
    if (btn.dataset['action'] === 'more-results') { (btn as HTMLButtonElement).disabled = true; runSearch(state.lastQuery, state.searchCount + 12); return; }
    const row = btn.closest<HTMLElement>('.row[data-idx]');
    const r = row ? state.results[Number(row.dataset['idx'])] : undefined;
    if (!r) return;
    if (btn.dataset['action'] === 'preview') {
      if (state.player.kind === 'preview' && state.player.key === r.url) stopPlayer(); // second click stops
      else playPreview(r.url, r.title, r.thumbnail);
      updatePreviewButtons();
    }
    if (btn.dataset['action'] === 'add') addResults([r]);
  });
  el('add-all-btn').addEventListener('click', () => addResults(state.results.filter(r => resultState(r) === 'none')));
  el('show-playlist-btn').addEventListener('click', () => { if (state.playlistUrl) runSearch(state.playlistUrl); });

  // ── Player ──
  el('player-close').addEventListener('click', stopPlayer);
  el('player-add-btn').addEventListener('click', () => {
    const p = state.player;
    if (p.kind === 'preview') addResults([{ id: '', url: p.key, title: p.title, thumbnail: p.thumb, duration: '', channelName: '' }]);
    updatePlayerAddButton();
  });
  // Library playback continues with the next song in the list's current order.
  player().addEventListener('ended', () => {
    if (state.player.kind !== 'usb') return;
    const order = state.libraryOrder;
    const next = order[order.indexOf(state.player.key) + 1];
    const song = next ? state.songs.find(s => s.relPath === next) : undefined;
    if (song) playUsb(song.relPath, song.title); else stopPlayer();
  });
  player().addEventListener('play', () => markPlaying());
  player().addEventListener('pause', () => markPlaying());
  player().addEventListener('error', () => {
    if (!state.player.kind || !player().getAttribute('src')) return;
    const p = state.player;
    if (p.kind === 'preview' && !state.previewRetried) {
      // The stream may have expired or been refused: get a fresh one and resume.
      playPreview(p.key, p.title, p.thumb, Math.max(player().currentTime, 0.01));
      return;
    }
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
      if (state.expanded.has(id)) state.expanded.delete(id);
      else {
        state.expanded.add(id);
        if (!state.detailCache.has(id)) {
          void req().getQueueItemDetail({ id })
            .then(r => { state.detailCache.set(id, r.detail || 'No further details.'); renderQueue(); })
            .catch(() => { state.detailCache.set(id, 'Details unavailable.'); renderQueue(); });
        }
      }
      renderQueue();
      return;
    }
    (btn as HTMLButtonElement).disabled = true;
    const call = action === 'cancel' ? api.cancel(id) : action === 'retry' ? api.retry(id) : action === 'remove' ? api.remove(id) : null;
    call?.catch(err => toast(errMsg(err), 'error'));
  });
  el('clear-finished-btn').addEventListener('click', () => { api.clearFinished().catch(e => toast(errMsg(e), 'error')); });
  el('retry-all-btn').addEventListener('click', () => {
    void req().retryAllFailed({}).then(r => toast(`Retrying ${plural(r.retried, 'song')}`)).catch(e => toast(errMsg(e), 'error'));
  });
  el('cancel-all-btn').addEventListener('click', () => {
    void confirmDialog('Cancel all waiting songs?', 'Songs that are waiting to download or waiting for the USB will be cancelled. You can retry them later.', 'Cancel them')
      .then(okd => okd ? req().cancelAllWaiting({}).then(r => toast(`Cancelled ${plural(r.cancelled, 'song')}`)) : undefined)
      .catch(e => toast(errMsg(e), 'error'));
  });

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
    const ids = state.backup.filter(b => !isOnUsb(b, onUsb)).map(b => b.id);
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
  el('tools-details-btn').addEventListener('click', () => {
    const list = el('tools-list');
    setHidden(list, !list.hidden);
    setText(el('tools-details-btn'), list.hidden ? 'details' : 'hide details');
  });
  el('check-updates-btn').addEventListener('click', () => {
    const btn = el<HTMLButtonElement>('check-updates-btn');
    btn.disabled = true;
    setText(el('check-updates-result'), 'Checking…');
    api.checkUpdates()
      .then(() => { setText(el('check-updates-result'), ''); })
      .catch(e => { setText(el('check-updates-result'), errMsg(e)); })
      .finally(() => { setTimeout(() => { btn.disabled = false; setText(el('check-updates-result'), ''); }, 5000); });
  });

  el('export-history-btn').addEventListener('click', () => {
    void req().exportHistory({}).then(r => toast(r.path ? 'History saved to your Documents folder' : (r.error ?? 'Export failed'), r.path ? 'info' : 'error'));
  });
  el('import-history-btn').addEventListener('click', () => {
    void req().importHistory({}).then(r => {
      if (r.error) toast(r.error, 'error');
      else toast(r.added ? `Added ${plural(r.added, 'song')} to your History` : 'Nothing new in that file');
    });
  });
  el('open-logs-btn').addEventListener('click', () => { void req().openLogsFolder({}).catch(() => {}); });
  el('check-app-update-btn').addEventListener('click', () => {
    const btn = el<HTMLButtonElement>('check-app-update-btn');
    btn.disabled = true;
    void req().checkAppUpdate({})
      .then(r => toast(r.error ?? (r.available ? `Version ${r.version ?? ''} is available — see the banner at the top` : 'You have the latest version'), r.error ? 'error' : 'info'))
      .finally(() => { btn.disabled = false; });
  });

  // Any problem code: click → copy the full report for it.
  document.addEventListener('click', e => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>('[data-report-code]');
    if (chip) { e.stopPropagation(); copyReport(chip.dataset['reportCode']); }
  }, true);
  el('copy-report-btn').addEventListener('click', () => copyReport());
  el('email-report-btn').addEventListener('click', () => {
    const oneClick = !!state.settings?.support?.oneClick;
    void confirmDialog('Send a problem report to the developer?',
      'It contains the problem codes, recent errors, the app’s log and the songs involved — not your Windows user name or any passwords.' +
      (oneClick ? ' It is sent by email over the internet.' : ' Your email program opens with a message ready to send.'),
      oneClick ? 'Send report' : 'Open email', 'primary')
      .then(okd => { if (okd) void emailReport(); })
      .catch(e => toast(errMsg(e), 'error'));
  });
  el('save-report-btn').addEventListener('click', () => {
    void req().saveProblemReport({}).then(r => toast(r.path ? 'Report saved to your Desktop — attach it to an email.' : (r.error ?? 'Could not save the report'), r.path ? 'info' : 'error'));
  });
  el('github-report-btn').addEventListener('click', () => {
    void confirmDialog('Report the problem on GitHub?',
      'Your browser opens a new GitHub issue, already filled in. The full report is copied too — paste it into the box, then click “Submit new issue”. ' +
      'You need a free GitHub account. What you post there is PUBLIC: it includes song names (your Windows user name is removed).', 'Open GitHub', 'primary')
      .then(okd => okd ? req().reportOnGithub({}).then(r => { if (!r.success) toast(r.error ?? 'Could not open the browser', 'error'); }) : undefined)
      .catch(e => toast(errMsg(e), 'error'));
  });

  // ── Banners ──
  el('update-install-btn').addEventListener('click', () => {
    const btn = el<HTMLButtonElement>('update-install-btn');
    btn.disabled = true;
    setText(btn, 'Downloading…');
    api.applyUpdate()
      .then(r => { if (!r.success) throw new Error(r.error ?? 'Update failed'); })
      .catch(e => { toast(errMsg(e), 'error'); btn.disabled = false; setText(btn, 'Update & restart'); });
  });
  el('update-dismiss-btn').addEventListener('click', () => { setHidden(el('update-banner'), true); });
  el('recovered-dismiss-btn').addEventListener('click', () => { setHidden(el('recovered-banner'), true); });
  el('setup-retry-btn').addEventListener('click', () => {
    (el('setup-retry-btn') as HTMLButtonElement).disabled = true;
    api.checkUpdates().catch(e => toast(errMsg(e), 'error'))
      .finally(() => setTimeout(() => { (el('setup-retry-btn') as HTMLButtonElement).disabled = false; }, 3000));
  });
  // Back online after a failed first-time setup: retry right away.
  window.addEventListener('online', () => {
    if (state.tools?.tools.some(x => x.status === 'error')) void api.checkUpdates().catch(() => {});
    void api.resumeDownloads().catch(() => {});
  });
  el('close-now-btn').addEventListener('click', () => {
    const copying = state.usb.activity === 'copy';
    void confirmDialog('Close now?',
      copying ? 'The song being copied will be left unfinished on the USB; it is cleaned up and copied again next time.'
        : 'The USB repair will stop partway. You can run it again later.', 'Close now')
      .then(okd => { if (okd) void api.closeNow().catch(() => {}); });
  });
}

// ============================================================
// 13. BOOT — render immediately, load data in parallel
// ============================================================

function boot(): void {
  bindEvents();
  // First launch starts where the user's goal is: finding music.
  let last: View = 'search';
  try { const v = localStorage.getItem('lastView'); if (v && v in RENDER) last = v as View; } catch { /* ignore */ }
  showView(last === 'settings' ? 'library' : last);
  renderUsbPanel();

  const loadSettings = (attempt = 0): void => { void api.getSettings().then(s => {
    state.settings = s;
    setHidden(el('email-report-btn'), !s.support?.email);
    state.theme = s.theme;
    applyTheme();
    setText(el('app-version'), s.appVersion);
    if (s.recoveredFiles.length) {
      setText(el('recovered-text'), 'Some app data was damaged (probably by a crash or power cut) and was restored from an automatic backup copy.');
      setHidden(el('recovered-banner'), false);
    }
  }).catch(() => {
    applyTheme();
    // The player needs the local server's port/token: keep trying.
    if (attempt < 20) setTimeout(() => loadSettings(attempt + 1), 500);
  }); };
  loadSettings();

  void api.getUsbStatus().then(applyUsbStatus).catch(() => { /* push will arrive */ });
  void api.getQueue().then(q => { state.queue = q; onQueueChanged(); }).catch(() => { /* push will arrive */ });
  void api.getTools().then(t => { state.tools = t; renderToolsUi(); }).catch(() => { /* push will arrive */ });
  loadBackup(); // small; lets search results show "On USB"
}

applyTheme();
boot();
