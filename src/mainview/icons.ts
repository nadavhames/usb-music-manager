// ============================================================
// The icon set: small stroke icons drawn in code (24×24 grid, 2px stroke,
// round caps), so they look the same on every Windows version and never
// need a download. See "Iconography" in docs/DESIGN.md.
//
// Each icon is one constant string (an <svg> with a single <path>), built
// once and reused everywhere: rows that don't change keep the same HTML, so
// `reconcile` never recreates their icons. Icons are decorative
// (aria-hidden); the control around them carries the text or aria-label.
// ============================================================

// Written exactly as the browser serialises it (`></path>`), so markup read
// back from the DOM compares equal to what the views generate.
const svg = (d: string, filled = false): string =>
  `<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path${filled ? ' class="f"' : ''} d="${d}"></path></svg>`;

export const icon = {
  search: svg('M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4'),
  usb: svg('M7 10h10v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2zM9 10V3h6v7M11 6v1M13 6v1'),
  download: svg('M12 4v11M7 10l5 5 5-5M5 20h14'),
  history: svg('M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5M3.5 4v4.5H8M12 8v4l3 2'),
  settings: svg('M10.4 2.5h3.2l.1 2.5 2 .8 1.9-1.6 2.2 2.2-1.6 1.9.8 2 2.5.1v3.2l-2.5.1-.8 2 1.6 1.9-2.2 2.2-1.9-1.6-2 .8-.1 2.5h-3.2l-.1-2.5-2-.8-1.9 1.6-2.2-2.2 1.6-1.9-.8-2-2.5-.1v-3.2l2.5-.1.8-2-1.6-1.9 2.2-2.2 1.9 1.6 2-.8zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'),
  music: svg('M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'),
  plug: svg('M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4'),
  check: svg('M5 12.5l4.5 4.5L19 7'),
  alert: svg('M10.3 4.2L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01'),
  info: svg('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01'),
  clock: svg('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2'),
  play: svg('M8 5.5v13l10.5-6.5z', true),
  pause: svg('M7 5h3v14H7zM14 5h3v14h-3z', true),
  stop: svg('M6.5 6.5h11v11h-11z', true),
  trash: svg('M4 7h16M10 11v6M14 11v6M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13M9 7V4h6v3'),
  x: svg('M6 6l12 12M18 6L6 18'),
  retry: svg('M20 12a8 8 0 1 1-2.3-5.7L20 8.5M20 4v4.5h-4.5'),
  eject: svg('M5 14h14l-7-8zM5 19h14'),
  more: svg('M3.5 12a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0zm7 0a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0zm7 0a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0z', true),
} as const;

export type IconName = keyof typeof icon;

const isIcon = (v: string | undefined): v is IconName => !!v && v in icon;

/**
 * index.html marks static icons with `<i data-icon="name"></i>`; swap them
 * for the real SVG once at start-up, so the HTML and the TS share one set.
 */
export function fillIcons(root: ParentNode = document): void {
  const t = document.createElement('template');
  root.querySelectorAll<HTMLElement>('i[data-icon]').forEach(n => {
    const name = n.dataset['icon'];
    if (!isIcon(name)) return;
    t.innerHTML = icon[name];
    n.replaceWith(t.content.firstElementChild!);
  });
}
