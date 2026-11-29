import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { checkUsbHealth, checkAudioFile, legacySanitize } from '../src/bun/health';
import { repairUsb } from '../src/bun/repair';
import { scanAudioFiles, type DriveInternal } from '../src/bun/usb';
import type { BackupSong } from '../src/shared/types';

/** A plausible MP3: ID3 tag + frames of non-zero data. */
function goodMp3(kb = 64): Buffer {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 20, ...new Array(20).fill(0)]);
  const frames = Buffer.alloc(kb * 1024);
  for (let i = 0; i < frames.length; i += 418) { frames[i] = 0xff; frames[i + 1] = 0xfb; frames[i + 2] = 0x90; for (let j = 3; j < 418 && i + j < frames.length; j++) frames[i + j] = (i + j) % 251 + 1; }
  return Buffer.concat([id3, frames]);
}

function stick(): { root: string; drive: DriveInternal } {
  const root = mkdtempSync(join(tmpdir(), 'umm-stick-'));
  return { root, drive: { id: 'vol-test', path: root, label: 'T', fsType: 'FAT32', totalBytes: 1e9, freeBytes: 5e8, readable: true } };
}

const hist = (title: string, filename = `${title}.mp3`): BackupSong =>
  ({ id: `h-${title}`, title, youtubeUrl: `https://youtu.be/${title.padEnd(11, 'x').slice(0, 11)}`, filename, downloadedAt: new Date().toISOString() });

describe('checkAudioFile', () => {
  test('accepts a valid mp3, rejects broken ones', async () => {
    const { root } = stick();
    const ok = join(root, 'ok.mp3'); writeFileSync(ok, goodMp3());
    const zero = join(root, 'zero.mp3'); writeFileSync(zero, Buffer.alloc(100_000));
    const tailZero = join(root, 'tail.mp3'); writeFileSync(tailZero, Buffer.concat([goodMp3(), Buffer.alloc(40_000)]));
    const junk = join(root, 'junk.mp3'); writeFileSync(junk, Buffer.alloc(50_000, 0x41));
    expect(await checkAudioFile(ok, goodMp3().length)).toBeNull();
    expect(await checkAudioFile(zero, 100_000)).toMatch(/no music/);
    expect(await checkAudioFile(tailZero, goodMp3().length + 40_000)).toMatch(/end of the song/);
    expect(await checkAudioFile(junk, 50_000)).toMatch(/not a valid MP3/);
    expect(await checkAudioFile(join(root, 'none.mp3'), 0)).toMatch(/empty/);
  });
});

