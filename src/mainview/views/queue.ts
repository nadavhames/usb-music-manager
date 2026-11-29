import type { QueueItem, QueueStatus } from '../../shared/types';
import { api } from '../api';
import { el, esc, onAction, reconcile, replaceRow, rowPatched, setClass, setHidden, setStyle, setText } from '../dom';
import { plural } from '../format';
import { defineView, whenShown } from '../nav';
import { isReady, state, subscribe } from '../store';
import { codeChip, confirmDialog, emptyState, findMusicButton, outcome, run, thumbImg, toast } from '../ui';

// ============================================================
// "Downloads": each song from download → MP3 → copy to the USB.
// Progress ticks patch the bar and text in place; only a change of stage
// replaces the row.
// ============================================================

const ACTIVE = new Set<QueueStatus>(['pending', 'downloading', 'converting', 'waiting-usb', 'copying']);
const RUNNING = new Set<QueueStatus>(['downloading', 'converting', 'copying']);

/** Rows whose "details" are open, and their raw error text (fetched on demand). */
const expanded = new Set<string>();
const details = new Map<string, string>();

/** Why downloaded songs aren't being copied right now (null: they will be shortly). */
function usbBlock(): { short: string; advice: string; warn: boolean } | null {
  const u = state.usb;
  switch (u.phase) {
    case 'absent': return { short: 'waiting for your USB', advice: 'Plug in your USB and they’ll be copied automatically.', warn: false };
    case 'unreadable': return { short: 'waiting — your USB needs repair', advice: 'Your USB needs repair first — open “On my USB” to fix it.', warn: true };
    case 'repairing': case 'formatting': return { short: 'waiting for the USB repair', advice: 'They’ll be copied when the USB repair finishes.', warn: false };
    case 'ejecting': return { short: 'the USB is being removed', advice: 'The USB is being removed.', warn: false };
    case 'ready': return u.drive?.readOnly
      ? { short: 'waiting — your USB is locked', advice: 'Your USB is locked: slide the lock switch on the stick, then unplug it and plug it back in.', warn: true }
      : null;
  }
}

function statusText(i: QueueItem): string {
  switch (i.status) {
    case 'pending': return i.error ? 'Waiting for internet…' : state.tools && !state.tools.ready ? 'Waiting for first-time setup…' : 'Waiting…';
    case 'downloading': return `Downloading… ${i.progress}%${i.progressNote ? ` · ${i.progressNote}` : ''}`;
    case 'converting': return 'Converting to MP3…';
    case 'waiting-usb': { const b = usbBlock(); return b ? `Downloaded · ${b.short}` : i.error ?? 'Ready — copying shortly'; }
    case 'copying': return `Copying to USB… ${i.progress}%`;
    case 'complete': return `✓ On your USB${i.usbFilename ? ` as ${i.usbFilename}` : ''}`;
    case 'error': return i.error ?? 'Failed';
    case 'cancelled': return 'Cancelled';
  }
}

