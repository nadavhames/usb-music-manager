import { el, esc, refocus, setAttr, setClass, setHidden, setHtml, setText } from './dom';
import { errMsg } from './format';
import { icon, type IconName } from './icons';

// ============================================================
// Shared building blocks: toasts, notices, problem codes, the confirm
// dialog, busy buttons, empty states, pills, thumbnails and filter boxes.
// Every screen builds these from here, so they look and read the same
// everywhere (see docs/DESIGN.md).
// ============================================================

/** The four meanings a notice, pill or empty state can carry. */
export type Tone = 'info' | 'ok' | 'warn' | 'bad';
const TONE_ICON: Record<Tone, string> = { info: icon.info, ok: icon.check, warn: icon.alert, bad: icon.alert };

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
    setHtml(t, `${type === 'error' ? icon.alert : ''}<span>${esc(msg)}</span>`);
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

// ── Notices (inside a view) — the banners use the same anatomy in index.html ──

export interface NoticeParts {
  /** HTML (escape anything that came from outside). */
  title?: string;
  text?: string;
  /** Buttons on the right: links first, then secondary, the primary last. */
  actions?: string;
  /** Below the text: a details list or a small note. */
  extra?: string;
  /** Something is running: a spinner instead of the tone's icon. */
  busy?: boolean;
}

/** The inside of a notice: icon · title + text · actions on the right. */
export function noticeHtml(tone: Tone, { title, text, actions, extra, busy }: NoticeParts): string {
  return `<span class="notice-icon">${busy ? '<span class="spinner"></span>' : TONE_ICON[tone]}</span>`
    + `<div class="notice-body">${title ? `<p class="notice-title">${title}</p>` : ''}${text ? `<p class="notice-text">${text}</p>` : ''}${extra ?? ''}</div>`
    + (actions ? `<div class="notice-actions">${actions}</div>` : '');
}

/** Show `box` as a notice (written only if something changed). */
export function showNotice(box: HTMLElement, tone: Tone, parts: NoticeParts): void {
  setHidden(box, false);
  setClass(box, `notice ${tone}`);
  setHtml(box, noticeHtml(tone, parts));
}

// ── Buttons ──

/** A button's content: an optional icon, then its label. */
export function label(text: string, ic?: IconName): string {
  return `${ic ? icon[ic] : ''}${esc(text)}`;
}

/** Set a button's label (and icon); unchanged labels aren't rewritten. */
export function setLabel(button: HTMLElement, text: string, ic?: IconName): void {
  setHtml(button, label(text, ic));
}

/** The busy look: disabled, a spinner and an "…ing…" label. */
export function setBusy(button: HTMLButtonElement, busyLabel: string): void {
  button.disabled = true;
  setAttr(button, 'aria-busy', 'true');
  setHtml(button, `<span class="spinner"></span>${esc(busyLabel)}`);
}

/**
 * Run `work`; a failure becomes an error toast. With `button`, it is disabled
 * (with the busy look and `label`, if given) until the work is done, plus
 * `holdMs` — so a second click can't start it twice.
 */
export async function run<T>(work: () => Promise<T>, opts: { button?: HTMLButtonElement; label?: string; holdMs?: number } = {}): Promise<T | undefined> {
  const { button, label: busyLabel, holdMs = 0 } = opts;
  const before = button?.innerHTML ?? '';
  if (button) {
    if (busyLabel) setBusy(button, busyLabel);
    else { button.disabled = true; setAttr(button, 'aria-busy', 'true'); }
  }
  try {
    return await work();
  } catch (e) {
    toast(errMsg(e), 'error');
    return undefined;
  } finally {
    if (button) {
      const restore = (): void => {
        button.disabled = false;
        setAttr(button, 'aria-busy', null);
        if (busyLabel) setHtml(button, before);
        refocus(button); // disabling it took the keyboard focus away
      };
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
  /** The other button's label (default "Cancel"; change it when `ok` says "Cancel…"). */
  cancel?: string;
  /** Red for actions that remove something; blue for safe ones. */
  tone?: 'danger' | 'primary';
}

/** Resolves the question on screen; one 'close' listener serves every question. */
let settle: ((ok: boolean) => void) | null = null;
let listening = false;

export function confirmDialog({ title, body, ok, cancel = 'Cancel', tone = 'danger' }: ConfirmOptions): Promise<boolean> {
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
  setText(el('confirm-cancel'), cancel);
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

/** Empty state: icon in a circle · title · hint · actions (one primary, or a secondary for "try again"). */
export function emptyState(ic: IconName, title: string, hint = '', actions = '', tone: 'info' | 'bad' = 'info'): string {
  return `<div class="empty-state"><div class="empty-icon${tone === 'bad' ? ' bad' : ''}">${icon[ic]}</div>`
    + `<p class="empty-title">${esc(title)}</p>${hint ? `<p class="empty-hint">${esc(hint)}</p>` : ''}`
    + `${actions ? `<div class="empty-actions">${actions}</div>` : ''}</div>`;
}

export function loadingState(text: string): string {
  return `<div class="loading-state" role="status"><span class="spinner"></span>${esc(text)}</div>`;
}

/** A status label with a tone, e.g. "On your USB". */
export function pill(text: string, tone: Tone | '' = '', ic?: IconName): string {
  return `<span class="pill${tone ? ` ${tone}` : ''}">${label(text, ic)}</span>`;
}

export const findMusicButton = `<button class="btn btn-primary" data-action="goto-search">${label('Find music', 'search')}</button>`;

/**
 * Thumbnails are shown at 64×36: ask YouTube for its 120×90 image instead of
 * 320×180 (~¼ of the pixels to download and decode), with a fixed size so
 * nothing reflows when it arrives.
 */
export function thumbImg(url: string | undefined): string {
  if (!url) return '<span class="row-thumb"></span>';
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