describe('USB health check + repair (old-version stick)', () => {
  test('finds leftovers, interrupted conversions, fragments; repair fixes them and re-queues damaged songs', async () => {
    const { root, drive } = stick();
    // Good song written by old version (legacy name: ':' → '_')
    writeFileSync(join(root, 'AC_DC - Thunder.mp3'), goodMp3());
    // Interrupted conversion: mp3 + its .webm source left behind
    writeFileSync(join(root, 'Half Done.mp3'), goodMp3());
    writeFileSync(join(root, 'Half Done.webm'), Buffer.alloc(30_000, 1));
    // Never-flushed song (zeros)
    writeFileSync(join(root, 'Zeroed.mp3'), Buffer.alloc(200_000));
    // Unknown damaged song not in history
    writeFileSync(join(root, 'Mystery.mp3'), Buffer.alloc(50_000, 0x41));
    // Leftovers
    writeFileSync(join(root, 'Next.webm.part'), 'x');
    writeFileSync(join(root, 'AC_DC - Thunder.webp'), 'thumb');
    // User's own picture that must NOT be touched
    writeFileSync(join(root, 'holiday.jpg'), 'mine');
    // chkdsk fragments
    mkdirSync(join(root, 'FOUND.000'));
    writeFileSync(join(root, 'FOUND.000', 'FILE0000.CHK'), goodMp3());
    writeFileSync(join(root, 'FOUND.000', 'FILE0001.CHK'), Buffer.alloc(5000, 7));

    const history = [hist('AC/DC - Thunder', 'AC/DC - Thunder.mp3'), hist('Half Done'), hist('Zeroed')];
    const stats = { errors: 0 };
    const songs = await scanAudioFiles(root, stats);
    const { health, historyFixes } = await checkUsbHealth(drive, songs, stats.errors, history, [], new AbortController().signal);

    expect(health.knownDrive).toBe(true);
    expect(health.state).toBe('damaged');
    expect(health.fsErrors).toBe(false);
    expect(historyFixes).toEqual([{ id: 'h-AC/DC - Thunder', filename: 'AC_DC - Thunder.mp3' }]);
    expect(health.junk.sort()).toEqual(['AC_DC - Thunder.webp', 'Half Done.webm', 'Next.webm.part']);
    expect(health.damaged.map(d => [d.relPath, !!d.historyId]).sort()).toEqual([['Half Done.mp3', true], ['Mystery.mp3', false], ['Zeroed.mp3', true]]);
    expect(health.recoverable).toEqual(['FOUND.000/FILE0000.CHK']);

    const queued: { historyId: string; replaceRelPath: string }[] = [];
    const res = await repairUsb(drive, health, {
      setStep: () => {},
      redetect: async () => ({ state: 'readable' as const, drive }),
      recheck: async () => health,
      requeueReplacements: items => { queued.push(...items); return items.length; },
    });
    expect(res.success).toBe(true);
    // Damaged songs are NOT deleted up front — fresh copies replace them once safely on the stick.
    expect(queued.map(q => [q.historyId, q.replaceRelPath]).sort()).toEqual([['h-Half Done', 'Half Done.mp3'], ['h-Zeroed', 'Zeroed.mp3']]);
    const left = readdirSync(root).sort();
    for (const keep of ['AC_DC - Thunder.mp3', 'holiday.jpg', 'Mystery.mp3', 'Half Done.mp3', 'Zeroed.mp3']) expect(left).toContain(keep);
    expect(left).toContain('Recovered song 01.mp3'); // fragment recovered
    expect(left).not.toContain('Next.webm.part');
    expect(left).not.toContain('Half Done.webm');
    expect(left).not.toContain('AC_DC - Thunder.webp');
    expect(existsSync(join(root, 'FOUND.000', 'FILE0001.CHK'))).toBe(true); // non-audio fragment kept
    expect(res.summary).toMatch(/Mystery\.mp3/);
  });

  test('never treats audio files or unrelated pictures as junk', async () => {
    const { root, drive } = stick();
    writeFileSync(join(root, 'Song.mp3'), goodMp3());
    writeFileSync(join(root, 'Song.m4a'), Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(40_000, 3)]));
    writeFileSync(join(root, 'Song.jpg'), 'cover I made');
    writeFileSync(join(root, 'leftover.part'), 'x'); // makes it a "known" stick
    const songs = await scanAudioFiles(root);
    const { health } = await checkUsbHealth(drive, songs, 0, [], [], new AbortController().signal);
    expect(health.junk).toEqual(['leftover.part']); // Song.jpg is not in History → left alone
  });

  test('two History entries with the same title never claim the same file', async () => {
    const { root, drive } = stick();
    writeFileSync(join(root, 'Intro.mp3'), goodMp3());
    const history = [hist('Intro'), { ...hist('Intro', 'Intro (2).mp3'), id: 'h-Intro-2' }];
    const songs = await scanAudioFiles(root);
    const { historyFixes } = await checkUsbHealth(drive, songs, 0, history, [], new AbortController().signal);
    expect(historyFixes).toEqual([]);
  });

  test('recovers chkdsk fragments saved in the root as FILEnnnn.CHK', async () => {
    const { root, drive } = stick();
    writeFileSync(join(root, 'FILE0003.CHK'), goodMp3());
    const { health } = await checkUsbHealth(drive, [], 0, [], [], new AbortController().signal);
    expect(health.recoverable).toEqual(['FILE0003.CHK']);
    await repairUsb(drive, health, { setStep: () => {}, redetect: async () => ({ state: 'readable' as const, drive }), recheck: async () => health, requeueReplacements: () => 0 });
    expect(readdirSync(root)).toEqual(['Recovered song 01.mp3']);
  });

  test('a clean stick reports ok and never flags the user’s own files', async () => {
    const { root, drive } = stick();
    writeFileSync(join(root, 'Song.mp3'), goodMp3());
    writeFileSync(join(root, 'video.webm'), 'mine');
    const songs = await scanAudioFiles(root);
    const { health } = await checkUsbHealth(drive, songs, 0, [], [], new AbortController().signal);
    expect(health.state).toBe('ok');
    expect(health.junk).toEqual([]);
  });

  test('unreadable drive is reported, not hidden', async () => {
    const drive: DriveInternal = { id: 'letter-E', path: 'E:\\', label: 'SanDisk', fsType: 'RAW', totalBytes: 0, freeBytes: 0, readable: false, problem: 'RAW' };
    const { health } = await checkUsbHealth(drive, [], 0, [], [], new AbortController().signal);
    expect(health.state).toBe('unreadable');
  });

  test('legacySanitize matches the old version', () => {
    expect(legacySanitize('AC/DC:  Live?')).toBe('AC_DC_ Live_');
  });
});

describe('health-check cache', () => {
  test('unchanged files are not re-read; changed ones are', async () => {
    const { root, drive } = stick();
    writeFileSync(join(root, 'A.mp3'), goodMp3());
    writeFileSync(join(root, 'B.mp3'), Buffer.alloc(100_000)); // damaged
    const songs = await scanAudioFiles(root);
    const first = await checkUsbHealth(drive, songs, 0, [], [], new AbortController().signal);
    expect(Object.keys(first.verdicts).sort()).toEqual(['a.mp3', 'b.mp3']);
    // Pretend A was judged damaged last time: a cache hit must be trusted (no re-read)…
    const fake = { ...first.verdicts, 'a.mp3': { ...first.verdicts['a.mp3']!, reason: 'cached verdict' } };
    const second = await checkUsbHealth(drive, songs, 0, [], [], new AbortController().signal, async () => {}, fake);
    expect(second.health.damaged.map(d => d.reason)).toContain('cached verdict');
    // …but a file whose size changed is checked again.
    writeFileSync(join(root, 'A.mp3'), Buffer.concat([goodMp3(), goodMp3()]));
    const third = await checkUsbHealth(drive, await scanAudioFiles(root), 0, [], [], new AbortController().signal, async () => {}, fake);
    expect(third.health.damaged.map(d => d.relPath)).toEqual(['B.mp3']);
  });
});
