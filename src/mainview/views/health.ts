import type { RepairResult, UsbOperation } from '../../shared/types';
import { api } from '../api';
import { el, esc, onAction, setHidden } from '../dom';
import { formatBytes, plural } from '../format';
import { showView } from '../nav';
import { stopPlayer } from '../player';
import { inMaintenance, isAttached, isReady, state, subscribe } from '../store';
import { codeChip, confirmDialog, outcome, run, showNotice, toast, toastProblem } from '../ui';

// ============================================================
// The notice at the top of "My songs": damaged / unreadable / locked / full
// sticks, repair and format, and the result of the last repair.
// ============================================================

/** Drive id for which Repair concluded formatting is the only option left. */
let needsFormatFor = '';
let expanded = false;
/** The last repair/format result, shown for two minutes. */
let lastResult: { op: UsbOperation; text: string; ok: boolean; at: number; incident?: string } | null = null;

/** Set by "My songs": "Free up space…" opens "delete several", biggest first. */
let freeUpSpace: () => void = () => {};
export function onFreeUpSpace(fn: () => void): void { freeUpSpace = fn; }
/** "Free up space…" from another screen (Downloads' full notice): open "My songs" in "delete several". */
export function openFreeUpSpace(): void { showView('library'); freeUpSpace(); }

const resultTitle = (r: NonNullable<typeof lastResult>): string => r.op === 'format'
  ? (r.ok ? 'Formatting finished' : 'Formatting didn’t work')
  : (r.ok ? 'Repair finished' : 'Repair didn’t work');
const resultText = (r: NonNullable<typeof lastResult>): string => `${esc(r.text)}${r.ok ? '' : ` ${codeChip(r.incident)}`}`;

