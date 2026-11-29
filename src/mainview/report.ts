import { api } from './api';
import { el, setHidden, setText } from './dom';
import { confirmDialog, outcome, run, setLabel, toast } from './ui';
import { state } from './store';

// ============================================================
// "Something not working?" — problem reports. Every problem shown in the
// window carries a code (e.g. D22-7KQ4); clicking it copies the full report.
// Settings has one "Report a problem…" button: its dialog offers the best way
// first (email, when this build has a support address; otherwise copy) and
// the others under "Other ways".
// ============================================================

export async function copyReport(code?: string): Promise<void> {
  const r = await run(() => api.copyReport(code));
  if (r) outcome(r.success, 'Problem report copied. Paste it into an email or message to whoever helps you.', r, 'Couldn’t copy the report.');
}

/**
 * One click: post the report from this (browser) view to the developer's
 * Web3Forms address — their free plan only accepts browser-side sending.
 * Anything going wrong falls back to opening the user's email program.
 */
async function sendReport(code?: string): Promise<void> {
  const viaEmailApp = async (): Promise<void> => {
    const r = await run(() => api.openReportEmail(code));
    if (r) outcome(r.success, 'Your email program opened. Paste the report (Ctrl+V) and press Send.', r, 'Couldn’t open your email program.');
  };
  try {
    const p = await api.getEmailReport(code);
    if (!p.formKey) { await viaEmailApp(); return; }
    const res = await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ access_key: p.formKey, subject: p.subject, from_name: 'USB Music Manager', message: p.report }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = await res.json().catch(() => ({})) as { success?: boolean };
    if (res.ok && j.success) toast('Report sent. Thank you!');
    else await viaEmailApp();
  } catch {
    await viaEmailApp();
  }
}

export async function askEmailReport(): Promise<void> {
  const oneClick = !!state.settings?.support?.oneClick;
  const ok = await confirmDialog({
    title: 'Send a problem report to the developer?',
    body: 'It contains the problem codes, recent errors, the app’s log and the songs involved — not your Windows user name or any passwords.'
      + (oneClick ? ' It is sent by email over the internet.' : ' Your email program opens with a message ready to send.'),
    ok: oneClick ? 'Send report' : 'Open email',
    tone: 'primary',
  });
  if (ok) await sendReport();
}

export async function saveReport(): Promise<void> {
  const r = await run(() => api.saveReport());
  if (r) outcome(!!r.path, 'Report saved to your Desktop. Attach it to an email.', r, 'Couldn’t save the report.');
}

export async function askGithubReport(): Promise<void> {
  const ok = await confirmDialog({
    title: 'Report the problem on GitHub?',
    body: 'Your browser opens a new GitHub issue, already filled in. The full report is copied too: paste it into the box, then click “Submit new issue”. '
      + 'You need a free GitHub account. Everything you post there is public, including song names (your Windows user name is removed).',
    ok: 'Open GitHub',
    tone: 'primary',
  });
  if (!ok) return;
  const r = await run(() => api.reportOnGithub());
  if (r) outcome(r.success, null, r, 'Couldn’t open your browser.');
}

/** What the report dialog offers first: email when this build has a support address, else copying. */
const canEmail = (): boolean => !!state.settings?.support?.email;

/** "Report a problem…": a small dialog with the best way first. */
export function openReportDialog(): void {
  const dlg = el<HTMLDialogElement>('report-dialog');
  const oneClick = !!state.settings?.support?.oneClick;
  const main = el<HTMLButtonElement>('report-main-btn');
  if (canEmail()) {
    setText(el('report-text'), oneClick
      ? 'Send a report to the developer. It’s sent by email over the internet, in one click.'
      : 'Send a report to the developer. Your email program opens with a message ready to send.');
    setLabel(main, oneClick ? 'Send report' : 'Open email');
  } else {
    setText(el('report-text'), 'Copy a report of what went wrong, then paste it into an email or message to whoever helps you.');
    setLabel(main, 'Copy problem report');
  }
  // Copying is the main button when there's no email: don't offer it twice.
  setHidden(el('report-copy-link'), !canEmail());
  if (!dlg.open) dlg.showModal();
  main.focus();
}

function initReportDialog(): void {
  const dlg = el<HTMLDialogElement>('report-dialog');
  dlg.addEventListener('click', e => {
    const b = (e.target as Element).closest<HTMLElement>('[data-report]');
    if (!b) return;
    const how = b.dataset['report'];
    // Close first: the GitHub question and the results (toasts) show without it.
    dlg.close();
    if (how === 'main') void (canEmail() ? sendReport() : copyReport());
    else if (how === 'copy') void copyReport();
    else if (how === 'save') void saveReport();
    else if (how === 'github') void askGithubReport();
    else if (how === 'logs') void run(() => api.openLogsFolder());
  });
}

/** Any problem code anywhere in the window: click → copy the report for it. */
export function initReportChips(): void {
  initReportDialog();
  document.addEventListener('click', e => {
    const chip = (e.target as Element).closest<HTMLElement>('[data-report-code]');
    if (chip) { e.stopPropagation(); void copyReport(chip.dataset['reportCode']); }
  }, true);
}