function queueRow(i: QueueItem): string {
  const title = esc(i.title);
  const running = RUNNING.has(i.status);
  const actions: string[] = [];
  if (i.status === 'error' && i.hasDetail) {
    actions.push(`<button class="link-btn" data-action="details" aria-expanded="${expanded.has(i.id)}">${expanded.has(i.id) ? 'Hide details' : 'Details'}</button>`);
  }
  if (ACTIVE.has(i.status)) actions.push(`<button class="btn-icon" data-action="cancel" title="Cancel" aria-label="Cancel ${title}">✕</button>`);
  if (i.status === 'error' || i.status === 'cancelled') {
    actions.push('<button class="btn btn-ghost btn-sm" data-action="retry">↻ Retry</button>');
    actions.push(`<button class="btn-icon" data-action="remove" title="Remove from list" aria-label="Remove ${title} from the list">🗑</button>`);
  }
  const tone = i.status === 'waiting-usb' && i.error && !usbBlock() ? 'error' : i.status;
  return `<div class="row" data-qid="${esc(i.id)}" data-status="${i.status}">
    ${thumbImg(i.thumbnail)}
    <div class="row-body">
      <div class="row-title" title="${title}">${title}</div>
      <div class="q-status ${tone}">${running ? '<span class="spinner"></span>' : ''}<span class="q-text">${esc(statusText(i))}</span></div>
      ${running ? `<div class="progress-track"><div class="progress-bar${i.status === 'converting' ? ' indeterminate' : ''}" style="--p:${i.progress / 100}"></div></div>` : ''}
      ${i.status === 'error' && i.incident ? `<div class="q-code">${codeChip(i.incident)}</div>` : ''}
      ${i.status === 'error' && expanded.has(i.id) ? `<pre class="q-detail">${esc(details.get(i.id) ?? 'Loading…')}</pre>` : ''}
    </div>
    <div class="row-actions">${actions.join('')}</div>
  </div>`;
}

/** What the list depends on besides the queue itself (not the free space, which changes on every copy). */
const usbKey = (): string => { const u = state.usb; return `${u.phase}|${u.drive?.id}|${u.drive?.readOnly}|${!!state.tools?.ready}`; };
let renderedUsbKey = '';

function render(): void {
  renderedUsbKey = usbKey();
  const q = state.queue;
  let copying = 0, downloading = 0, pending = 0, waiting = 0, failed = 0, finished = 0;
  for (const i of q) {
    if (i.status === 'copying') copying++;
    else if (i.status === 'downloading' || i.status === 'converting') downloading++;
    else if (i.status === 'pending') pending++;
    else if (i.status === 'waiting-usb') waiting++;
    else finished++;
    if (i.status === 'error') failed++;
  }
  const parts: string[] = [];
  if (copying) parts.push(`${copying} copying to USB`);
  if (downloading) parts.push(`${downloading} downloading`);
  if (pending) parts.push(`${pending} waiting`);
  if (waiting) parts.push(`${waiting} ready for USB`);
  setText(el('queue-summary'), parts.join(' · '));
  setHidden(el('clear-finished-btn'), finished === 0);
  setHidden(el('retry-all-btn'), failed < 2);
  // A rare action: only offered when there's a long list to cancel.
  setHidden(el('cancel-all-btn'), pending + waiting < 5);
  renderNotice(waiting);

  if (!q.length) {
    reconcile(el('queue-list'), [{ key: 'empty', html: emptyState('✅', 'Nothing downloading', 'Songs you add show up here while they download and copy to your USB.', findMusicButton) }]);
    return;
  }
  // Active first (in order), then finished newest first.
  const ordered = [...q.filter(i => ACTIVE.has(i.status)), ...q.filter(i => !ACTIVE.has(i.status)).sort((a, b) => b.addedAt - a.addedAt)];
  reconcile(el('queue-list'), ordered.map(i => ({ key: i.id, html: queueRow(i) })));
}

/** One notice for the one thing holding the list up (if any). */
function renderNotice(waiting: number): void {
  const notice = el('queue-notice');
  const show = (warn: boolean, text: string): void => { setHidden(notice, false); setClass(notice, warn ? 'notice warn' : 'notice'); setText(notice, text); };
  const block = waiting ? usbBlock() : null;
  const tools = state.tools;
  const broken = tools?.tools.find(t => t.status === 'error');
  if (block) show(block.warn, `${plural(waiting, 'song')} downloaded and waiting. ${block.advice}`);
  else if (isReady(state.usb) && state.queue.some(i => i.status === 'waiting-usb' && i.error && /full/i.test(i.error))) {
    show(true, 'Your USB is full. Delete some songs from “On my USB” and the rest will be copied automatically.');
  } else if (tools && !tools.ready && state.queue.some(i => ACTIVE.has(i.status))) {
    show(!!broken, broken
      ? `The downloader isn’t ready: ${broken.error ?? 'setup failed'} (Settings → “Check now”).`
      : 'Setting up the downloader (first run only). Downloads will start by themselves in a moment.');
  } else if (state.queue.some(i => i.status === 'pending' && i.error)) {
    show(true, 'No internet connection — downloads continue automatically when it’s back.');
  } else {
    setHidden(notice, true);
  }
}

