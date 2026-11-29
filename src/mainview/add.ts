import { api, type NewSong } from './api';
import { plural } from './format';
import { run, toast } from './ui';

/** Add songs to Downloads (from search results, the player bar or History) and say what happened. */
export async function addSongs(songs: NewSong[]): Promise<void> {
  if (!songs.length) { toast('Everything here is already added.'); return; }
  const r = await run(() => api.add(songs));
  if (!r) return;
  const already = r.skipped ? ` (${r.skipped} already added)` : '';
  if (r.added === 1 && songs.length === 1) toast(`Added “${songs[0]!.title}”`);
  else if (r.added) toast(`Added ${plural(r.added, 'song')}${already}`);
  else toast('Already in your downloads');
}
