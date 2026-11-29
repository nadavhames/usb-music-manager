/**
 * The app's own version and self-update (Electrobun Updater). Dev builds
 * have no update channel: checks report `installed: false` instead of failing.
 */

import { Updater } from 'electrobun/bun';

let version = 'dev';

/** The running version; 'dev' until the local build info has been read. */
export const appVersion = (): string => version;

async function localInfo() {
  const info = await Updater.getLocalInfo();
  version = info.version || version;
  return info;
}

let loading: Promise<void> | null = null;

/**
 * Read the version from the local build info (no network). Never throws, and
 * waits at most `waitMs`: callers such as getSettings must not stall on it.
 */
export async function loadAppVersion(waitMs = 1_000): Promise<string> {
  loading ??= localInfo().then(() => {}, e => {
    loading = null; // try again next time
    console.warn('[update] no local build info (normal for dev builds):', e instanceof Error ? e.message : e);
  });
  await Promise.race([loading, Bun.sleep(waitMs)]);
  return version;
}

export interface UpdateCheck { installed: boolean; available: boolean; version?: string }

/** Ask the update server whether a newer version exists. Throws on network/updater errors. */
export async function checkForAppUpdate(): Promise<UpdateCheck> {
  const info = await localInfo();
  if (!info.baseUrl || info.channel === 'dev') return { installed: false, available: false };
  const res = await Updater.checkForUpdate();
  return { installed: true, available: !!res?.updateAvailable, version: res?.updateAvailable ? res.version || 'new version' : undefined };
}

/**
 * Download the update and, once it is ready, restart into it. `beforeRestart`
 * runs first (wait for the stick to be idle, stop work, flush data).
 */
export async function installAppUpdate(beforeRestart: () => Promise<void>): Promise<void> {
  await Updater.downloadUpdate();
  if (!Updater.updateInfo()?.updateReady) return;
  await beforeRestart();
  await Updater.applyUpdate();
}