const renderIfShown = whenShown('queue', render);

/** A progress tick: move the bar and the text in place (no list re-render). */
export function onProgress(id: string, progress: number, status: QueueStatus, note?: string): void {
  const item = state.queue.find(i => i.id === id);
  if (!item) return;
  const stageChanged = item.status !== status;
  item.progress = progress;
  item.status = status;
  item.progressNote = note;
  // Not on screen or minimised: nobody sees it — the list is rendered when it is shown again.
  if (state.view !== 'queue' || document.visibilityState === 'hidden') return;
  // A new stage (downloading → converting → copying) changes the row and the counts.
  if (stageChanged) { renderIfShown(); return; }
  const row = document.querySelector<HTMLElement>(`#queue-list .row[data-qid="${CSS.escape(id)}"]`);
  if (!row) return;
  const html = queueRow(item);
  if (row.dataset['status'] !== status) { replaceRow(row, html, id); return; }
  const bar = row.querySelector<HTMLElement>('.progress-bar');
  if (bar) setStyle(bar, '--p', String(progress / 100));
  const txt = row.querySelector('.q-text');
  if (txt) setText(txt, statusText(item));
  rowPatched(row, html);
}

async function toggleDetails(id: string): Promise<void> {
  if (expanded.delete(id)) { render(); return; }
  expanded.add(id);
  render();
  if (details.has(id)) return;
  const r = await api.queueItemDetail(id).catch(() => null);
  details.set(id, r ? r.detail || 'No further details.' : 'Details unavailable.');
  renderIfShown();
}

export function initQueue(): void {
  defineView('queue', { render });
  subscribe('queue', () => {
    // Forget the details of songs that are gone.
    for (const id of expanded) if (!state.queue.some(i => i.id === id)) { expanded.delete(id); details.delete(id); }
    renderIfShown();
  });
  subscribe('tools', renderIfShown);
  // Don't rebuild hundreds of rows on every 2-second USB poll: only when what they say changes.
  subscribe('usb', () => { if (usbKey() !== renderedUsbKey) renderIfShown(); });

  onAction(el('queue-list'), (action, target) => {
    const id = target.closest<HTMLElement>('.row[data-qid]')?.dataset['qid'];
    if (!id) return;
    if (action === 'details') { void toggleDetails(id); return; }
    const call = action === 'cancel' ? api.cancel : action === 'retry' ? api.retry : action === 'remove' ? api.remove : null;
    if (!call) return;
    // The button stays disabled until the queue update replaces the row; a failure gives it back.
    const btn = target as HTMLButtonElement;
    btn.disabled = true;
    void run(() => call(id)).then(r => {
      if (r?.success) return;
      btn.disabled = false;
      if (r) outcome(false, null, r, 'That didn’t work — please try again.');
    });
  });
  el('clear-finished-btn').addEventListener('click', () => void run(() => api.clearFinished()));
  el('retry-all-btn').addEventListener('click', async () => {
    const r = await run(() => api.retryAllFailed(), { button: el<HTMLButtonElement>('retry-all-btn') });
    if (r) toast(`Retrying ${plural(r.retried, 'song')}`);
  });
  el('cancel-all-btn').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Cancel all waiting songs?',
      body: 'Songs that are waiting to download or waiting for the USB will be cancelled. You can retry them later.',
      ok: 'Cancel them',
    });
    if (!ok) return;
    const r = await run(() => api.cancelAllWaiting());
    if (r) toast(`Cancelled ${plural(r.cancelled, 'song')}`);
  });
}
