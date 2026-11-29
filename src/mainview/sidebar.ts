import type { QueueStatus } from '../shared/types';
import { api } from './api';
import { el, esc, schedule, setAttr, setClass, setHidden, setHtml, setText } from './dom';
import { plural } from './format';
import { stopPlayer } from './player';
import { inMaintenance, isAttached, isReady, setUsb, state, subscribe } from './store';
import { outcome, run } from './ui';

// ============================================================
// Sidebar: the navigation badges and the USB panel at the bottom (which
// stick and its status, "don't unplug", Safely remove). How much room is
// left is shown in one place only: the space card on "My songs".
// ============================================================

const ACTIVE = new Set<QueueStatus>(['pending', 'downloading', 'converting', 'waiting-usb', 'copying']);

// ── The "done" moment: everything queued is on the USB ──
//
// Derived from the queue: a song that turned "complete" since the last
// queue update was copied in this run. When every song of the run is on the
// USB (none pending, downloading, converting, copying or waiting for the USB,
// e.g. because it's full or locked, and none of this run's songs still
// failed), Safely remove is highlighted once. Adding songs starts a new run;
// ejecting, unplugging or switching to another USB ends it. A song that
// failed stops counting against the run once it's retried or removed. (When
// the window isn't in front, the main process shows a Windows notification
// for the same moment.)

let lastStatus: Map<string, QueueStatus> | null = null;
let copiedThisRun = false;
/** Songs that failed in this run and are still failed: "All songs copied" would be untrue. */
const failedThisRun = new Set<string>();
/** The USB the run is copying to (set while one is ready). */
let runDrive: string | undefined;

function endRun(): void { copiedThisRun = false; failedThisRun.clear(); }

function trackCopies(): void {
  const now = new Map<string, QueueStatus>();
  for (const i of state.queue) {
    now.set(i.id, i.status);
    if (i.status !== 'error') failedThisRun.delete(i.id); // retried (or done after all)
    if (!lastStatus) continue; // the queue as it was at start-up isn't "this run"
    const was = lastStatus.get(i.id);
    if (was === undefined && ACTIVE.has(i.status)) endRun(); // new songs: a new run
    else if (i.status === 'complete' && was !== undefined && was !== 'complete') copiedThisRun = true;
    else if (i.status === 'error' && was !== undefined && was !== 'error') failedThisRun.add(i.id);
  }
  for (const id of failedThisRun) if (!now.has(id)) failedThisRun.delete(id); // removed from the list
  lastStatus = now;
}

function allCopied(): boolean {
  const u = state.usb;
  if (!copiedThisRun || failedThisRun.size || !isReady(u) || u.activity === 'copy') return false;
  return !state.queue.some(i => ACTIVE.has(i.status));
}

/** Eject is on its way for this USB: a second click must not start another one. */
let ejectingDrive: string | undefined;

function trackUsb(): void {
  const u = state.usb;
  const ready = isReady(u) ? u.drive?.id : undefined;
  // Ejected, unplugged, or another USB: whatever was copied isn't news any more.
  // Other pushes (free space, a scan, a repair) don't end the run, nor do
  // pushes while no USB was there to begin with.
  if (runDrive !== undefined && ready !== runDrive && (u.phase === 'absent' || u.phase === 'ejecting' || ready !== undefined)) endRun();
  if (ready !== undefined || u.phase === 'absent' || u.phase === 'ejecting') runDrive = ready;
  if (u.phase !== 'ready' || u.drive?.id !== ejectingDrive) ejectingDrive = undefined;
}

const driveName = (d: { label: string; path: string }): string => d.label || `USB (${d.path.replace(/\\$/, '')})`;

function usbText(): { name: string; sub: string } {
  const u = state.usb;
  const d = u.drive;
  switch (u.phase) {
    case 'ejecting': return { name: 'Removing your USB…', sub: u.maintenanceStep ?? 'Please wait' };
    case 'repairing': return { name: 'Repairing your USB…', sub: 'Don’t unplug it' };
    case 'formatting': return { name: 'Formatting your USB…', sub: 'Don’t unplug it' };
    case 'unreadable': return { name: d?.label || 'USB', sub: d?.foreign ? 'Unknown format' : 'Needs repair' };
    case 'ready':
      if (d) {
        return { name: driveName(d), sub: d.readOnly ? 'Locked (write-protected)'
          : u.health?.state === 'damaged' ? 'Needs repair'
          : u.isFull ? 'Full'
          : u.activity === 'scan' ? 'Reading…'
          : 'Ready' };
      }
      break;
    case 'absent':
      if (u.ejectedLabel) return { name: 'Safe to unplug', sub: `You can unplug ${u.ejectedLabel} now.` };
  }
  return { name: 'No USB plugged in', sub: 'Plug in your USB' };
}

