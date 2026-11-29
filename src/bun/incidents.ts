/**
 * Problem codes you can read over the phone, plus a full report you can paste.
 *
 * Every failure the user sees gets an incident code like  D22-7KQ4 :
 *
 *   D   where it happened (area)          D = downloading a song
 *   22  what happened (kind/reason)       22 = age-restricted video
 *   7KQ4  this particular occurrence      → full detail in the log + report
 *
 * The first three characters alone identify the scenario exactly (see
 * docs/ERROR_CODES.md). The last four point to the record in app.log and in
 * "Copy problem report", which includes the raw error output, the song, the
 * stick's state and all versions. The suffix alphabet avoids letters and
 * digits that sound or look alike on the phone (0/O, 1/I/L, B/D/P/V, S/F…).
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { release, userInfo } from 'os';
import { DATA_DIR, HOME_DIR } from './paths';
import { JsonStore, isObj, str } from './store';
import { AppError, isCode, userMessage, type ErrorCode, type ErrorReason } from './errors';
import { LOG_FILE, flushLog } from './log';
import type { QueueItem, ToolsStatus, UsbStatus } from '../shared/types';

export type Area =
  | 'S'  // search
  | 'P'  // preview
  | 'D'  // download / convert
  | 'C'  // copy to USB
  | 'U'  // other USB actions (delete, eject, scan, open)
  | 'R'  // repair
  | 'F'  // format
  | 'T'  // tool setup (yt-dlp / ffmpeg / Node.js)
  | 'H'  // History import / export
  | 'A'; // app (update, anything else)

const KIND: Record<ErrorCode, string> = {
  'network': '01', 'tools-not-ready': '05',
  'usb-absent': '10', 'usb-full': '11', 'usb-readonly': '12', 'usb-io': '13', 'usb-unreadable': '15', 'usb-busy': '16',
  'permission': '17', 'cancelled': '18', 'video': '20', 'internal': '40',
};
const REASON: Record<ErrorReason, string> = {
  'stalled': '02', 'bot-check': '03', 'tool-vanished': '06', 'downloader-outdated': '07', 'fat32-4gb': '14',
  'private': '21', 'age': '22', 'removed': '23', 'members': '24', 'live': '25', 'geo': '26', 'no-audio': '27', 'unsupported-url': '28',
  'pc-disk-full': '30',
};
const UNEXPECTED = '99'; // not an AppError: a bug — the log has the stack trace

const ALPHABET = '23456789ACEHJKMNRTWXY'; // phone-safe

export interface Incident {
  code: string;        // e.g. D22-7KQ4
  at: string;          // ISO time
  area: Area;
  kind: string;        // ErrorCode or 'unexpected'
  reason?: string;
  message: string;     // what the user saw
  detail?: string;     // raw tool output / stack (tail)
  context?: Record<string, string>;
}

function normalize(raw: unknown): Incident[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(isObj).map(r => ({
    code: str(r['code']) ?? '?', at: str(r['at']) ?? '', area: (str(r['area']) ?? 'A') as Area,
    kind: str(r['kind']) ?? '', reason: str(r['reason']), message: str(r['message']) ?? '',
    detail: str(r['detail']),
    context: isObj(r['context']) ? Object.fromEntries(Object.entries(r['context']).filter(([, v]) => typeof v === 'string')) as Record<string, string> : undefined,
  })).filter(i => i.at !== '');
}

const store = new JsonStore<Incident[]>(join(DATA_DIR, 'incidents.json'), () => [], normalize, 1000);

function suffix(): string {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return [...b].map(x => ALPHABET[x % ALPHABET.length]).join('');
}

/** The scenario part of a code, e.g. "D22". */
export function scenarioCode(area: Area, err: unknown): string {
  if (!(err instanceof AppError)) return `${area}${UNEXPECTED}`;
  return `${area}${(err.reason && REASON[err.reason]) ?? KIND[err.code] ?? UNEXPECTED}`;
}

export type IncidentContext = Record<string, string | number | undefined>;

/**
 * Record a failure the user is about to see. Returns the code to show.
 * Cancellations are not problems and get no code.
 */
