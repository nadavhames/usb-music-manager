import { forgetHtml, reconcile, schedule, setHtml, setStyle, type Row } from './dom';

/**
 * Virtualised list: only the rows in view (plus a margin) exist in the DOM.
 * A stick with 2,000 songs would otherwise be ~20,000 nodes to lay out,
 * restyle and keep in memory — noticeable on a slow PC. Rows have a fixed
 * height (--row-h), so positions are simple arithmetic. Rows are keyed, so
 * scrolling by one row adds one row and drops one.
 */
export class VirtualList<T> {
  private items: T[] = [];
  private spacer: HTMLElement | null = null;
  private win: HTMLElement | null = null;
  private first = -1;
  private last = -1;
  private readonly rowH: number;
  private readonly onScroll = (): void => this.paint(false);
  private readonly onResize = (): void => this.paint(true);

  constructor(
    private readonly host: HTMLElement,
    private readonly renderRow: (item: T) => string,
    private readonly keyOf: (item: T) => string,
  ) {
    this.rowH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row-h')) || 53;
    host.addEventListener('scroll', () => schedule(this.onScroll), { passive: true });
    window.addEventListener('resize', () => schedule(this.onResize));
  }

  /** Show `items`. `toTop` scrolls back to the first row (e.g. a new sort or filter). */
  setItems(items: T[], toTop = false): void {
    this.items = items;
    if (!this.spacer || !this.win || !this.host.contains(this.spacer)) {
      forgetHtml(this.host);
      this.host.innerHTML = '<div class="vlist-spacer"><div class="vlist-window"></div></div>';
      this.spacer = this.host.firstElementChild as HTMLElement;
      this.win = this.spacer.firstElementChild as HTMLElement;
      this.first = this.last = -1;
    }
    if (toTop) this.host.scrollTop = 0;
    setStyle(this.spacer, 'height', `${items.length * this.rowH}px`);
    this.paint(true);
  }

  /** Re-render the visible rows (e.g. selection or "playing" changed); unchanged rows aren't touched. */
  refresh(): void { this.paint(true); }

  /** Show a message (empty state, loading…) instead of rows. */
  showMessage(html: string): void {
    this.spacer = this.win = null;
    this.items = [];
    setHtml(this.host, html);
  }

  private paint(force: boolean): void {
    if (!this.win) return;
    const top = this.host.scrollTop;
    const height = this.host.clientHeight || 600; // hidden view: assume a typical window
    const first = Math.max(0, Math.floor(top / this.rowH) - 10);
    const last = Math.min(this.items.length, Math.ceil((top + height) / this.rowH) + 10);
    if (!force && first === this.first && last === this.last) return;
    this.first = first;
    this.last = last;
    setStyle(this.win, 'transform', `translateY(${first * this.rowH}px)`);
    const rows: Row[] = [];
    for (let i = first; i < last; i++) {
      const item = this.items[i]!;
      rows.push({ key: this.keyOf(item), html: this.renderRow(item) });
    }
    // A row that only scrolled out of view isn't "gone": focus doesn't jump for it.
    reconcile(this.win, rows, k => !this.items.some(item => this.keyOf(item) === k));
  }
}
