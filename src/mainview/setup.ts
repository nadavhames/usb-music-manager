import type { ToolName, ToolsStatus } from '../shared/types';
import { api } from './api';
import { el, schedule, setAttr, setHidden, setHtml, setStyle, setText } from './dom';
import { showView } from './nav';
import { openReportDialog } from './report';
import { loadPref, savePref, state, subscribe } from './store';
import { codeChip, run } from './ui';

// ============================================================
// First run on this PC: the tools (yt-dlp, ffmpeg, Node.js, 100+ MB) are
// installed while a calm full-window screen shows one overall progress bar.
// Nothing behind it can be used until it's done (it's `inert`), so nobody
// searches or adds songs that then silently wait. When everything is ready it
// fades out and the app opens on "Find music".
//
// Later installs (an update, or a tool that antivirus removed) keep the small
// banner at the top instead (banners.ts): the app stays usable then.
// ============================================================

/** One overall number for setting up the tools, weighted by download size. */
const SETUP_WEIGHT: Record<ToolName, number> = { ytdlp: 0.15, ffmpeg: 0.6, node: 0.25 };

/** How far setting up the tools is, 0–100 (ready tools count as done). */
export function setupPercent(t: ToolsStatus): number {
  return Math.round(t.tools.reduce((sum, x) => sum + (SETUP_WEIGHT[x.name] ?? 0)
    * (x.status === 'ready' || x.status === 'updating' ? 100 : x.status === 'installing' ? (x.progress ?? 0) : 0), 0));
}

/** Retry setting up the tools now / check the downloader for updates. */
export function retrySetup(button?: HTMLButtonElement, label?: string): Promise<unknown> {
  return run(() => api.checkTools(), { button, label, holdMs: 3000 });
}

/** What's happening, in plain words (tool names stay out of sight). */
const STEP: Record<ToolName, string> = {
  ytdlp: 'Downloading the YouTube downloader…',
  ffmpeg: 'Downloading the MP3 converter…',
  node: 'Downloading a helper for YouTube…',
};

/** Everything behind the screen, made `inert` while it's up (the "closing" banner and dialogs stay usable). */
const BEHIND = ['app', 'player-bar', 'update-banner', 'setup-banner', 'recovered-banner'];
const DONE_PREF = 'setupDone';
const FADE_MS = 300;

/** 'unknown' until the first tools status arrives; then the screen is up ('screen', 'leaving') or never shown ('off'). */
let mode: 'unknown' | 'screen' | 'leaving' | 'off' = 'unknown';
let wasError = false;

/** The setup screen is up (the small setup banner stays hidden meanwhile). */
export const setupScreenShown = (): boolean => mode === 'screen';

/**
 * First run means the tools have never been ready on this PC: not remembered
 * as done, and no tool reports a version (a version comes from an install
 * that worked, so a reinstall after antivirus removed one isn't a first run).
 */
function isFirstRun(t: ToolsStatus): boolean {
  return loadPref(DONE_PREF) !== '1' && !t.ready && !t.tools.some(x => !!x.version);
}

function setBehindInert(on: boolean): void {
  for (const id of BEHIND) setAttr(el(id), 'inert', on ? '' : null);
}

function show(): void {
  mode = 'screen';
  setHidden(el('setup-screen'), false);
  setBehindInert(true);
  showView('search'); // what opens when it's done (and what shows through the fade)
}

function finish(): void {
  mode = 'leaving';
  setBehindInert(false);
  showView('search'); // also puts the cursor in the search box
  const screen = el('setup-screen');
  screen.classList.add('leaving'); // opacity only
  setTimeout(() => { setHidden(screen, true); mode = 'off'; }, FADE_MS);
}

/** The tools' own error text (worded without naming a button: each screen offers its own). */
const errorText = (s: string | undefined): string => s ?? 'Something went wrong. The app tries again by itself.';

function render(): void {
  const t = state.tools;
  if (!t || mode !== 'screen') return;
  if (t.ready) { finish(); return; }
  const installing = t.tools.find(x => x.status === 'installing');
  const broken = installing ? undefined : t.tools.find(x => x.status === 'error');

  setText(el('setup-title'), !broken ? 'Getting ready' : broken.offline ? 'No internet connection' : 'Couldn’t finish getting ready');
  setText(el('setup-lead'), !broken ? 'This happens once and takes a minute or two. Keep the internet connected.'
    : broken.offline ? 'The app needs the internet to finish getting ready. It carries on by itself when you’re back online.'
    : errorText(broken.error));
  setHtml(el('setup-code'), broken && !broken.offline ? codeChip(broken.incident) : '');

  setHidden(el('setup-screen-progress'), !!broken);
  const pct = setupPercent(t);
  setStyle(el('setup-screen-bar'), '--p', String(pct / 100));
  setAttr(el('setup-screen-track'), 'aria-valuenow', String(pct));
  setText(el('setup-percent'), `${pct}%`);
  setText(el('setup-step'), installing ? STEP[installing.name] : 'Starting…');

  setHidden(el('setup-actions'), !broken);
  // Keyboard and screen-reader users land on the way out of the problem.
  if (broken && !wasError) el('setup-try-btn').focus();
  wasError = !!broken;
}

export function initSetup(): void {
  subscribe('tools', () => {
    const t = state.tools;
    if (!t) return;
    if (t.ready) savePref(DONE_PREF, '1');
    if (mode === 'unknown') { if (isFirstRun(t)) show(); else mode = 'off'; }
    if (mode === 'screen') schedule(render);
  });
  const retry = el<HTMLButtonElement>('setup-try-btn');
  retry.addEventListener('click', () => void retrySetup(retry, 'Trying again…'));
  el('setup-report-btn').addEventListener('click', openReportDialog);
}
