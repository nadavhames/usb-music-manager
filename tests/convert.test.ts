import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { audioFilters, encodeMp3, ffmpegArgs, parseMeta } from '../src/bun/convert';
import { downloadOutcome } from '../src/bun/ytdlp';

const ALL = { evenVolume: true, skipNonMusic: true };
const NONE = { evenVolume: false, skipNonMusic: false };

describe('convert: tags', () => {
  test('prefers track/artist, falls back to title/uploader without " - Topic" / VEVO', () => {
    expect(parseMeta(JSON.stringify({ title: 'Adele - Hello (Official Video)', track: 'Hello', artist: 'Adele', upload_date: '20151022' })))
      .toEqual({ title: 'Hello', artist: 'Adele', album: undefined, year: '2015' });
    expect(parseMeta(JSON.stringify({ title: 'Song', uploader: 'Some Band - Topic' })).artist).toBe('Some Band');
    expect(parseMeta(JSON.stringify({ title: 'Song', uploader: 'AdeleVEVO' })).artist).toBe('Adele');
    expect(parseMeta(JSON.stringify({ title: 'Song', artists: ['A', 'B'], release_year: 1999 }))).toMatchObject({ artist: 'A, B', year: '1999' });
  });
  test('garbage → no tags, never throws', () => {
    expect(parseMeta('not json')).toEqual({ title: undefined, artist: undefined, album: undefined, year: undefined });
    expect(parseMeta('NA')).toEqual({ title: undefined, artist: undefined, album: undefined, year: undefined });
  });
});

describe('convert: ffmpeg arguments', () => {
  test('filters follow the options', () => {
    expect(audioFilters(NONE)).toBe('');
    expect(audioFilters({ evenVolume: true, skipNonMusic: false })).toStartWith('loudnorm=');
    expect(audioFilters(ALL)).toMatch(/^silenceremove=.*stop_periods=-1.*,loudnorm=/);
  });
  test('player-friendly output: 44.1 kHz, ID3v2.3 + v1, no chapters, small art', () => {
    const a = ffmpegArgs('in.webm', 'cover.jpg', 'out.mp3', { title: 'T', artist: 'A' }, ALL);
    const after = (flag: string) => a[a.indexOf(flag) + 1];
    expect(after('-ar')).toBe('44100');
    expect(after('-id3v2_version')).toBe('3');
    expect(after('-write_id3v1')).toBe('1');
    expect(after('-map_chapters')).toBe('-1');
    expect(after('-vf')).toContain('min(500,iw)');
    expect(a).not.toContain('-frames:v'); // would end the output after one packet
    expect(a).toContain('title=T');
    expect(a.at(-1)).toBe('out.mp3');
  });
  test('no thumbnail → no picture stream; no filters → no -af', () => {
    const a = ffmpegArgs('in.webm', null, 'out.mp3', {}, NONE);
    expect(a).not.toContain('-af');
    expect(a.filter(x => x === '-map')).toHaveLength(1);
  });
});

describe('download outcome (SponsorBlock never costs the song)', () => {
  const sbErr = 'ERROR: Preprocessing: Unable to communicate with SponsorBlock API: HTTP Error 503';
  test('success', () => expect(downloadOutcome(0, '', true, true)).toBe('ok'));
  test('SponsorBlock API down, file produced → keep uncut', () => expect(downloadOutcome(1, sbErr, true, true)).toBe('uncut'));
  test('cut failed, no file → retry without SponsorBlock', () =>
    expect(downloadOutcome(1, 'ERROR: Postprocessing: Cannot cut video since the real and expected durations mismatch', false, true)).toBe('retry-uncut'));
  test('a real error alongside → fail', () => expect(downloadOutcome(1, `${sbErr}\nERROR: [youtube] x: Private video`, true, true)).toBe('fail'));
  test('SponsorBlock off → any error fails', () => expect(downloadOutcome(1, sbErr, true, false)).toBe('fail'));
  test('no ERROR line at all → fail', () => expect(downloadOutcome(1, 'Killed', false, true)).toBe('fail'));
});

// Real encode when ffmpeg is installed (dev machines; skipped otherwise).
const ffmpeg = Bun.which('ffmpeg');
describe.if(!!ffmpeg)('convert: real encode', () => {
  test('trims silence, levels loudness, writes ID3v2.3 at 44.1 kHz with small art', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'umm-enc-'));
    try {
      const src = join(dir, 'src.webm'), thumb = join(dir, 'thumb.jpg'), out = join(dir, 'out.mp3');
      // 2 s silence + 4 s quiet tone + 1 s gap + 3 s tone + 4 s silence
      Bun.spawnSync([ffmpeg!, '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=4',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1', '-f', 'lavfi', '-i', 'sine=f=660:r=48000:d=3',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=4',
        '-filter_complex', '[1]volume=0.05,aformat=channel_layouts=stereo[a];[3]aformat=channel_layouts=stereo[b];[0][a][2][b][4]concat=n=5:v=0:a=1',
        '-c:a', 'libopus', src]);
      Bun.spawnSync([ffmpeg!, '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=1280x720:d=1', '-frames:v', '1', thumb]);
      if (!existsSync(src) || !existsSync(thumb)) return; // ffmpeg without lavfi/libopus: nothing to test with
      await encodeMp3({ ffmpegDir: dirname(ffmpeg!), src, thumb, out, meta: { title: 'T', artist: 'A' }, sound: ALL, signal: new AbortController().signal });
      expect([...readFileSync(out).subarray(0, 4)]).toEqual([0x49, 0x44, 0x33, 0x03]); // "ID3" v2.3
      const probe = Bun.spawnSync([Bun.which('ffprobe') ?? 'ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=codec_name,sample_rate,width', '-of', 'json', out]);
      const info = JSON.parse(probe.stdout.toString());
      const duration = Number(info.format.duration);
      expect(duration).toBeGreaterThan(8.5);  // music kept (7 s of tone + 1 s gap)
      expect(duration).toBeLessThan(11);      // 2 s lead + most of the 4 s tail gone
      expect(info.streams.find((s: { codec_name: string }) => s.codec_name === 'mp3').sample_rate).toBe('44100');
      expect(info.streams.find((s: { codec_name: string }) => s.codec_name === 'mjpeg').width).toBe(500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
