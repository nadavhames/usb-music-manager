import { api } from './api';
import { el, schedule, setAttr, setClass, setHidden, setHtml, setStyle, setText } from './dom';
import { icon } from './icons';
import { retrySetup, setupPercent, setupScreenShown } from './setup';
import { state, subscribe } from './store';
import { confirmDialog, run, setBusy, toast } from './ui';

// ============================================================
// Banners across the top of the window. Each appears only while its
// situation exists: setting a tool up again, an app update, closing during a
// copy, data restored from a backup copy.
// ============================================================

/**
 * The small banner: a tool is (re)installed after the first run, e.g. because
 * antivirus removed it. The very first setup has its own screen (setup.ts).
 */
function renderSetupBanner(): void {
  const t = state.tools;
  if (!t) return;
  const banner = el('setup-banner');
  if (setupScreenShown()) { setHidden(banner, true); return; }
  const installing = t.tools.some(x => x.status === 'installing');
  const broken = t.tools.find(x => x.status === 'error');
  if (installing) {
    const overall = setupPercent(t);
    setClass(banner, 'notice banner info');
    setText(el('setup-text'), `Getting the downloader ready… ${overall}%. Songs you add wait until it’s done.`);
    setStyle(el('setup-bar'), '--p', String(overall / 100));
  } else if (broken && !t.ready) {
    setClass(banner, 'notice banner warn');
    setText(el('setup-text'), `${broken.error ?? 'Couldn’t finish setting up the downloader.'}${broken.incident ? ` (code ${broken.incident})` : ''}`);
  }
  setHidden(banner, !installing && !(broken && !t.ready));
  setHtml(el('setup-icon'), installing ? '<span class="spinner"></span>' : icon.alert);
  setHidden(el('setup-progress'), !installing);
  setHidden(el('setup-retry-btn'), installing);
}

export function showUpdateAvailable(version: string): void {
  setText(el('update-banner-text'), `A new version (${version}) of USB Music Manager is ready.`);
  setHidden(el('update-banner'), false);
}

/** What the app is waiting for before it closes (the "Close now?" question depends on it). */
let closeReason: 'copy' | 'repair' | 'format' = 'copy';

export function showClosePending(reason: 'copy' | 'repair' | 'format'): void {
  closeReason = reason;
  setText(el('close-text'), reason === 'copy'
    ? 'Finishing the song being copied to your USB. The app closes by itself in a moment.'
    : `Your USB is still being ${reason === 'repair' ? 'repaired' : 'formatted'}. The app closes when it’s done.`);
  setHidden(el('close-banner'), false);
}

export function showRecovered(): void {
  setText(el('recovered-text'), 'Some app data was damaged, probably by a crash or power cut. It was restored from an automatic backup copy.');
  setHidden(el('recovered-banner'), false);
}

export function initBanners(): void {
  subscribe('tools', () => schedule(renderSetupBanner));

  const install = el<HTMLButtonElement>('update-install-btn');
  install.addEventListener('click', async () => {
    const idle = install.innerHTML;
    setBusy(install, 'Downloading…');
    // On success the app restarts; only a failure gives the button back.
    const r = await run(() => api.applyUpdate());
    if (!r?.success) {
      if (r) toast(r.error ?? 'The update didn’t work.', 'error');
      install.disabled = false;
      setAttr(install, 'aria-busy', null);
      setHtml(install, idle);
    }
  });
  el('update-dismiss-btn').addEventListener('click', () => setHidden(el('update-banner'), true));
  el('recovered-dismiss-btn').addEventListener('click', () => setHidden(el('recovered-banner'), true));
  const retry = el<HTMLButtonElement>('setup-retry-btn');
  retry.addEventListener('click', () => void retrySetup(retry, 'Trying again…'));

  el('close-now-btn').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Close now?',
      body: closeReason === 'copy'
        ? 'The song being copied is left unfinished on your USB. It’s cleaned up and copied again next time.'
        // Windows runs these itself and finishes them after the app closes (stopping
        // one halfway is what leaves a USB unusable), so say what happens next.
        : closeReason === 'repair'
          ? 'Windows finishes repairing your USB by itself. Leave it plugged in for a few more minutes. Next time you open the app, it checks the USB again.'
          : 'Windows finishes formatting your USB by itself. Leave it plugged in for a few more minutes. Next time you open the app, “My songs” offers to put your songs back on it.',
      ok: 'Close now',
      cancel: 'Keep waiting',
    });
    if (ok) void run(() => api.closeNow());
  });
}
