import { api } from './api';
import { el, schedule, setAttr, setClass, setHidden, setHtml, setStyle, setText } from './dom';
import { icon } from './icons';
import { state, subscribe } from './store';
import { confirmDialog, run, setBusy, toast } from './ui';

// ============================================================
// Banners across the top of the window. Each appears only while its
// situation exists: first-time setup, an app update, closing during a
// copy, data restored from a backup copy.
// ============================================================

/** One overall number for first-time setup, weighted by download size. */
const SETUP_WEIGHT: Record<string, number> = { ytdlp: 0.15, ffmpeg: 0.6, node: 0.25 };

function renderSetupBanner(): void {
  const t = state.tools;
  if (!t) return;
  const banner = el('setup-banner');
  const installing = t.tools.some(x => x.status === 'installing');
  const broken = t.tools.find(x => x.status === 'error');
  if (installing) {
    const overall = Math.round(t.tools.reduce((sum, x) => sum + (SETUP_WEIGHT[x.name] ?? 0)
      * (x.status === 'ready' || x.status === 'updating' ? 100 : x.status === 'installing' ? (x.progress ?? 0) : 0), 0));
    setClass(banner, 'notice banner info');
    setText(el('setup-text'), `Getting ready for first use… ${overall}%. This only happens once.`);
    setStyle(el('setup-bar'), '--p', String(overall / 100));
  } else if (broken && !t.ready) {
    setClass(banner, 'notice banner warn');
    setText(el('setup-text'), `Couldn’t finish setting up. ${broken.error ?? 'Something went wrong.'}${broken.incident ? ` (code ${broken.incident})` : ''}`);
  }
  setHidden(banner, !installing && !(broken && !t.ready));
  setHtml(el('setup-icon'), installing ? '<span class="spinner"></span>' : icon.alert);
  setHidden(el('setup-progress'), !installing);
  setHidden(el('setup-retry-btn'), installing);
}

/** Retry first-time setup / check the downloader for updates. */
export function retrySetup(button?: HTMLButtonElement, label?: string): Promise<unknown> {
  return run(() => api.checkTools(), { button, label, holdMs: 3000 });
}

export function showUpdateAvailable(version: string): void {
  setText(el('update-banner-text'), `A new version (${version}) of USB Music Manager is ready.`);
  setHidden(el('update-banner'), false);
}

export function showClosePending(reason: 'copy' | 'repair' | 'format'): void {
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
    const copying = state.usb.activity === 'copy';
    const ok = await confirmDialog({
      title: 'Close now?',
      body: copying
        ? 'The song being copied is left unfinished on your USB. It’s cleaned up and copied again next time.'
        : 'The repair stops partway. You can run it again later.',
      ok: 'Close now',
      cancel: 'Keep waiting',
    });
    if (ok) void run(() => api.closeNow());
  });
}
