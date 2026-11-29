import { describe, expect, test } from 'bun:test';
import { recordIncident, scenarioCode, buildReport, setReportSources } from '../src/bun/incidents';
import { AppError } from '../src/bun/errors';
import { classifyFailure } from '../src/bun/ytdlp';

describe('problem codes', () => {
  test('scenario part is exact and stable', () => {
    expect(scenarioCode('D', classifyFailure('ERROR: [youtube] x: Sign in to confirm your age'))).toBe('D22');
    expect(scenarioCode('D', classifyFailure('ERROR: Private video'))).toBe('D21');
    expect(scenarioCode('C', new AppError('usb-full', 'full'))).toBe('C11');
    expect(scenarioCode('C', new AppError('usb-io', 'big', undefined, 'fat32-4gb'))).toBe('C14');
    expect(scenarioCode('A', new TypeError('boom'))).toBe('A99'); // a bug
  });
  test('full code is phone-friendly and cancellations get none', () => {
    const code = recordIncident('D', classifyFailure('ERROR: Private video'), { song: 'X' })!;
    expect(code).toMatch(/^D21-[23456789ACEHJKMNRTWXY]{4}$/);
    expect(recordIncident('D', new AppError('cancelled', 'Cancelled.'))).toBeUndefined();
  });
  test('report puts the asked-for code first and hides the Windows user name', () => {
    setReportSources({
      appVersion: () => '0.1.0',
      tools: () => ({ ready: true, canSearch: true, tools: [] }),
      usb: () => ({ phase: 'absent', activity: null, healthRunning: false, drives: [], songsVersion: 0 }),
      queue: () => [],
    });
    const a = recordIncident('C', new AppError('usb-io', 'I/O', `failed at ${process.env['HOME']}/x`))!;
    recordIncident('S', new AppError('network', 'net'));
    const report = buildReport(a);
    expect(report).toContain('USB Music Manager — problem report');
    expect(report.indexOf(`[${a}]`)).toBeLessThan(report.indexOf('[S01-'));
    if (process.env['HOME'] && process.env['HOME'].length > 1) expect(report).not.toContain(`${process.env['HOME']}/x`);
  });
});
