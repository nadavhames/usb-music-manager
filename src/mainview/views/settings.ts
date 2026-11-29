import type { SoundOptions, Theme, ToolState } from '../../shared/types';
import { api } from '../api';
import { el, esc, setAttr, setClass, setHidden, setHtml, setText } from '../dom';
import { ago, plural } from '../format';
import { defineView, whenShown } from '../nav';
import { askEmailReport, askGithubReport, copyReport, saveReport } from '../report';
import { state, subscribe } from '../store';
import { outcome, pill, run } from '../ui';
import { retrySetup } from '../banners';

// ============================================================
// "Settings": theme, the downloader (one plain line; versions behind
// "Details"), History backup, problem reports, app version and updates.
// ============================================================

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

export function applyTheme(): void {
  const resolved = state.theme === 'system' ? (darkQuery.matches ? 'dark' : 'light') : state.theme;
  setAttr(document.documentElement, 'data-theme', resolved);
  document.querySelectorAll<HTMLElement>('[data-theme-btn]').forEach(b => {
    const on = b.dataset['themeBtn'] === state.theme;
    b.classList.toggle('active', on);
    setAttr(b, 'aria-pressed', String(on));
  });
}

const withCode = (t: ToolState): string => `${t.error ?? 'Something needs attention'}${t.incident ? ` (code ${t.incident})` : ''}`;

function toolPill(t: ToolState): string {
  switch (t.status) {
    case 'updating': return pill('Checking for updates…', 'info');
    case 'ready': return pill('Up to date', 'ok', 'check');
    case 'installing': return pill(`Installing… ${t.progress ?? 0}%`, 'info');
    case 'error': return pill('Problem', 'bad', 'alert');
    case 'missing': return pill('Not installed', 'warn');
  }
}

function renderTools(): void {
  const t = state.tools;
  if (!t) return;
  const broken = t.tools.find(x => x.status === 'error');
  const busy = t.tools.find(x => x.status === 'installing' || x.status === 'updating');
  const lastCheck = Math.min(...t.tools.map(x => x.checkedAt ?? Date.now()));
  const summary = el('tools-summary');
  setClass(summary, broken ? 'tone-bad' : '');
  setText(summary, broken ? withCode(broken)
    : busy ? (busy.status === 'installing' ? `Setting up… ${busy.progress ?? 0}%` : 'Checking for updates…')
    : t.ready ? `Ready and up to date · checked ${ago(lastCheck)}` : 'Getting ready…');

  setHtml(el('tools-list'), t.tools.map(x => {
    const meta = x.status === 'error' ? esc(x.error) : [
      x.version ? `Version ${esc(x.version)}` : '',
      x.channel === 'nightly' ? 'nightly build (temporary: YouTube broke the stable one; it switches back at the next stable release)' : '',
      x.source === 'system' ? 'system copy' : x.checkedAt ? `checked ${ago(x.checkedAt)}` : '',
    ].filter(Boolean).join(' · ');
    return `<div class="tool-row"><div class="row-body"><div class="row-title">${esc(x.label)}</div><div class="row-meta">${meta}</div></div>${toolPill(x)}</div>`;
  }).join(''));
}

/** The parts that depend on the settings the main process sent. */
export function renderAbout(): void {
  setText(el('app-version'), state.settings?.appVersion ?? '–');
  setHidden(el('email-report-btn'), !state.settings?.support?.email);
  renderSound();
}

const SOUND_DEFAULTS: SoundOptions = { evenVolume: true, skipNonMusic: true };
const sound = (): SoundOptions => ({ ...SOUND_DEFAULTS, ...state.settings?.sound });

function renderSound(): void {
  const s = sound();
  document.querySelectorAll<HTMLButtonElement>('[data-sound]').forEach(b => {
    setAttr(b, 'aria-checked', String(s[b.dataset['sound'] as keyof SoundOptions]));
  });
}

function render(): void {
  applyTheme();
  renderTools();
  renderAbout();
}

export function initSettings(): void {
  defineView('settings', { render });
  darkQuery.addEventListener('change', applyTheme);
  subscribe('tools', whenShown('settings', renderTools));

  document.querySelectorAll<HTMLButtonElement>('[data-theme-btn]').forEach(btn => btn.addEventListener('click', () => {
    state.theme = btn.dataset['themeBtn'] as Theme;
    applyTheme();
    api.setTheme(state.theme).catch(() => { /* cosmetic: the next launch uses the system theme */ });
  }));

  document.querySelectorAll<HTMLButtonElement>('[data-sound]').forEach(btn => btn.addEventListener('click', async () => {
    const key = btn.dataset['sound'] as keyof SoundOptions;
    const want = !sound()[key];
    setAttr(btn, 'aria-checked', String(want)); // instant feedback
    const saved = await run(() => api.setSound({ [key]: want }), { button: btn });
    if (state.settings) state.settings.sound = saved ?? sound(); // failed → show what is really in effect
    renderSound();
  }));

  const detailsBtn = el('tools-details-btn');
  detailsBtn.addEventListener('click', () => {
    const list = el('tools-list');
    setHidden(list, !list.hidden);
    setText(detailsBtn, list.hidden ? 'Details' : 'Hide details');
    setAttr(detailsBtn, 'aria-expanded', String(!list.hidden));
  });
  const checkBtn = el<HTMLButtonElement>('check-updates-btn');
  checkBtn.addEventListener('click', () => void retrySetup(checkBtn, 'Checking…'));

  el('export-history-btn').addEventListener('click', async () => {
    const r = await run(() => api.exportHistory(), { button: el<HTMLButtonElement>('export-history-btn') });
    if (r) outcome(!!r.path, 'History saved to your Documents folder', r, 'Couldn’t save your History.');
  });
  el('import-history-btn').addEventListener('click', async () => {
    const r = await run(() => api.importHistory(), { button: el<HTMLButtonElement>('import-history-btn') });
    if (r) outcome(!r.error, r.added ? `Added ${plural(r.added, 'song')} to your History` : 'Nothing new in that file', r, 'Couldn’t read that file.');
  });
  el('open-logs-btn').addEventListener('click', () => void run(() => api.openLogsFolder()));
  const appUpdate = el<HTMLButtonElement>('check-app-update-btn');
  appUpdate.addEventListener('click', async () => {
    const r = await run(() => api.checkAppUpdate(), { button: appUpdate, label: 'Checking…' });
    if (r) outcome(!r.error, r.available ? `Version ${r.version ?? ''} is available. See the message at the top.` : 'You have the latest version', r, 'Couldn’t check for updates.');
  });

  el('copy-report-btn').addEventListener('click', () => void copyReport());
  el('email-report-btn').addEventListener('click', () => void askEmailReport());
  el('save-report-btn').addEventListener('click', () => void saveReport());
  el('github-report-btn').addEventListener('click', () => void askGithubReport());
}