export function recordIncident(area: Area, err: unknown, context: IncidentContext = {}, shownMessage?: string): string | undefined {
  if (isCode(err, 'cancelled')) return undefined;
  const code = `${scenarioCode(area, err)}-${suffix()}`;
  const message = shownMessage ?? (err instanceof Error ? err.message : String(err));
  const detail = err instanceof AppError ? err.detail : err instanceof Error ? err.stack : undefined;
  const ctx = Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
  const incident: Incident = {
    code, at: new Date().toISOString(), area,
    kind: err instanceof AppError ? err.code : 'unexpected',
    reason: err instanceof AppError ? err.reason : undefined,
    message, detail: detail?.slice(-4000), context: ctx,
  };
  console.error(`[incident ${code}] ${incident.kind}${incident.reason ? '/' + incident.reason : ''}: ${message} ${JSON.stringify(ctx)}${detail ? `\n  detail: ${detail.slice(-1500).replace(/\n/g, '\n  ')}` : ''}`);
  store.update(list => { list.unshift(incident); list.length = Math.min(list.length, 50); });
  return code;
}

/**
 * A failure the user will see: the plain-language message (see userMessage)
 * plus its problem code. `action` names what was being done, for the log.
 */
export function reportProblem(area: Area, err: unknown, action: string, context: IncidentContext = {}): { error: string; incident?: string } {
  const error = userMessage(err, action);
  return { error, incident: recordIncident(area, err, { action, ...context }, error) };
}

// --------------------------------------------------------------------------
// Problem report
// --------------------------------------------------------------------------

export interface ReportSources {
  appVersion: () => string;
  tools: () => ToolsStatus;
  usb: () => UsbStatus;
  queue: () => QueueItem[];
}
let sources: ReportSources | null = null;
export function setReportSources(s: ReportSources): void { sources = s; }

/** Hide the Windows user name / home folder (it's personal and never needed). */
function redact(text: string): string {
  let out = text;
  let user = '';
  try { user = userInfo().username; } catch { /* ignore */ }
  if (HOME_DIR.length > 1) out = out.split(HOME_DIR).join('%USERPROFILE%').split(HOME_DIR.replace(/\\/g, '/')).join('%USERPROFILE%');
  if (user && user.length > 2) out = out.replace(new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<user>');
  return out;
}

const gb = (n?: number) => (n === undefined ? '?' : `${(n / 1e9).toFixed(2)} GB`);

/** A self-contained text report (≈ 20–40 KB), newest problems first. `focus` puts one code at the top. */
export function buildReport(focus?: string): string {
  flushLog();
  const incidents = [...store.get()];
  if (focus) incidents.sort((a, b) => (a.code === focus ? -1 : b.code === focus ? 1 : 0));
  const L: string[] = [];
  L.push('USB Music Manager — problem report');
  L.push(`Codes: ${incidents.slice(0, 5).map(i => i.code).join(', ') || 'none'}`);
  L.push(`App ${sources?.appVersion() ?? '?'} · ${process.platform} ${release()} ${process.arch} · ${new Date().toISOString()}`);
  try {
    const t = sources?.tools();
    if (t) L.push(`Downloader: ${t.tools.map(x => `${x.name} ${x.version ?? '-'} [${x.status}${x.channel ? ', ' + x.channel : ''}${x.source === 'system' ? ', system' : ''}]${x.error ? ' ' + x.error : ''}`).join(' · ')}`);
    const u = sources?.usb();
    if (u) L.push(`USB: ${u.phase}${u.activity ? '/' + u.activity : ''} · ${u.drive ? `${u.drive.fsType || '?'} · ${gb(u.drive.freeBytes)} free of ${gb(u.drive.totalBytes)} · readable ${u.drive.readable} · readOnly ${!!u.drive.readOnly}` : 'no drive'} · drives attached ${u.drives.length} · health ${u.health?.state ?? '-'}${u.health ? ' (' + u.health.summary + ')' : ''}`);
    const q = sources?.queue();
    if (q) {
      const counts: Record<string, number> = {};
      for (const i of q) counts[i.status] = (counts[i.status] ?? 0) + 1;
      L.push(`Queue: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') || 'empty'}`);
    }
  } catch (e) { L.push(`(state unavailable: ${String(e)})`); }

  L.push('', '--- Recent problems (newest first) ---');
  for (const i of incidents.slice(0, 15)) {
    L.push(`[${i.code}] ${i.at}  area ${i.area} · ${i.kind}${i.reason ? '/' + i.reason : ''}`);
    L.push(`  shown: ${i.message}`);
    if (i.context && Object.keys(i.context).length) L.push(`  context: ${Object.entries(i.context).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
    if (i.detail) L.push(`  detail:\n    ${i.detail.slice(-1500).split('\n').join('\n    ')}`);
  }
  if (!incidents.length) L.push('(none recorded)');

  L.push('', '--- Log (last 150 lines) ---');
  try {
    const log = readFileSync(LOG_FILE, 'utf-8').split('\n').slice(-151).map(l => (l.length > 400 ? l.slice(0, 400) + '…' : l));
    L.push(...log);
  } catch { L.push('(no log file yet)'); }
  return redact(L.join('\n'));
}
