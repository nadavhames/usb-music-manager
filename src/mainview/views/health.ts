import type { RepairResult, UsbOperation } from '../../shared/types';
import { api } from '../api';
import { el, esc, onAction, setClass, setHidden, setHtml } from '../dom';
import { formatBytes, plural } from '../format';
import { showView } from '../nav';
import { stopPlayer } from '../player';
import { inMaintenance, isAttached, isReady, state, subscribe } from '../store';
import { codeChip, confirmDialog, outcome, run, toast, toastProblem } from '../ui';

// ============================================================
// The notice at the top of "On my USB": damaged / unreadable / locked / full
// sticks, repair and format, and the result of the last repair.
// ============================================================

/** Drive id for which Repair concluded formatting is the only option left. */
let needsFormatFor = '';
let expanded = false;
/** The last repair/format result, shown for two minutes. */
let lastResult: { text: string; ok: boolean; at: number; incident?: string } | null = null;

/** Set by the library: "Free up space…" opens "delete several", biggest first. */
let freeUpSpace: () => void = () => {};
export function onFreeUpSpace(fn: () => void): void { freeUpSpace = fn; }

function notice(cls: string, html: string): void {
  const box = el('health-notice');
  setHidden(box, false);
  setClass(box, `notice health ${cls}`.trim());
  setHtml(box, html);
}

/** One row of the notice: a bold headline, its explanation, then buttons. */
function line(title: string, text: string, buttons = ''): string {
  return `<div class="health-row"><span class="health-text"><b>${title}</b>${text ? `<br>${text}` : ''}</span>${buttons}</div>`;
}

const resultLine = (r: NonNullable<typeof lastResult>): string => `${esc(r.text)} ${r.ok ? '' : codeChip(r.incident)}`;

export function renderHealth(): void {
  const u = state.usb;
  const h = u.health;
  const box = el('health-notice');
  const result = lastResult && Date.now() - lastResult.at < 120_000 ? lastResult : null;

  if (!isAttached(u)) { setHidden(box, true); return; }

  if (inMaintenance(u)) {
    const what = u.phase === 'repairing' ? 'Repairing your USB…' : u.phase === 'formatting' ? 'Formatting your USB…' : 'Ejecting…';
    notice('', `<div class="health-row"><span class="spinner"></span><span class="health-text"><b>${what}</b> ${esc(u.maintenanceStep ?? '')}</span></div>
      <div class="hint">Keep the USB plugged in. This can take a few minutes on large sticks.</div>`);
    return;
  }

  const unreadable = h?.state === 'unreadable' || u.drive?.readable === false;
  const needsRepair = unreadable || h?.state === 'damaged' || h?.state === 'warn' || needsFormatFor === u.drive?.id;

  if (!needsRepair) {
    if (isReady(u) && u.drive?.readOnly) {
      notice('warn', line('🔒 This USB is locked (write-protected)',
        'Songs can’t be copied to it. Slide the small lock switch on the side of the stick, then unplug it and plug it back in.'));
    } else if (isReady(u) && u.isFull) {
      const waiting = state.queue.filter(i => i.status === 'waiting-usb').length;
      notice('warn', line('Your USB is full',
        `${waiting ? `${plural(waiting, 'song')} ${waiting === 1 ? 'is' : 'are'} waiting to be copied. ` : ''}Delete songs you don’t need to make room.`,
        '<button class="btn btn-primary btn-sm" data-action="free-space">Free up space…</button>'));
    } else if (result) {
      notice(result.ok ? 'ok' : 'bad', `<div class="health-row"><span class="health-text">${resultLine(result)}</span>
        <button class="link-btn" data-action="dismiss-result">Dismiss</button></div>`);
    } else if (u.healthRunning) {
      notice('', '<div class="health-row"><span class="spinner"></span><span class="health-text">Checking this USB for problems…</span></div>');
    } else {
      setHidden(box, true);
    }
    return;
  }

  const title = unreadable ? '⚠ Windows can’t read this USB' : h?.state === 'damaged' ? '⚠ This USB has problems' : 'This USB needs a tidy-up';
  const text = unreadable
    ? `${esc(u.drive?.problem ?? h?.summary ?? '')} If it is a damaged music stick, Repair will try to fix it and keep your songs.`
    : `${esc(h?.summary ?? '')} Repair fixes this and keeps your good songs${h?.damaged.some(d => d.historyId) ? '; damaged ones are downloaded again automatically' : ''}.`;
  // Formatting is offered (never started by itself) only after Repair said it's the last option.
  const buttons = '<button class="btn btn-primary btn-sm" data-action="repair">🛠 Repair USB</button>'
    + (needsFormatFor && needsFormatFor === u.drive?.id ? '<button class="btn btn-ghost btn-sm" data-action="format">Format &amp; restore songs…</button>' : '')
    + (h && !unreadable ? `<button class="link-btn" data-action="details" aria-expanded="${expanded}">${expanded ? 'Hide details' : 'Details'}</button>` : '');

  const details: string[] = [];
  if (h && expanded) {
    for (const d of h.damaged.slice(0, 50)) details.push(`<li><b>${esc(d.title)}</b> — ${esc(d.reason)}${d.historyId ? ' <i>(will be downloaded again)</i>' : ''}</li>`);
    if (h.junk.length) details.push(`<li>${plural(h.junk.length, 'leftover temporary file')}, e.g. ${esc(h.junk.slice(0, 3).join(', '))}</li>`);
    if (h.recoverable.length) details.push(`<li>${plural(h.recoverable.length, 'song fragment')} saved by an earlier Windows disk check can be recovered</li>`);
    if (h.fsErrors) details.push('<li>The USB’s file system has errors (usually from unplugging it while it was being written)</li>');
  }

  notice(unreadable || h?.state === 'damaged' ? 'bad' : '', line(title, text, buttons)
    + (u.healthRunning ? '<div class="hint"><span class="spinner"></span>Checking again…</div>' : '')
    + (result ? `<div class="hint">${resultLine(result)}</div>` : '')
    + (details.length ? `<ul class="health-list">${details.join('')}</ul>` : ''));
}

