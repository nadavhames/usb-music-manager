import { api } from './api';
import { el, esc, schedule, setAttr, setClass, setHidden, setHtml, setText } from './dom';
import { formatBytes, plural } from './format';
import { stopPlayer } from './player';
import { inMaintenance, isAttached, isReady, setUsb, state, subscribe } from './store';
import { outcome, run } from './ui';

// ============================================================
// Sidebar: the navigation badges and the USB panel at the bottom
// (which stick, how much room, "don't unplug", Safely remove).
// ============================================================

const ACTIVE = new Set(['pending', 'downloading', 'converting', 'waiting-usb', 'copying']);

const driveName = (d: { label: string; path: string }): string => d.label || `USB (${d.path.replace(/\\$/, '')})`;

function usbText(): { name: string; sub: string } {
  const u = state.usb;
  const d = u.drive;
  switch (u.phase) {
    case 'ejecting': return { name: 'Removing your USB…', sub: u.maintenanceStep ?? 'Please wait' };
    case 'repairing': return { name: 'Repairing your USB…', sub: 'Don’t unplug it' };
    case 'formatting': return { name: 'Formatting your USB…', sub: 'Don’t unplug it' };
    case 'unreadable': return { name: d?.label || 'USB', sub: 'Needs repair' };
    case 'ready':
      if (d) return { name: driveName(d), sub: d.readOnly ? 'Locked (write-protected)' : `${formatBytes(d.freeBytes)} free` };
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
  setHidden(el('eject-btn'), !(u.phase === 'ready' || u.phase === 'unreadable'));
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
  setHidden(el('settings-badge'), !broken.some(t => !/internet connection/i.test(t.error ?? '')));
}

export function renderSidebar(): void { renderUsbPanel(); renderBadges(); }

export function initSidebar(): void {
  subscribe('usb', () => schedule(renderUsbPanel));
  subscribe(['queue', 'tools'], () => schedule(renderBadges));

  el('drive-select').addEventListener('change', e => {
    const id = (e.target as HTMLSelectElement).value;
    void run(() => api.selectDrive(id)).then(s => { if (s) setUsb(s); });
  });
  const eject = el<HTMLButtonElement>('eject-btn');
  eject.addEventListener('click', async () => {
    if (state.player.kind === 'usb') stopPlayer();
    const r = await run(() => api.ejectUsb(state.usb.drive?.id), { button: eject });
    if (r) outcome(r.started, null, r, 'Couldn’t remove the USB safely.');
  });
}
