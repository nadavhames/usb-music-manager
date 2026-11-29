import type { YoutubeSearchResult } from '../../shared/types';
import { addSongs } from '../add';
import { api } from '../api';
import { el, esc, onAction, reconcile, setDisabled, setHidden, setHtml, setText, type Row } from '../dom';
import { errMsg, plural } from '../format';
import { ADD_LABELS, addState } from '../lookups';
import { defineView, whenShown } from '../nav';
import { isPlaying, playPreview, stopPlayer } from '../player';
import { loadPref, savePref, state, subscribe } from '../store';
import { icon } from '../icons';
import { codeChip, emptyState, label, loadingState, pill, setLabel, thumbImg, toastProblem } from '../ui';

// ============================================================
// "Find music": YouTube search, links and playlists, previews, "Add to USB".
// ============================================================

const MAX_QUERY = 300;
const PAGE = 12;
const MAX_RESULTS = 48;
const MAX_RECENT = 8;
/** A playlist link lists at most this many songs (yt-dlp's --playlist-end in the main process). */
const PLAYLIST_MAX = 200;

const search = {
  results: [] as YoutubeSearchResult[],
  fromLink: false,
  isPlaylist: false,
  /** A single video from a playlist link: offer the whole playlist. */
  playlistUrl: '',
  error: '',
  errorCode: '',
  incident: '',
  searching: false,
  /** "More results" is loading: keep showing the results we have. */
  loadingMore: false,
  lastQuery: '',
  /** Waiting for the downloader to be set up; runs as soon as search works. */
  pendingQuery: '',
  count: PAGE,
};
let seq = 0;