async function askRepair(): Promise<void> {
  const u = state.usb;
  const needsAdmin = u.drive?.readable === false || u.health?.fsErrors || u.health?.state === 'unreadable';
  const ok = await confirmDialog({
    title: 'Repair this USB?',
    body: needsAdmin
      ? 'The app will run Windows’ own disk repair (chkdsk) on this USB, then clean up leftovers and replace damaged songs. Windows will ask for permission — choose “Yes”. Keep the USB plugged in. Note: fixing the file system can lose parts of files that are already damaged; anything Windows saves is recovered as “Recovered song …”, and damaged songs from your History are downloaded again.'
      : 'The app will remove leftover temporary files, recover song fragments and re-download damaged songs. Your good songs are not touched.',
    ok: 'Repair',
    tone: 'primary',
  });
  if (!ok) return;
  if (state.player.kind === 'usb') stopPlayer();
  lastResult = null;
  const r = await run(() => api.repair(u.drive?.id));
  if (r) outcome(r.started, null, r, 'Could not start the repair.');
}

async function askFormat(): Promise<void> {
  const d = state.usb.drive;
  if (!d) return;
  const n = state.backup.length;
  const name = `${d.label || 'USB drive'} (${d.path.replace(/\\$/, '')}${d.totalBytes ? `, ${formatBytes(d.totalBytes)}` : ''})`;
  const ok = await confirmDialog({
    title: `Erase ${name}?`,
    body: `Formatting ERASES EVERYTHING on ${name} — including any files that are not in your History. `
      + 'Only do this if it is your music stick and Windows can’t repair it. '
      + `Afterwards the app puts ${n ? `all ${plural(n, 'song')}` : 'the songs'} from your History back on it automatically. `
      + 'If this drive came from a Mac or Linux computer or is encrypted, cancel — it isn’t broken.',
    ok: 'Erase & restore',
  });
  if (!ok) return;
  const r = await run(() => api.format(d.id));
  if (r) outcome(r.started, null, r, 'Could not start formatting.');
}

/** The outcome of an eject, repair or format (they run in the background). */
export function onUsbOperationResult(op: UsbOperation, res: RepairResult): void {
  if (op === 'eject') { if (res.success) toast(res.summary); else toastProblem(res.summary, res.incident); return; }
  lastResult = { text: res.summary, ok: res.success, at: Date.now(), incident: res.incident };
  needsFormatFor = op === 'repair' && res.needsFormat ? (state.usb.drive?.id ?? '') : '';
  renderHealth();
  if (res.cancelled) toast(res.summary);
  else if (res.success) toast(op === 'repair' ? 'USB repaired' : 'USB formatted');
  else toastProblem(res.summary, res.incident);
  if (op === 'format' && res.success && res.requeued) showView('queue');
}

/** Problems found while another screen is open: say so once per check. */
let notifiedKey = '';
function notifyProblems(): void {
  const u = state.usb;
  const h = u.health;
  if (!h || (h.state !== 'damaged' && h.state !== 'unreadable') || !u.drive || inMaintenance(u)) return;
  const key = `${u.drive.id}|${h.checkedAt}`;
  if (key !== notifiedKey && state.view !== 'library') toast('Problems found on your USB — open “On my USB” to repair it.', 'error');
  notifiedKey = key;
}

export function initHealth(): void {
  subscribe('usb', notifyProblems);
  onAction(el('health-notice'), action => {
    if (action === 'repair') void askRepair();
    else if (action === 'format') void askFormat();
    else if (action === 'free-space') freeUpSpace();
    else if (action === 'details') { expanded = !expanded; renderHealth(); }
    else if (action === 'dismiss-result') { lastResult = null; renderHealth(); }
  });
}
