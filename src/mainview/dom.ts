// ============================================================
// DOM helpers and the minimal-redraw machinery
//
// Every state change ends in a render function, batched to one per animation
// frame (`schedule`). Those functions never touch the DOM unless the result
// differs from what is already there:
//  - setText / setHidden / setClass / setDisabled / setAttr / setStyle /
//    setHtml skip writes of the same value (a same-value write still
//    invalidates style/layout in the browser);
//  - lists are keyed (`reconcile`): only rows whose HTML changed are
//    replaced, new rows are inserted, gone rows removed — the rest are not
//    touched (and a replaced row keeps its decoded thumbnail and its focus).
// See "Minimal redraws" in docs/ARCHITECTURE.md.
// ============================================================

export function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`#${id} is missing from index.html`);
  return node as T;
}

export function esc(s: string | undefined): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── Single values: written only if different ──

const htmlCache = new WeakMap<Element, string>();
export function setHtml(node: Element, html: string): void {
  if (htmlCache.get(node) === html) return;
  node.innerHTML = html;
  htmlCache.set(node, html);
}
export function setText(node: Element, text: string): void { if (node.textContent !== text) node.textContent = text; }
export function setHidden(node: HTMLElement, hidden: boolean): void { if (node.hidden !== hidden) node.hidden = hidden; }
export function setClass(node: Element, cls: string): void { if (node.className !== cls) node.className = cls; }
export function setDisabled(node: Element, disabled: boolean): void {
  const b = node as HTMLButtonElement;
  if (b.disabled !== disabled) b.disabled = disabled;
}
/** `null` removes the attribute. */
export function setAttr(node: Element, name: string, value: string | null): void {
  if (value === null) { if (node.hasAttribute(name)) node.removeAttribute(name); }
  else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
/** Inline style or custom property (e.g. `--p`). */
export function setStyle(node: HTMLElement, prop: string, value: string): void {
  if (node.style.getPropertyValue(prop) !== value) node.style.setProperty(prop, value);
}

// ── Keyed lists ──

export interface Row { key: string; html: string }

const rowHtml = new WeakMap<Element, string>();
const parser = document.createElement('template');
function fromHtml(html: string, key: string): HTMLElement {
  parser.innerHTML = html;
  const node = parser.content.firstElementChild as HTMLElement;
  parser.content.replaceChildren();
  node.dataset['k'] = key;
  rowHtml.set(node, html);
  return node;
}

// ── Keyboard focus across redraws ──
//
// The browser drops focus from a button that becomes disabled (busy, see
// `run`), so "the row had focus" would be forgotten by the time the row is
// redrawn. Such a control is remembered until focus lands anywhere else.

let parked: HTMLElement | null = null;
document.addEventListener('focusout', e => {
  const t = e.target as HTMLButtonElement;
  parked = t.disabled && !e.relatedTarget ? t : null;
}, true);
document.addEventListener('focusin', () => { parked = null; }, true);
document.addEventListener('pointerdown', () => { parked = null; }, true); // clicked somewhere else since

/** What has keyboard focus, counting a control that lost it only because it was disabled. */
function focusedNow(): HTMLElement | null {
  const a = document.activeElement as HTMLElement | null;
  if (a && a !== document.body) return a;
  return parked?.isConnected ? parked : null;
}

/** A busy button is usable again: give it back the focus it lost when it was disabled. */
export function refocus(button: HTMLElement): void {
  if (parked === button && button.isConnected && (!document.activeElement || document.activeElement === document.body)) button.focus({ preventScroll: true });
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([tabindex="-1"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Keyboard focus that was inside a row goes back into `row`: to the control
 * with the same `data-action` if it's still there (e.g. "Add to USB" again),
 * else the row's first control (Retry became Cancel, Add became a pill), else
 * the row itself.
 */
function focusInRow(row: HTMLElement, action: string | undefined): void {
  let target = action ? row.querySelector<HTMLElement>(`[data-action="${action}"]:not([disabled])`) : null;
  target ??= row.matches(FOCUSABLE) ? row : row.querySelector<HTMLElement>(FOCUSABLE);
  if (!target) { row.tabIndex = -1; target = row; }
  target.focus({ preventScroll: true });
}

/** Replace a row with fresh HTML, keeping its keyboard focus and decoded thumbnail. */
export function replaceRow(old: HTMLElement, html: string, key: string): HTMLElement {
  const fresh = fromHtml(html, key);
  const oldImg = old.querySelector<HTMLImageElement>('img.row-thumb');
  const newImg = fresh.querySelector<HTMLImageElement>('img.row-thumb');
  if (oldImg && newImg && oldImg.getAttribute('src') === newImg.getAttribute('src')) newImg.replaceWith(oldImg);
  const active = focusedNow();
  const rowFocused = active === old;
  const inside = !!active && !rowFocused && old.contains(active);
  old.replaceWith(fresh);
  if (rowFocused) fresh.focus(); // e.g. ticking songs with the keyboard
  else if (inside) focusInRow(fresh, active.dataset['action']);
  return fresh;
}

/**
 * Make `host`'s children match `rows` (by key), touching only what changed.
 * If the row with keyboard focus goes away, focus moves to the next row (else
 * the previous one). `isGone` says whether a dropped key really left the list
 * (a virtual list also drops rows that merely scrolled out of view).
 */
export function reconcile(host: HTMLElement, rows: Row[], isGone: (key: string) => boolean = () => true): void {
  htmlCache.delete(host); // its content is now managed row by row
  const wanted = new Set<string>();
  for (const r of rows) wanted.add(r.key);
  // Drop rows that are gone *first*, so rows that stay are already in place
  // (scrolling by one row must not move the other 30).
  const existing = new Map<string, HTMLElement>();
  const before = Array.from(host.children) as HTMLElement[];
  const active = focusedNow();
  let refocus: { key: string; action: string | undefined } | null = null;
  before.forEach((c, i) => {
    const k = c.dataset['k'];
    if (k !== undefined && wanted.has(k) && !existing.has(k)) { existing.set(k, c); return; }
    if (active && c.contains(active) && k !== undefined && isGone(k)) {
      // The next row that stays, else the previous one.
      const stays = (n: HTMLElement | undefined): boolean => !!n?.dataset['k'] && wanted.has(n.dataset['k']);
      const next = before.slice(i + 1).find(stays) ?? before.slice(0, i).reverse().find(stays);
      if (next) refocus = { key: next.dataset['k']!, action: active === c ? undefined : active.dataset['action'] };
    }
    c.remove();
  });
  let i = 0;
  for (const { key, html } of rows) {
    let node = existing.get(key);
    if (!node) node = fromHtml(html, key);
    else if (rowHtml.get(node) !== html) node = replaceRow(node, html, key);
    existing.delete(key);
    const at = host.children[i];
    if (at !== node) host.insertBefore(node, at ?? null);
    i++;
  }
  if (refocus) {
    const { key, action } = refocus as { key: string; action: string | undefined };
    const row = Array.from(host.children as HTMLCollectionOf<HTMLElement>).find(c => c.dataset['k'] === key);
    if (row && !row.contains(focusedNow())) focusInRow(row, action);
  }
}

/** The row of `host` (any depth) that has keyboard focus: its key and the focused control's action. */
export function focusedRow(host: HTMLElement): { key: string; action: string | undefined } | null {
  const f = focusedNow();
  const row = f && host.contains(f) ? f.closest<HTMLElement>('[data-k]') : null;
  return row?.dataset['k'] !== undefined ? { key: row.dataset['k'], action: f === row ? undefined : f!.dataset['action'] } : null;
}

/** Focus went away with a row that moved to another list inside `host`: put it back into the row. */
export function refocusRow(host: HTMLElement, was: { key: string; action: string | undefined } | null): void {
  if (!was || host.contains(focusedNow())) return;
  const row = host.querySelector<HTMLElement>(`[data-k="${CSS.escape(was.key)}"]`);
  if (row) focusInRow(row, was.action);
}

/** After patching a row in place, record what it now matches. */
export function rowPatched(row: Element, html: string): void { rowHtml.set(row, html); }

/** Forget that `host` was set by setHtml (its content is about to be managed another way). */
export function forgetHtml(host: Element): void { htmlCache.delete(host); }

// ── Batching ──

const pending = new Set<() => void>();
/** Run `fn` once in the next animation frame, however often it is scheduled before then. */
export function schedule(fn: () => void): void {
  if (pending.has(fn)) return;
  pending.add(fn);
  if (pending.size === 1) {
    requestAnimationFrame(() => {
      const fns = [...pending];
      pending.clear();
      for (const f of fns) f();
    });
  }
}

// ── Events ──

/**
 * One delegated click listener per container (not one per row): calls
 * `fn(action, target)` for the nearest element with `data-action`.
 */
export function onAction(host: HTMLElement, fn: (action: string, target: HTMLElement, e: MouseEvent) => void): void {
  host.addEventListener('click', e => {
    const t = (e.target as Element).closest<HTMLElement>('[data-action]');
    if (t && host.contains(t)) fn(t.dataset['action']!, t, e);
  });
}
