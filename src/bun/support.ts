/**
 * Getting a problem report to the developer: clipboard, a file on the
 * Desktop, a pre-filled GitHub issue, or an email (docs/ERROR_CODES.md →
 * Sending reports). The report itself is built in incidents.ts.
 *
 * Links have length limits, so they carry a summary and the full report is
 * put on the clipboard for the user to paste.
 */

import { BuildConfig, Utils } from 'electrobun/bun';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { buildReport } from './incidents';
import { userFolder } from './paths';

/** Build-time support contact (see electrobun.config.ts → runtime). */
const runtimeCfg = (BuildConfig.getSync().runtime ?? {}) as Record<string, unknown>;
const SUPPORT_EMAIL = typeof runtimeCfg['supportEmail'] === 'string' && /@/.test(runtimeCfg['supportEmail']) ? runtimeCfg['supportEmail'] : '';
const REPORT_FORM_KEY = typeof runtimeCfg['reportFormKey'] === 'string' ? runtimeCfg['reportFormKey'] : '';

/** Where "Report on GitHub" opens a pre-filled new issue (this app's repository). */
const ISSUES_URL = 'https://github.com/nadavhames/usb-music-manager/issues/new';

/** What the UI may offer: "Email the developer", and whether it can send by itself. */
export const supportOptions = { email: !!SUPPORT_EMAIL, oneClick: !!(SUPPORT_EMAIL && REPORT_FORM_KEY) };

/** The code and message of the report's first (focused) problem. */
function firstProblem(report: string): { code?: string; shown?: string } {
  const m = report.match(/^\[([A-Z0-9-]+)\][^\n]*\n\s+shown: ([^\n]*)/m);
  return { code: m?.[1], shown: m?.[2] };
}

function reportSubject(report: string, code?: string): string {
  const first = firstProblem(report);
  return `USB Music problem ${first.code ?? code ?? ''}: ${first.shown ?? 'report'}`.slice(0, 140);
}

export function copyReport(code?: string): void {
  Utils.clipboardWriteText(buildReport(code));
}

/** Save the report on the Desktop (to attach to an email) and show it. Returns the path. */
export function saveReportToDesktop(code?: string): string {
  const path = join(userFolder('Desktop'), `USB Music problem report${code ? ' ' + code : ''}.txt`);
  writeFileSync(path, buildReport(code), 'utf-8');
  Utils.showItemInFolder(path);
  return path;
}

/** Open a pre-filled GitHub issue; the full report goes to the clipboard. */
export function openGithubIssue(code?: string): boolean {
  const report = buildReport(code);
  Utils.clipboardWriteText(report);
  const summary = report.split('\n--- Log')[0]!.slice(0, 3500);
  const first = firstProblem(summary);
  const title = `[${first.code ?? code ?? 'problem'}] ${first.shown ?? 'Problem report'}`.slice(0, 120);
  const body = `<!-- Paste the full report (already copied to your clipboard) below this line, then click "Submit new issue". -->\n\n\n<details><summary>Summary</summary>\n\n\`\`\`\n${summary}\n\`\`\`\n</details>\n`;
  return Utils.openExternal(`${ISSUES_URL}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`);
}

/** What the UI needs to send the report itself (one-click) or to fall back to the mail app. */
export function emailReport(code?: string): { subject: string; report: string; formKey?: string } {
  const report = buildReport(code);
  return { subject: reportSubject(report, code), report, formKey: REPORT_FORM_KEY || undefined };
}

/**
 * Open the user's mail app addressed to the developer; the full report goes
 * to the clipboard. Only offered when `supportOptions.email` is set.
 */
export function openReportEmail(code?: string): boolean {
  const report = buildReport(code);
  Utils.clipboardWriteText(report);
  // mailto links are short on Windows (~2,000 chars).
  const summary = report.split('\n--- Recent problems')[0]!.slice(0, 900);
  const body = `Please describe what you were doing:\n\n\n--- Paste the full report below (it is already copied — press Ctrl+V) ---\n\n\n${summary}`;
  return Utils.openExternal(`mailto:${encodeURIComponent(SUPPORT_EMAIL)}?subject=${encodeURIComponent(reportSubject(report, code))}&body=${encodeURIComponent(body)}`);
}
