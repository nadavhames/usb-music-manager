import type { QueueItem, QueueStatus } from '../../shared/types';
import { api } from '../api';
import { el, esc, focusedRow, onAction, reconcile, refocusRow, replaceRow, rowPatched, setHidden, setStyle, setText } from '../dom';
import { plural } from '../format';
import { defineView, whenShown } from '../nav';
import { isReady, state, subscribe } from '../store';
import { icon } from '../icons';
import { openFreeUpSpace } from './health';
import { codeChip, confirmDialog, emptyState, findMusicButton, label, outcome, run, showNotice, thumbImg, toast } from '../ui';

// ============================================================
// "Downloads": each song from download → MP3 → copy to the USB.
// Progress ticks patch the bar and text in place; only a change of stage
// replaces the row.
// ============================================================

const ACTIVE = new Set<QueueStatus>(['pending', 'downloading', 'converting', 'waiting-usb', 'copying']);
const RUNNING = new Set<QueueStatus>(['downloading', 'converting', 'copying']);
/** The colour of each status line: running is the accent, done is ok, failed is bad (waiting for the USB: see queueRow). */
const TONE: Record<QueueStatus, 'info' | 'ok' | 'warn' | 'bad' | ''> = {
  pending: '', downloading: 'info', converting: 'info', copying: 'info', 'waiting-usb': '', complete: 'ok', error: 'bad', cancelled: '',
};

/** Rows whose "details" are open, and their raw error text (fetched on demand). */
const expanded = new Set<string>();
const details = new Map<string, string>();

/** Why downloaded songs aren't being copied right now (null: they will be shortly). */
function usbBlock(): { short: string; title: string; advice: string; warn: boolean } | null {
  const u = state.usb;
  switch (u.phase) {
    case 'absent': return { short: 'waiting for your USB', title: 'Plug in your USB', advice: 'They’re copied automatically when you plug it in.', warn: false };
    case 'unreadable': return { short: 'your USB needs repair', title: 'Your USB needs repair', advice: 'Open “My songs” to fix it, then they’re copied automatically.', warn: true };
    case 'repairing': return { short: 'waiting for the repair to finish', title: 'Your USB is being repaired', advice: 'They’re copied when the repair finishes.', warn: false };
    case 'formatting': return { short: 'waiting for formatting to finish', title: 'Your USB is being formatted', advice: 'They’re copied when formatting finishes.', warn: false };
    case 'ejecting': return { short: 'your USB is being removed', title: 'Your USB is being removed', advice: 'They’re copied the next time you plug it in.', warn: false };
    case 'ready': return u.drive?.readOnly
      ? { short: 'your USB is locked', title: 'Your USB is locked (write-protected)', advice: 'Slide the lock switch on the side of the USB, then unplug it and plug it back in.', warn: true }
      : null;
  }
}

