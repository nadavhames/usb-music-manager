import { el, esc, setClass, setText } from './dom';
import { errMsg } from './format';

// ============================================================
// Shared building blocks: toasts, problem codes, the confirm dialog,
// busy buttons, empty states, thumbnails and filter boxes.
// ============================================================

// ── Toasts ──

const MAX_TOASTS = 3;
const toastTimers = new WeakMap<HTMLElement, number>();

export function toast(msg: string, type: 'info' | 'error' = 'info'): void {
  const host = el('toasts');
  const ms = type === 'error' ? 6000 : 3000;
  // The same message again (e.g. a repeated failure) restarts its timer instead of stacking.
  let t = Array.from(host.children as HTMLCollectionOf<HTMLElement>).find(c => c.textContent === msg && !c.classList.contains('leaving'));
  if (!t) {
    t = document.createElement('div');
    setClass(t, type === 'error' ? 'toast error' : 'toast');
    if (type === 'error') t.setAttribute('role', 'alert');
    setText(t, msg);
    host.appendChild(t);
    while (host.children.length > MAX_TOASTS) host.firstElementChild!.remove();
    const shown = t;
    requestAnimationFrame(() => shown.classList.add('show'));
  }
  const node = t;
  clearTimeout(toastTimers.get(node));
  toastTimers.set(node, window.setTimeout(() => {
    node.classList.add('leaving');
    node.classList.remove('show');
    setTimeout(() => node.remove(), 250);
  }, ms));
}

/** An error toast with its problem code (toasts can't be clicked, so the code is plain text). */
export function toastProblem(msg: string, code?: string): void {
  toast(code ? `${msg} (code ${code})` : msg, 'error');
}

/** Show how an action went: `okMsg` (if any) when it worked, its error and problem code when not. */
export function outcome(ok: boolean, okMsg: string | null, r: { error?: string; incident?: string }, fallback: string): void {
  if (ok) { if (okMsg) toast(okMsg); }
  else toastProblem(r.error ?? fallback, r.incident);
}

/**
 * A problem code someone can read out over the phone ("D22-7KQ4").
 * Clicking it copies the full problem report for that code (see report.ts).
 */
export function codeChip(code?: string): string {
  return code
    ? `<button class="code-chip" data-report-code="${esc(code)}" title="Click to copy a problem report you can paste into a message">Code ${esc(code)}</button>`
    : '';
}

// ── Actions started from a click ──

/**
 * Run `work`; a failure becomes an error toast. With `button`, it is disabled
 * (optionally showing `label`) until the work is done, plus `holdMs` — so a
 * second click can't start it twice.
 */
export async function run<T>(work: () => Promise<T>, opts: { button?: HTMLButtonElement; label?: string; holdMs?: number } = {}): Promise<T | undefined> {
  const { button, label, holdMs = 0 } = opts;
  const before = button?.textContent ?? '';
  if (button) { button.disabled = true; if (label) setText(button, label); }
  try {
    return await work();
  } catch (e) {
    toast(errMsg(e), 'error');
    return undefined;
  } finally {
    if (button) {
      const restore = (): void => { button.disabled = false; if (label) setText(button, before); };
      if (holdMs) setTimeout(restore, holdMs); else restore();
    }
  }
}

// ── Confirm dialog (window.confirm() would freeze the whole UI thread) ──

export interface ConfirmOptions {
  title: string;
  body: string;
  /** The confirming button's label. */
  ok: string;
  /** Red for actions that remove something; blue for safe ones. */
  tone?: 'danger' | 'primary';
}

/** Resolves the question on screen; one 'close' listener serves every question. */
let settle: ((ok: boolean) => void) | null = null;
let listening = false;

export function confirmDialog({ title, body, ok, tone = 'danger' }: ConfirmOptions): Promise<boolean> {
  const dlg = el<HTMLDialogElement>('confirm-dialog');
  if (!listening) {
    listening = true;
    // A 'close' event arrives a moment after closing; ignore one from a
    // question that was replaced (the dialog is open again by then).
    dlg.addEventListener('close', () => {
      if (dlg.open) return;
      const s = settle;
      settle = null;
      s?.(dlg.returnValue === 'ok');
    });
  }
  // A second question replaces the first, which counts as "Cancel".
  settle?.(false);
  settle = null;
  if (dlg.open) dlg.close();
  const okBtn = el<HTMLButtonElement>('confirm-ok');
  setText(el('confirm-title'), title);
  setText(el('confirm-body'), body);
  setText(okBtn, ok);
  setClass(okBtn, `btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`);
  return new Promise(resolve => {
    settle = resolve;
    dlg.returnValue = '';
    dlg.showModal();
    // Enter confirms a safe action; for a destructive one the safe choice has focus.
    (tone === 'danger' ? el('confirm-cancel') : okBtn).focus();
  });
}

// ── Building blocks for lists ──

export function emptyState(icon: string, title: string, hint = '', actions = ''): string {
  return `<div class="empty-state"><div class="empty-icon" aria-hidden="true">${icon}</div>`
    + `<p class="empty-title">${esc(title)}</p>${hint ? `<p class="empty-hint">${esc(hint)}</p>` : ''}`
    + `${actions ? `<div class="empty-actions">${actions}</div>` : ''}</div>`;
}

export function loadingState(text: string): string {
  return `<div class="loading-state" role="status"><span class="spinner"></span>${esc(text)}</div>`;
}

export const findMusicButton = `<button class="btn btn-primary" data-action="goto-search">🔍 Find music</button>`;

/**
 * Thumbnails are shown at 64×36: ask YouTube for its 120×90 image instead of
 * 320×180 (~¼ of the pixels to download and decode), with a fixed size so
 * nothing reflows when it arrives.
 */
export function thumbImg(url: string | undefined): string {
  if (!url) return '<div class="row-thumb"></div>';
  const small = url.replace(/\/(mq|hq|sd|maxres)default\.jpg$/, '/default.jpg');
  return `<img class="row-thumb" src="${esc(small)}" width="64" height="36" alt="" loading="lazy" decoding="async" onerror="this.style.visibility='hidden'">`;
}

/** A filter box: calls `onChange` with the lower-cased text as it's typed; Escape clears it. */
export function bindFilter(input: HTMLInputElement, onChange: (text: string) => void): void {
  input.addEventListener('input', () => onChange(input.value.trim().toLowerCase()));
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; onChange(''); }
  });
}