export function renderHealth(): void {
  const u = state.usb;
  const h = u.health;
  const box = el('health-notice');
  const result = lastResult && Date.now() - lastResult.at < 120_000 ? lastResult : null;

  if (!isAttached(u)) { setHidden(box, true); return; }

  if (inMaintenance(u)) {
    const what = u.phase === 'repairing' ? 'Repairing your USB…' : u.phase === 'formatting' ? 'Formatting your USB…' : 'Removing your USB…';
    showNotice(box, 'info', { busy: true, title: what,
      text: `${u.maintenanceStep ? `${esc(u.maintenanceStep)} ` : ''}Keep your USB plugged in. This can take a few minutes.` });
    return;
  }

  const unreadable = h?.state === 'unreadable' || u.drive?.readable === false;
  const needsRepair = unreadable || h?.state === 'damaged' || h?.state === 'warn' || needsFormatFor === u.drive?.id;

  if (!needsRepair) {
    if (isReady(u) && u.drive?.readOnly) {
      showNotice(box, 'warn', { title: 'Your USB is locked (write-protected)',
        text: 'Songs can’t be copied to it. Slide the small lock switch on the side of the USB, then unplug it and plug it back in.' });
    } else if (isReady(u) && u.isFull) {
      const waiting = state.queue.filter(i => i.status === 'waiting-usb').length;
      showNotice(box, 'warn', { title: 'Your USB is full',
        text: `${waiting ? `${plural(waiting, 'song')} ${waiting === 1 ? 'is' : 'are'} waiting to be copied. ` : ''}Delete songs you don’t need to make room.`,
        actions: '<button class="btn btn-primary" data-action="free-space">Free up space…</button>' });
    } else if (result) {
      showNotice(box, result.ok ? 'ok' : 'bad', { title: resultTitle(result), text: resultText(result),
        actions: '<button class="btn btn-secondary" data-action="dismiss-result">Dismiss</button>' });
    } else if (u.healthRunning) {
      showNotice(box, 'info', { busy: true, title: 'Checking this USB for problems…' });
    } else {
      setHidden(box, true);
    }
    return;
  }

  // A Mac / Linux / BitLocker USB isn't broken: no Repair, only "format it for music" if that's what they want.
  if (u.drive?.foreign) {
    showNotice(box, 'info', {
      title: 'Windows doesn’t know this USB’s format',
      text: `${esc(u.drive.problem ?? '')} To use it for music, copy anything you need off it first, then format it here.`,
      actions: '<button class="btn btn-secondary" data-action="format">Format for music…</button>',
    });
    return;
  }

  const title = unreadable ? 'Windows can’t read this USB' : h?.state === 'damaged' ? 'This USB has problems' : 'This USB needs a tidy-up';
  const text = unreadable
    ? `${esc(u.drive?.problem ?? h?.summary ?? '')} If this is your music USB, Repair tries to fix it and keep your songs.`
    : `${esc(h?.summary ?? '')} Repair fixes this and keeps your good songs.${h?.damaged.some(d => d.historyId) ? ' It also downloads damaged songs from your History again.' : ''}`;
  // Links first, then the secondary, the primary last. Formatting is offered
  // (never started by itself) only after Repair said it's the last option.
  const actions = (h && !unreadable ? `<button class="link-btn" data-action="details" aria-expanded="${expanded}">${expanded ? 'Hide details' : 'Details'}</button>` : '')
    + (needsFormatFor && needsFormatFor === u.drive?.id ? '<button class="btn btn-secondary" data-action="format">Format and restore…</button>' : '')
    + '<button class="btn btn-primary" data-action="repair">Repair USB…</button>';

  const details: string[] = [];
  if (h && expanded) {
    for (const d of h.damaged.slice(0, 50)) details.push(`<li><b>${esc(d.title)}</b>: ${esc(d.reason)}${d.historyId ? ' (Repair downloads it again)' : ''}</li>`);
    if (h.junk.length) details.push(`<li>${plural(h.junk.length, 'leftover temporary file')}, for example ${esc(h.junk.slice(0, 3).join(', '))}</li>`);
    if (h.recoverable.length) details.push(`<li>${plural(h.recoverable.length, 'song fragment')} saved by an earlier Windows disk check can be recovered</li>`);
    if (h.fsErrors) details.push('<li>The USB’s file system has errors (usually from unplugging it while it was being written)</li>');
  }

  showNotice(box, unreadable || h?.state === 'damaged' ? 'bad' : 'info', { title, text, actions,
    extra: (u.healthRunning ? '<p class="notice-note"><span class="spinner"></span>Checking again…</p>' : '')
      + (result ? `<p class="notice-note">${resultText(result)}</p>` : '')
      + (details.length ? `<ul class="notice-list">${details.join('')}</ul>` : '') });
}

async function askRepair(): Promise<void> {
  const u = state.usb;
  const needsAdmin = u.drive?.readable === false || u.health?.fsErrors || u.health?.state === 'unreadable';
  const ok = await confirmDialog({
    title: 'Repair this USB?',
    body: needsAdmin
      ? 'The app runs Windows’ own disk repair on this USB, then cleans up leftovers and replaces damaged songs. Windows asks for permission: choose “Yes”, and keep the USB plugged in. Fixing the file system can lose parts of files that are already damaged. Anything Windows saves comes back as “Recovered song …”, and damaged songs from your History are downloaded again.'
      : 'The app removes leftover temporary files, recovers song fragments and downloads damaged songs from your History again. Your good songs aren’t touched.',
    ok: 'Repair',
    tone: 'primary',
  });
  if (!ok) return;
  if (state.player.kind === 'usb') stopPlayer();
  lastResult = null;
  const r = await run(() => api.repair(u.drive?.id));
  if (r) outcome(r.started, null, r, 'Couldn’t start the repair.');
}