function statusText(i: QueueItem): string {
  switch (i.status) {
    case 'pending': return i.error ? 'Waiting for internet…' : state.tools && !state.tools.ready ? 'Waiting for the downloader…' : 'Waiting…';
    case 'downloading': return `Downloading… ${i.progress}%${i.progressNote ? ` · ${i.progressNote}` : ''}`;
    case 'converting': return 'Converting to MP3…';
    case 'waiting-usb': { const b = usbBlock(); return b ? `Downloaded · ${b.short}` : i.error ?? 'Downloaded · copying shortly'; }
    case 'copying': return `Copying to USB… ${i.progress}%`;
    case 'complete': return `On your USB${i.usbFilename ? ` as ${i.usbFilename}` : ''}`;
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
  if (ACTIVE.has(i.status)) actions.push(`<button class="btn-icon" data-action="cancel" title="Cancel" aria-label="Cancel ${title}">${icon.x}</button>`);
  if (i.status === 'error' || i.status === 'cancelled') {
    actions.push(`<button class="btn btn-secondary" data-action="retry" aria-label="Retry ${title}">${label('Retry', 'retry')}</button>`);
    actions.push(`<button class="btn-icon danger" data-action="remove" title="Remove from list" aria-label="Remove ${title} from the list">${icon.trash}</button>`);
  }
  const block = i.status === 'waiting-usb' ? usbBlock() : null;
  const tone = i.status !== 'waiting-usb' ? TONE[i.status] : block ? (block.warn ? 'warn' : '') : i.error ? 'bad' : '';
  return `<div class="row" data-qid="${esc(i.id)}" data-status="${i.status}">
    ${thumbImg(i.thumbnail)}
    <div class="row-body">
      <div class="row-title" title="${title}">${title}</div>
      <div class="q-status${tone ? ` tone-${tone}` : ''}"><span class="q-text">${esc(statusText(i))}</span></div>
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
  let copying = 0, downloading = 0, pending = 0, waiting = 0, failed = 0, cancelled = 0, finished = 0;
  for (const i of q) {
    if (i.status === 'copying') copying++;
    else if (i.status === 'downloading' || i.status === 'converting') downloading++;
    else if (i.status === 'pending') pending++;
    else if (i.status === 'waiting-usb') waiting++;
    else finished++;
    if (i.status === 'error') failed++;
    else if (i.status === 'cancelled') cancelled++;
  }
  const parts: string[] = [];
  if (copying) parts.push(`${copying} copying to USB`);
  if (downloading) parts.push(`${downloading} downloading`);
  if (pending) parts.push(`${pending} waiting`);
  if (waiting) parts.push(`${waiting} ready for USB`);
  // Nothing running: say what the rest are (copied songs leave the list after a few seconds).
  if (!parts.length && finished) {
    const copied = finished - failed - cancelled;
    if (copied) parts.push(`${copied} on your USB`);
    if (failed) parts.push(`${failed} failed`);
    if (cancelled) parts.push(`${cancelled} cancelled`);
  }
  setHidden(el('queue-toolbar'), !q.length);
  setText(el('queue-summary'), parts.join(' · '));
  setHidden(el('clear-finished-btn'), finished === 0);
  setHidden(el('retry-all-btn'), failed < 2);
  // A rare action: only offered when there's a long list to cancel.
  setHidden(el('cancel-all-btn'), pending + waiting < 5);
  renderNotice(waiting);

  if (!q.length) {
    reconcile(el('queue-active'), [{ key: 'empty', html: emptyState('download', 'Nothing downloading', 'Songs you add show up here while they download and copy to your USB.', findMusicButton) }]);
    reconcile(el('queue-done'), []);
    return;
  }
  // Active first (in order), then finished newest first — in two lists, so a
  // song that finishes is one row out of the first and one into the second
  // (one list would move every row between them).
  // Keyboard focus: a song that finishes hands it to the next active row; a
  // retried one takes it along to the active list.
  const host = el('queue-list');
  const focus = focusedRow(host);
  reconcile(el('queue-active'), q.filter(i => ACTIVE.has(i.status)).map(i => ({ key: i.id, html: queueRow(i) })));
  reconcile(el('queue-done'), q.filter(i => !ACTIVE.has(i.status)).sort((a, b) => b.addedAt - a.addedAt).map(i => ({ key: i.id, html: queueRow(i) })),
    k => !q.some(i => i.id === k));
  refocusRow(host, focus);
}

/** One notice for the one thing holding the list up (if any). */
function renderNotice(waiting: number): void {
  const notice = el('queue-notice');
  const block = waiting ? usbBlock() : null;
  const tools = state.tools;
  if (block) {
    // The advice is worded for several songs ("They’re copied…"); one song is "It’s copied…".
    const advice = waiting === 1 ? block.advice.replace('They’re', 'It’s').replace('they’re', 'it’s') : block.advice;
    showNotice(notice, block.warn ? 'warn' : 'info', { title: block.title,
      text: `${plural(waiting, 'song')} ${waiting === 1 ? 'is' : 'are'} downloaded and waiting. ${advice}` });
  } else if (isReady(state.usb) && state.queue.some(i => i.status === 'waiting-usb' && i.waitReason === 'usb-full')) {
    showNotice(notice, 'warn', { title: 'Your USB is full', text: 'Delete some songs in “My songs” and the rest are copied automatically.',
      actions: '<button class="btn btn-secondary" data-action="free-space">Free up space…</button>' });
  } else if (tools && !tools.ready && state.queue.some(i => ACTIVE.has(i.status))) {
    // The banner at the top already says what's happening (with "Try again"): say it once.
    setHidden(notice, true);
  } else if (state.queue.some(i => i.status === 'pending' && i.error)) {
    showNotice(notice, 'warn', { title: 'No internet connection', text: 'Downloads carry on by themselves when it’s back.' });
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
      if (r) outcome(false, null, r, 'That didn’t work. Please try again.');
    });
  });
  onAction(el('queue-notice'), action => { if (action === 'free-space') openFreeUpSpace(); });
  el('clear-finished-btn').addEventListener('click', () => void run(() => api.clearFinished()));
  el('retry-all-btn').addEventListener('click', async () => {
    const r = await run(() => api.retryAllFailed(), { button: el<HTMLButtonElement>('retry-all-btn') });
    if (r) toast(`Retrying ${plural(r.retried, 'song')}`);
  });
  el('cancel-all-btn').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Cancel all waiting songs?',
      body: 'Songs that are waiting to download or waiting for your USB are cancelled. You can retry them later.',
      ok: 'Cancel all waiting',
      cancel: 'Keep them',
    });
    if (!ok) return;
    const r = await run(() => api.cancelAllWaiting());
    if (r) toast(`Cancelled ${plural(r.cancelled, 'song')}`);
  });
}
