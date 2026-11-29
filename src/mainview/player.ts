import type { Song } from '../shared/types';
import { addSongs } from './add';
import { api } from './api';
import { el, schedule, setAttr, setDisabled, setHidden, setText } from './dom';
import { errMsg } from './format';
import { ADD_LABELS, addState } from './lookups';
import { songArtist, songTitle } from './songs';
import { publish, state, subscribe } from './store';
import { setLabel, toast, toastProblem } from './ui';

// ============================================================
// One player bar for both USB songs and YouTube previews, so two things can
// never play at once. Songs stream from the main process's 127.0.0.1 server.
// ============================================================

const audio = (): HTMLAudioElement => el<HTMLAudioElement>('player');

/** Bumped whenever what should play changes; a preview that resolves late is then ignored. */
let seq = 0;
/** The current preview already got a fresh stream once after an error. */
let retried = false;
/** "My songs" playback continues with the next song in the list's current order. */
let nextSong: (relPath: string) => Song | undefined = () => undefined;
export function setNextSong(fn: (relPath: string) => Song | undefined): void { nextSong = fn; }

export const isPlaying = (kind: 'usb' | 'preview', key: string): boolean => state.player.kind === kind && state.player.key === key;
export const isPaused = (): boolean => audio().paused;

function serverUrl(path: string): string | null {
  const s = state.settings;
  return s ? `http://127.0.0.1:${s.fileServerPort}/${s.fileServerToken}/${path}` : null;
}

/** Stop and release the file/stream (an open USB file blocks "Safely remove"). */
function release(): void {
  const a = audio();
  a.pause();
  a.removeAttribute('src');
  a.load();
}

function start(src: string, resumeAt = 0): void {
  const a = audio();
  a.src = src;
  if (resumeAt) a.currentTime = resumeAt;
  // Only the autoplay policy needs the user's help; an aborted play (another
  // song was clicked) or a broken file is handled elsewhere.
  a.play().catch((e: unknown) => { if (e instanceof DOMException && e.name === 'NotAllowedError') toast('Press play on the bar below to start.'); });
}

function show(label: string): void {
  setHidden(el('player-bar'), false);
  setText(el('player-label'), label);
  const { title, artist } = state.player;
  setText(el('player-title'), title);
  setText(el('player-artist'), artist ? ` · ${artist}` : '');
  setAttr(el('player-now'), 'title', artist ? `${title} · ${artist}` : title);
  renderAddButton();
  publish('player');
}

export function playUsb(song: Song): void {
  const url = serverUrl(encodeURIComponent(song.relPath));
  if (!url) { toast('The app is still starting. Try again in a moment.', 'error'); return; }
  release();
  seq++;
  // The same title and artist as the song's row in "My songs".
  state.player = { kind: 'usb', key: song.relPath, title: songTitle(song), artist: songArtist(song), thumb: '', driveId: state.usb.drive?.id ?? '', failed: false };
  show('Playing from USB');
  start(url);
}

export async function playPreview(url: string, title: string, thumb: string, resumeAt = 0): Promise<void> {
  release();
  const mine = ++seq;
  retried = resumeAt > 0;
  state.player = { kind: 'preview', key: url, title, artist: '', thumb, driveId: '', failed: false };
  show('Preview · loading…');
  try {
    const res = await api.previewUrl(url);
    if (mine !== seq) return; // the user moved on
    const src = res.path ? serverUrl(res.path) : null;
    if (src) { setText(el('player-label'), 'Preview'); start(src, resumeAt); return; }
    if (res.errorCode === 'cancelled') return;
    state.player.failed = res.errorCode !== 'tools-not-ready'; // don't offer to add a broken video
    setText(el('player-label'), 'Preview unavailable');
    renderAddButton();
    toastProblem(res.error ?? 'Preview unavailable', res.incident);
  } catch (e) {
    if (mine !== seq) return;
    setText(el('player-label'), 'Preview failed');
    toast(errMsg(e), 'error');
  }
}

export function stopPlayer(): void {
  release();
  seq++;
  state.player = { kind: null, key: '', title: '', artist: '', thumb: '', driveId: '', failed: false };
  setHidden(el('player-bar'), true);
  publish('player');
}

/** Clicking the playing song pauses or resumes it. */
export function togglePause(): void {
  const a = audio();
  if (a.paused) void a.play().catch(() => { /* the error event reports it */ }); else a.pause();
}

/** The bar's "Add to USB" mirrors the previewed song's state. */
function renderAddButton(): void {
  const btn = el<HTMLButtonElement>('player-add-btn');
  const p = state.player;
  const offer = p.kind === 'preview' && !p.failed;
  setHidden(btn, !offer);
  if (!offer) return;
  const st = addState(p.key);
  setDisabled(btn, st !== 'none');
  setLabel(btn, ADD_LABELS[st], st === 'none' ? 'download' : 'check');
}

export function initPlayer(): void {
  const a = audio();
  el('player-close').addEventListener('click', stopPlayer);
  const add = el<HTMLButtonElement>('player-add-btn');
  add.addEventListener('click', () => {
    const p = state.player;
    if (p.kind === 'preview') void addSongs([{ url: p.key, title: p.title, thumbnail: p.thumb }], add).then(() => schedule(renderAddButton));
  });
  a.addEventListener('ended', () => {
    if (state.player.kind !== 'usb') return;
    const next = nextSong(state.player.key);
    if (next) playUsb(next); else stopPlayer();
  });
  a.addEventListener('play', () => publish('player'));
  a.addEventListener('pause', () => publish('player'));
  a.addEventListener('error', () => {
    const p = state.player;
    if (!p.kind || !a.getAttribute('src')) return;
    if (p.kind === 'preview' && !retried) {
      // The stream may have expired or been refused: get a fresh one and resume.
      void playPreview(p.key, p.title, p.thumb, Math.max(a.currentTime, 0.01));
      return;
    }
    toast(p.kind === 'preview' ? 'This preview can’t be played.' : 'Couldn’t play this file.', 'error');
  });

  // The stick this song plays from went away or another one was chosen: the
  // path would now point at a different stick.
  subscribe('usb', () => {
    const p = state.player;
    if (p.kind === 'usb' && (state.usb.phase !== 'ready' || state.usb.drive?.id !== p.driveId)) stopPlayer();
  });
  subscribe(['queue', 'backup', 'usb'], () => schedule(renderAddButton));
}
