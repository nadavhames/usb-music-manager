import type { BackupSong } from '../../shared/types';
import { addSongs } from '../add';
import { api } from '../api';
import { el, esc, onAction, setDisabled, setHidden, setText } from '../dom';
import { errMsg, plural } from '../format';
import { isOnUsb } from '../lookups';
import { defineView, showView, whenShown } from '../nav';
import { isReady, setBackup, state, subscribe } from '../store';
import { bindFilter, confirmDialog, emptyState, findMusicButton, loadingState, run, thumbImg, toast } from '../ui';
import { VirtualList } from '../vlist';

// ============================================================
// "History": every song ever added, so a lost or new stick can be filled
// again in one click.
// ============================================================

let filter = '';
let shownFilter: string | null = null;

const list = new VirtualList<BackupSong>(el('backup-list'), historyRow, b => b.id);

function addedOn(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `Added ${d.toLocaleDateString()}`;
}

function historyRow(b: BackupSong): string {
  const title = esc(b.title);
  const there = isReady(state.usb) && isOnUsb(b);
  return `<div class="row" data-bid="${esc(b.id)}">
      ${thumbImg(b.thumbnail)}
      <div class="row-body">
        <div class="row-title" title="${title}">${title}</div>
        <div class="row-meta">${addedOn(b.downloadedAt)}</div>
      </div>
      <div class="row-actions">
        <span class="add-slot">${there ? '<span class="pill ok">✓ On your USB</span>' : `<button class="btn btn-ghost btn-sm" data-action="readd" aria-label="Put ${title} on the USB">⬇ Put on USB</button>`}</span>
        <button class="btn-icon btn-danger" data-action="forget" title="Remove from History" aria-label="Remove ${title} from History">🗑</button>
      </div></div>`;
}

export async function loadBackup(): Promise<void> {
  try { setBackup(await api.getBackup()); } catch (e) { toast(`Could not load your History: ${errMsg(e)}`, 'error'); }
}

function render(): void {
  const btn = el<HTMLButtonElement>('restore-all-btn');
  const has = state.backup.length > 0;
  setHidden(btn, !has);
  setHidden(el('backup-toolbar'), !has);
  if (!state.backupLoaded) { shownFilter = null; list.showMessage(loadingState('Loading…')); return; }
  if (!has) {
    shownFilter = null;
    list.showMessage(emptyState('📂', 'No History yet', 'Every song you add is remembered here, so you can put it back on a new USB later.', findMusicButton));
    return;
  }

  const ready = isReady(state.usb);
  // Until the stick has been fully read (and old names matched), "missing"
  // would wrongly be everything → duplicate downloads. Wait for it.
  const settling = state.usb.activity === 'scan' || state.usb.healthRunning;
  const missing = ready ? state.backup.filter(b => !isOnUsb(b)).length : 0;
  setDisabled(btn, !ready || settling || !missing);
  setText(btn, !ready ? '⬇ Plug in your USB to restore'
    : settling ? 'Checking what’s on your USB…'
    : missing ? `⬇ Put ${plural(missing, 'missing song')} back on USB` : '✓ Everything is on your USB');
  setText(el('backup-count'), plural(state.backup.length, 'song') + (ready && !settling && missing ? ` · ${missing} not on this USB` : ''));
  setHidden(el('backup-filter'), state.backup.length <= 8 && !filter);

  const rows = filter ? state.backup.filter(b => b.title.toLowerCase().includes(filter)) : state.backup;
  if (!rows.length) {
    shownFilter = null;
    list.showMessage(emptyState('🔎', `No songs match “${filter}”`, '', '<button class="btn btn-ghost" data-action="clear-filter">Show all songs</button>'));
    return;
  }
  list.setItems(rows, shownFilter !== filter); // a new filter starts at the top
  shownFilter = filter;
}

async function forget(b: BackupSong): Promise<void> {
  const ok = await confirmDialog({
    title: 'Remove from History?',
    body: `“${b.title}” will be removed from your History. Files on the USB are not touched.`,
    ok: 'Remove',
  });
  if (!ok) return;
  const r = await run(() => api.removeBackup(b.id));
  if (r) setBackup(state.backup.filter(x => x.id !== b.id));
}

async function restoreMissing(): Promise<void> {
  const ids = state.backup.filter(b => !isOnUsb(b)).map(b => b.id);
  const r = await run(() => api.restore(ids), { button: el<HTMLButtonElement>('restore-all-btn') });
  if (!r) return;
  toast(r.added ? `Putting ${plural(r.added, 'song')} back — see Downloads` : 'Nothing to restore');
  if (r.added) showView('queue');
}

export function initHistory(): void {
  defineView('backup', { render, onShow: () => { if (!state.backupLoaded) void loadBackup(); } });
  subscribe(['backup', 'usb'], whenShown('backup', render));

  bindFilter(el<HTMLInputElement>('backup-filter'), text => { filter = text; render(); });
  onAction(el('backup-list'), (action, target) => {
    if (action === 'clear-filter') { const f = el<HTMLInputElement>('backup-filter'); f.value = ''; filter = ''; render(); f.focus(); return; }
    const b = state.backup.find(x => x.id === target.closest<HTMLElement>('.row[data-bid]')?.dataset['bid']);
    if (!b) return;
    if (action === 'readd') void addSongs([{ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail }]);
    if (action === 'forget') void forget(b);
  });
  el('restore-all-btn').addEventListener('click', () => void restoreMissing());
}
