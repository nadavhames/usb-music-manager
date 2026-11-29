import { api, type NewSong } from './api';
import { plural, videoKey } from './format';
import { run, toast } from './ui';

/** After an add, its button stays disabled this long, so a double click adds once. */
const HOLD_MS = 1000;
/** Songs being added right now (by video id): a second click while the first is on its way is ignored. */
const adding = new Set<string>();

/**
 * Add songs to Downloads (from search results, the player bar or “My songs”)
 * and say what happened. With `button`, it shows busy and stays disabled
 * briefly; the promise settles once the button is usable again, so a caller
 * can re-render the button's own state.
 */
export async function addSongs(songs: NewSong[], button?: HTMLButtonElement): Promise<void> {
  if (!songs.length) { toast('Everything here is already added.'); return; }
  const fresh = songs.filter(s => !adding.has(videoKey(s.url)));
  if (!fresh.length) return; // the first click is still on its way
  const keys = fresh.map(s => videoKey(s.url));
  for (const k of keys) adding.add(k);
  let r: Awaited<ReturnType<typeof api.add>> | undefined;
  try {
    r = await run(() => api.add(fresh), { button, holdMs: HOLD_MS });
  } finally {
    for (const k of keys) adding.delete(k);
  }
  if (r) {
    const already = r.skipped ? ` (${r.skipped} already added)` : '';
    if (r.added === 1 && fresh.length === 1) toast(`Added “${fresh[0]!.title}”`);
    else if (r.added) toast(`Added ${plural(r.added, 'song')}${already}`);
    else toast('Already in “Downloads”');
  }
  if (button) await new Promise(done => setTimeout(done, HOLD_MS));
}
