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

/** Replace a row with fresh HTML, keeping its keyboard focus and decoded thumbnail. */
export function replaceRow(old: HTMLElement, html: string, key: string): HTMLElement {
  const fresh = fromHtml(html, key);
  const oldImg = old.querySelector<HTMLImageElement>('img.row-thumb');
  const newImg = fresh.querySelector<HTMLImageElement>('img.row-thumb');
  if (oldImg && newImg && oldImg.getAttribute('src') === newImg.getAttribute('src')) newImg.replaceWith(oldImg);
  const active = document.activeElement as HTMLElement | null;
  const rowFocused = active === old;
  const focused = active && !rowFocused && old.contains(active) ? active.dataset['action'] : undefined;
  old.replaceWith(fresh);
  if (rowFocused) fresh.focus(); // e.g. ticking songs with the keyboard
  else if (focused) fresh.querySelector<HTMLElement>(`[data-action="${focused}"]`)?.focus();
  return fresh;
}

/** Make `host`'s children match `rows` (by key), touching only what changed. */
export function reconcile(host: HTMLElement, rows: Row[]): void {
  htmlCache.delete(host); // its content is now managed row by row
  const wanted = new Set<string>();
  for (const r of rows) wanted.add(r.key);
  // Drop rows that are gone *first*, so rows that stay are already in place
  // (scrolling by one row must not move the other 30).
  const existing = new Map<string, HTMLElement>();
  for (const c of Array.from(host.children) as HTMLElement[]) {
    const k = c.dataset['k'];
    if (k !== undefined && wanted.has(k) && !existing.has(k)) existing.set(k, c); else c.remove();
  }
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