async function askFormat(): Promise<void> {
  const d = state.usb.drive;
  if (!d) return;
  const n = state.backup.length;
  const name = `${d.label || 'USB'} (${d.path.replace(/\\$/, '')}${d.totalBytes ? `, ${formatBytes(d.totalBytes)}` : ''})`;
  const restore = `Afterwards the app puts ${n ? `all ${plural(n, 'song')}` : 'the songs'} from your History back on it automatically.`;
  const ok = await confirmDialog(d.foreign ? {
    title: `Erase ${name}?`,
    body: `Formatting erases everything on ${name}, including anything saved on it on a Mac or Linux computer. ${restore}`,
    ok: 'Erase and restore',
  } : {
    title: `Erase ${name}?`,
    body: `Formatting erases everything on ${name}, including any files that aren’t in your History. `
      + `Only do this if it’s your music USB and Repair couldn’t fix it. ${restore} `
      + 'If this USB came from a Mac or Linux computer, or is encrypted, cancel: it isn’t broken.',
    ok: 'Erase and restore',
  });
  if (!ok) return;
  const r = await run(() => api.format(d.id));
  if (r) outcome(r.started, null, r, 'Couldn’t start formatting.');
}

/** The outcome of an eject, repair or format (they run in the background). */
export function onUsbOperationResult(op: UsbOperation, res: RepairResult): void {
  if (op === 'eject') { if (res.success) toast(res.summary); else toastProblem(res.summary, res.incident); return; }
  lastResult = { op, text: res.summary, ok: res.success, at: Date.now(), incident: res.incident };
  needsFormatFor = op === 'repair' && res.needsFormat ? (state.usb.drive?.id ?? '') : '';
  renderHealth();
  if (res.cancelled) toast(res.summary);
  else if (res.success) toast(op === 'repair' ? 'USB repaired' : 'USB formatted');
  else toastProblem(res.summary, res.incident);
  if (op === 'format' && res.success && res.requeued) showView('queue');
}

/**
 * "Check this USB for problems" was chosen: when that check ends with nothing
 * wrong, say so (otherwise the notice just disappears and the user is left
 * wondering). Problems speak for themselves in the notice.
 */
let manualCheck: { driveId: string; at: number; sawRunning: boolean } | null = null;
export function watchManualCheck(): void {
  const id = state.usb.drive?.id;
  manualCheck = id ? { driveId: id, at: Date.now(), sawRunning: false } : null;
}
function finishManualCheck(): void {
  const c = manualCheck;
  const u = state.usb;
  if (!c) return;
  if (!isReady(u) || u.drive?.id !== c.driveId) { manualCheck = null; return; } // unplugged or another USB
  if (u.healthRunning) { c.sawRunning = true; return; }
  const h = u.health;
  if (!h || (!c.sawRunning && h.checkedAt < c.at)) return; // not started yet
  manualCheck = null;
  if (h.state === 'ok') toast('No problems found on your USB');
}

/** Problems found while another screen is open: say so once per check. */
let notifiedKey = '';
function notifyProblems(): void {
  const u = state.usb;
  const h = u.health;
  if (!h || (h.state !== 'damaged' && h.state !== 'unreadable') || !u.drive || inMaintenance(u)) return;
  const key = `${u.drive.id}|${h.checkedAt}`;
  if (key !== notifiedKey && state.view !== 'library') {
    toast(u.drive.foreign ? 'Windows doesn’t know this USB’s format. Open “My songs” to see what you can do.'
      : 'Problems found on your USB. Open “My songs” to repair it.', u.drive.foreign ? 'info' : 'error');
  }
  notifiedKey = key;
}

export function initHealth(): void {
  subscribe('usb', notifyProblems);
  subscribe('usb', finishManualCheck);
  onAction(el('health-notice'), action => {
    if (action === 'repair') void askRepair();
    else if (action === 'format') void askFormat();
    else if (action === 'free-space') freeUpSpace();
    else if (action === 'details') { expanded = !expanded; renderHealth(); }
    else if (action === 'dismiss-result') { lastResult = null; renderHealth(); }
  });
}
