// ============================================================
// USB Music Manager — the window.
//
// Plain DOM, no framework. Each screen lives in views/; shared state and its
// change topics in store.ts; the minimal-redraw helpers in dom.ts and
// vlist.ts. See "UI principles" and "UI performance" in docs/ARCHITECTURE.md.
// ============================================================

import { api, connect } from './api';
import { initBanners, showClosePending, showRecovered, showUpdateAvailable } from './banners';
import { el } from './dom';
import { fillIcons } from './icons';
import { isView, renderCurrent, showView } from './nav';
import { initPlayer } from './player';
import { initReportChips } from './report';
import { initSetup } from './setup';
import { initSidebar, renderSidebar } from './sidebar';
import { loadPref, setQueue, setTools, setUsb, state } from './store';
import { toast } from './ui';
import { initHealth, onUsbOperationResult } from './views/health';
import { initLibrary, loadBackup } from './views/library';
import { initQueue, onProgress } from './views/queue';
import { initSearch } from './views/search';
import { applyTheme, initSettings, renderAbout } from './views/settings';

connect({
  queueUpdated: ({ items }) => setQueue(items),
  queueProgress: ({ id, progress, status, note }) => onProgress(id, progress, status, note),
  usbStatusChanged: ({ status }) => setUsb(status),
  toolsStatusChanged: ({ status }) => setTools(status),
  backupChanged: () => { if (state.backupLoaded) void loadBackup(); },
  updateAvailable: ({ version }) => showUpdateAvailable(version),
  notify: ({ msg, level }) => toast(msg, level),
  usbOperationResult: ({ op, result }) => onUsbOperationResult(op, result),
  closePending: ({ reason }) => showClosePending(reason),
});

function bindGlobalEvents(): void {
  document.querySelectorAll<HTMLElement>('.nav-item[data-view]').forEach(b => b.addEventListener('click', () => {
    const v = b.dataset['view'] ?? null;
    if (isView(v)) showView(v);
  }));

  // Any "Find music" button anywhere.
  document.addEventListener('click', e => {
    if ((e.target as Element).closest('[data-action="goto-search"]')) showView('search');
  });

  // Ctrl+F or "/" → search.
  document.addEventListener('keydown', e => {
    if (document.querySelector('dialog[open]')) return; // never switch screens behind a dialog
    const inField = (e.target as Element).matches('input, textarea, select');
    if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.key === '/' && !inField)) {
      e.preventDefault();
      if (state.view === 'search') { const i = el<HTMLInputElement>('search-input'); i.focus(); i.select(); }
      else showView('search');
    }
  });

  // Back from minimised: one fresh render of what is on screen (progress
  // ticks and renders were skipped while hidden).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { renderCurrent(); renderSidebar(); }
  });

  // Back online: retry a failed tool setup and paused downloads right away.
  window.addEventListener('online', () => {
    if (state.tools?.tools.some(t => t.status === 'error')) void api.checkTools().catch(() => {});
    void api.resumeDownloads().catch(() => {});
  });
}

/** The player needs the local server's port and token: keep asking until the main process answers. */
async function loadSettings(attempt = 0): Promise<void> {
  try {
    const s = await api.getSettings();
    state.settings = s;
    state.theme = s.theme;
    applyTheme();
    renderAbout();
    if (s.recoveredFiles.length) showRecovered();
  } catch {
    if (attempt < 20) setTimeout(() => void loadSettings(attempt + 1), 500);
  }
}

function boot(): void {
  fillIcons();
  applyTheme();
  initBanners();
  initSetup();
  initSidebar();
  initPlayer();
  initReportChips();
  initHealth();
  initLibrary();
  initSearch();
  initQueue();
  initSettings();
  bindGlobalEvents();

  // First launch opens where the user's goal is: finding music. Settings is never
  // reopened, and the old History screen ('backup') is now part of "My songs".
  const last = loadPref('lastView');
  showView(last === 'settings' || last === 'backup' ? 'library' : isView(last) ? last : 'search');
  renderSidebar();

  // Render now, load in parallel; pushes fill in anything that fails here.
  void loadSettings();
  api.getUsbStatus().then(setUsb).catch(() => {});
  api.getQueue().then(setQueue).catch(() => {});
  api.getTools().then(setTools).catch(() => {});
  void loadBackup(); // small; lets search results say "On your USB"
}

boot();
