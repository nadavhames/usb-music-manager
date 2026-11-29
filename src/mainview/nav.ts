import { schedule, setAttr } from './dom';
import { savePref, state, type View } from './store';

// ============================================================
// Screens. Each view module registers its render function; this module
// switches between them without knowing what they show.
// ============================================================

interface ViewDef {
  /** Bring the screen up to date (cheap when nothing changed). */
  render: () => void;
  /** Extra work when the user opens the screen (focus a field, load data…). */
  onShow?: () => void;
}

const views: Partial<Record<View, ViewDef>> = {};

export function defineView(name: View, def: ViewDef): void { views[name] = def; }

export const isShown = (name: View): boolean => state.view === name;

export function isView(v: string | null): v is View { return !!v && v in views; }

export function showView(name: View): void {
  state.view = name;
  document.querySelectorAll<HTMLElement>('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
  document.querySelectorAll<HTMLElement>('.nav-item').forEach(n => {
    const on = n.dataset['view'] === name;
    n.classList.toggle('active', on);
    setAttr(n, 'aria-current', on ? 'page' : null);
  });
  views[name]?.render();
  views[name]?.onShow?.();
  savePref('lastView', name);
}

/** Render whatever is on screen now (e.g. the window came back from being minimised). */
export function renderCurrent(): void { views[state.view]?.render(); }

/**
 * A scheduler for `render` that does nothing while `name` isn't on screen:
 * opening the screen renders it anyway. Use it as a topic subscriber.
 */
export function whenShown(name: View, render: () => void): () => void {
  const guarded = (): void => { if (state.view === name) render(); };
  return () => schedule(guarded);
}