let recent: string[] = (() => {
  try {
    const v: unknown = JSON.parse(loadPref('searchHistory') ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(x => x.slice(0, MAX_QUERY)).slice(0, MAX_RECENT) : [];
  } catch { return []; }
})();
function remember(q: string): void {
  recent = [q, ...recent.filter(h => h !== q)].slice(0, MAX_RECENT);
  savePref('searchHistory', JSON.stringify(recent));
}

export async function runSearch(query: string, count = PAGE): Promise<void> {
  const q = query.trim().slice(0, MAX_QUERY);
  if (!q) return;
  const more = count > PAGE && q === search.lastQuery && search.results.length > 0;
  el<HTMLInputElement>('search-input').value = q;
  Object.assign(search, { lastQuery: q, count, error: '', errorCode: '', incident: '' });
  if (!more) search.playlistUrl = '';
  if (state.tools && !state.tools.canSearch) {
    // The downloader is still being set up: remember the query, run it when ready.
    Object.assign(search, { pendingQuery: q, results: [], searching: true, loadingMore: false });
    render();
    return;
  }
  const mine = ++seq;
  search.searching = true;
  search.loadingMore = more;
  render();
  try {
    const res = await api.search(q, count);
    if (mine !== seq || res.errorCode === 'cancelled') return;
    if (res.errorCode === 'tools-not-ready') { search.pendingQuery = q; return; } // runs when the tools are ready
    if (more && !res.results.length) { search.count = count - PAGE; toastProblem(res.error ?? 'No more results.', res.incident); return; }
    Object.assign(search, {
      results: res.results, fromLink: res.isLink, isPlaylist: res.isPlaylist, playlistUrl: res.playlistUrl ?? '',
      error: res.error ?? '', errorCode: res.errorCode ?? '', incident: res.incident ?? '',
    });
    if (res.results.length && !res.isLink) remember(q);
  } catch (e) {
    if (mine !== seq) return;
    if (more) { search.count = count - PAGE; toastProblem(errMsg(e)); }
    else Object.assign(search, { results: [], error: errMsg(e), errorCode: 'internal' });
  } finally {
    if (mine === seq) {
      search.searching = search.pendingQuery === q;
      search.loadingMore = false;
      render();
    }
  }
}

/** What to do about a search error, by its kind. */
function errorHint(code: string): string {
  switch (code) {
    case 'network': return 'Once you’re back online, click “Try again”.';
    case 'video': return 'Check the link, or try searching by song name instead.';
    default: return 'Please try again.';
  }
}

function resultRow(r: YoutubeSearchResult, i: number): string {
  const title = esc(r.title);
  const previewing = isPlaying('preview', r.url);
  const st = addState(r.url);
  // A song that's already added or on the stick says so instead of offering a duplicate.
  const add = st === 'none'
    ? `<button class="btn btn-secondary" data-action="add" aria-label="Add ${title} to USB">${label(ADD_LABELS.none, 'download')}</button>`
    : pill(ADD_LABELS[st], st === 'on-usb' ? 'ok' : 'info', 'check');
  // The cover is the preview button: a play button always on it, stop while it plays.
  const tip = previewing ? 'Stop preview' : `Preview ${title}`;
  return `<div class="row" data-idx="${i}">
      <button class="thumb-btn" data-action="preview" aria-pressed="${previewing}" aria-label="${tip}" title="${previewing ? 'Stop preview' : 'Preview'}">${thumbImg(r.thumbnail)}<span class="thumb-overlay">${previewing ? icon.stop : icon.play}</span></button>
      <div class="row-body">
        <div class="row-title" title="${title}">${title}</div>
        <div class="row-meta">${esc([r.channelName, r.duration].filter(Boolean).join(' · '))}</div>
      </div>
      <div class="row-actions">
        <span class="add-slot">${add}</span>
      </div>
    </div>`;
}

function renderRecent(): void {
  setHidden(el('search-history'), !recent.length);
  setHtml(el('search-history-chips'), recent
    .map(q => `<button class="history-chip" data-action="history" data-q="${esc(q)}" title="Search again for “${esc(q)}”">${esc(q)}</button>`).join(''));
}

/** The bar above the results: "Add N to USB" for a playlist, or "Show whole playlist". */
function renderSummary(): void {
  const bar = el('search-summary');
  const addAll = el<HTMLButtonElement>('add-all-btn');
  if (search.isPlaylist && search.results.length > 1) {
    const fresh = search.results.filter(r => addState(r.url) === 'none').length;
    setHidden(bar, false);
    setText(el('search-summary-text'), search.results.length >= PLAYLIST_MAX
      ? `The first ${plural(search.results.length, 'song')} in this playlist`
      : `${plural(search.results.length, 'song')} in this playlist`);
    setHidden(addAll, false);
    setDisabled(addAll, fresh === 0);
    setLabel(addAll, fresh === 0 ? 'All added' : `Add ${fresh === search.results.length ? 'all' : fresh} to USB`, fresh === 0 ? 'check' : 'download');
    setHidden(el('show-playlist-btn'), true);
  } else if (search.playlistUrl) {
    setHidden(bar, false);
    setText(el('search-summary-text'), 'This song is part of a playlist.');
    setHidden(addAll, true);
    setHidden(el('show-playlist-btn'), false);
  } else {
    setHidden(bar, true);
  }
}

function render(): void {
  renderRecent();
  const list = el('search-results');
  const { results } = search;

  if (search.searching && !search.loadingMore) {
    setHidden(el('search-summary'), true);
    const ytdlp = state.tools?.tools.find(t => t.name === 'ytdlp');
    setHtml(list, !search.pendingQuery ? loadingState(`Searching for “${search.lastQuery}”…`)
      // The banner at the top says what went wrong and offers "Try again".
      : ytdlp?.status === 'error' ? emptyState('clock', `Your search for “${search.pendingQuery}” is waiting`, 'The app couldn’t finish setting up yet (see the message at the top). Your search runs by itself as soon as it’s ready.')
      : loadingState('Getting the downloader ready. Your search runs by itself in a moment…'));
    return;
  }
  if (!results.length) {
    setHidden(el('search-summary'), true);
    setHtml(list, search.error
      ? emptyState('alert', search.error, errorHint(search.errorCode), `<button class="btn btn-secondary" data-action="retry-search">${label('Try again', 'retry')}</button>${codeChip(search.incident)}`, 'bad')
      : search.lastQuery
        ? emptyState('search', `Nothing found for “${search.lastQuery}”`, 'Try different words, or fewer of them.')
        : emptyState('search', 'Find a song to put on your USB', 'Type a song or artist above, or paste a YouTube link or playlist.'));
    return;
  }

  renderSummary();
  const rows: Row[] = results.map((r, i) => ({ key: `${i}|${r.url}`, html: resultRow(r, i) }));
  if (search.loadingMore) {
    rows.push({ key: 'more', html: `<div class="more-results">${loadingState('Loading more results…')}</div>` });
  } else if (!search.fromLink && results.length >= search.count && search.count < MAX_RESULTS) {
    rows.push({ key: 'more', html: '<div class="more-results"><button class="btn btn-secondary" data-action="more-results">More results</button></div>' });
  }
  reconcile(list, rows);
}

export function initSearch(): void {
  defineView('search', { render, onShow: () => setTimeout(() => el('search-input').focus(), 0) });
  const renderIfShown = whenShown('search', render);
  subscribe(['queue', 'backup', 'usb', 'player'], renderIfShown);
  subscribe('tools', () => {
    if (state.tools?.canSearch && search.pendingQuery) {
      const q = search.pendingQuery;
      search.pendingQuery = '';
      void runSearch(q);
    } else if (search.pendingQuery) {
      renderIfShown(); // e.g. setup failed: say so
    }
  });

  el('search-form').addEventListener('submit', e => {
    e.preventDefault();
    void runSearch(el<HTMLInputElement>('search-input').value);
  });
  onAction(el('search-history'), (action, target) => {
    if (action === 'clear-history') { recent = []; savePref('searchHistory', '[]'); renderRecent(); }
    if (action === 'history') void runSearch(target.dataset['q']!);
  });
  onAction(el('search-results'), (action, target) => {
    if (action === 'retry-search') { void runSearch(search.lastQuery); return; }
    if (action === 'more-results') { void runSearch(search.lastQuery, search.count + PAGE); return; }
    const r = search.results[Number(target.closest<HTMLElement>('.row[data-idx]')?.dataset['idx'])];
    if (!r) return;
    if (action === 'preview') {
      if (isPlaying('preview', r.url)) stopPlayer(); // second click stops
      else void playPreview(r.url, r.title, r.thumbnail);
    }
    if (action === 'add') void addSongs([{ url: r.url, title: r.title, thumbnail: r.thumbnail }], target as HTMLButtonElement);
  });
  const addAll = el<HTMLButtonElement>('add-all-btn');
  addAll.addEventListener('click', () =>
    void addSongs(search.results.filter(r => addState(r.url) === 'none').map(r => ({ url: r.url, title: r.title, thumbnail: r.thumbnail })), addAll)
      .then(renderIfShown)); // "All added" stays disabled once the hold is over
  el('show-playlist-btn').addEventListener('click', () => { if (search.playlistUrl) void runSearch(search.playlistUrl); });
}