function renderUsbPanel(): void {
  const u = state.usb;
  const unhealthy = u.phase === 'unreadable' || (isReady(u) && (u.health?.state === 'damaged' || !!u.drive?.readOnly));
  const writing = u.activity === 'copy' || u.activity === 'delete' || u.phase === 'repairing' || u.phase === 'formatting';
  setClass(el('usb-indicator'), `usb-indicator ${unhealthy ? 'warn' : writing ? 'busy' : isAttached(u) ? 'connected' : 'disconnected'}`);

  const { name, sub } = usbText();
  setText(el('usb-name'), name);
  setText(el('usb-sub'), sub);

  // With several sticks the picker takes the name's place.
  const sel = el<HTMLSelectElement>('drive-select');
  const picker = u.drives.length >= 2 && !inMaintenance(u);
  setHidden(sel, !picker);
  setHidden(el('usb-name'), picker);
  if (picker) {
    // Rewritten only when the sticks change (rewriting it while the list is
    // open would close it).
    setHtml(sel, u.drives.map(d => `<option value="${esc(d.id)}">${esc(driveName(d))}${d.label ? ` (${esc(d.path.replace(/\\$/, ''))})` : ''}</option>`).join(''));
    const want = u.drive?.id ?? '';
    if (want && sel.value !== want) sel.value = want;
  }

  setHidden(el('usb-busy'), !writing);
  setText(el('usb-busy-text'), u.phase === 'repairing' ? 'Repairing · don’t unplug'
    : u.phase === 'formatting' ? 'Formatting · don’t unplug' : 'Copying · don’t unplug');
  const done = !writing && allCopied();
  setHidden(el('usb-done'), !done);
  const eject = el('eject-btn');
  setHidden(eject, !(u.phase === 'ready' || u.phase === 'unreadable'));
  setClass(eject, `btn ${done ? 'btn-primary' : 'btn-secondary'} usb-eject`);
}

function renderBadges(): void {
  // Downloads: how many are in progress, or "!" when only failures are left.
  let active = 0, failed = 0;
  for (const i of state.queue) { if (ACTIVE.has(i.status)) active++; else if (i.status === 'error') failed++; }
  const q = el('queue-badge');
  const warn = active === 0 && failed > 0;
  setText(q, warn ? '!' : String(active));
  setClass(q, warn ? 'badge warn' : 'badge');
  setHidden(q, active === 0 && !warn);
  setAttr(q, 'title', warn ? `${plural(failed, 'download')} failed` : `${active} in progress`);

  // Settings: only when the user must act there (a network problem fixes itself).
  const broken = state.tools?.tools.filter(t => t.status === 'error') ?? [];
  setHidden(el('settings-badge'), !broken.some(t => !t.offline));
}

export function renderSidebar(): void { renderUsbPanel(); renderBadges(); }

export function initSidebar(): void {
  subscribe('usb', () => { trackUsb(); schedule(renderUsbPanel); });
  subscribe('queue', () => { trackCopies(); schedule(renderUsbPanel); });
  subscribe(['queue', 'tools'], () => schedule(renderBadges));

  el('drive-select').addEventListener('change', e => {
    const id = (e.target as HTMLSelectElement).value;
    void run(() => api.selectDrive(id)).then(s => { if (s) setUsb(s); });
  });
  const eject = el<HTMLButtonElement>('eject-btn');
  eject.addEventListener('click', async () => {
    const id = state.usb.drive?.id;
    if (id !== undefined && id === ejectingDrive) return; // already on its way (double click)
    if (state.player.kind === 'usb') stopPlayer();
    ejectingDrive = id;
    // Disabled until the push that says "removing" hides it; the hold covers a slow push.
    const r = await run(() => api.ejectUsb(id), { button: eject, holdMs: 3000 });
    if (!r?.started) ejectingDrive = undefined;
    if (r) outcome(r.started, null, r, 'Couldn’t remove the USB safely.');
  });
}
