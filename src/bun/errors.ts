/**
 * Error handling conventions
 *
 *  - Code that knows WHY something failed throws an AppError with a short,
 *    plain-language `message` meant for the user, an optional `code` the UI
 *    or callers can branch on, and the raw `detail` (tool output, errno…)
 *    for logs and the "details" disclosure.
 *  - Anything else that escapes is a bug or an unexpected OS error: it is
 *    logged in full and shown to the user as a generic message.
 *  - RPC handlers never throw; they return { success: false, error } built
 *    with `userMessage()`.
 */

export type ErrorCode =
  | 'usb-absent'        // no stick / stick removed mid-operation
  | 'usb-busy'          // another USB operation is running
  | 'usb-full'
  | 'usb-readonly'
  | 'usb-unreadable'
  | 'usb-io'            // read/write error on the stick
  | 'tools-not-ready'   // yt-dlp/ffmpeg/node still installing
  | 'network'
  | 'video'             // problem with the specific video (private, removed, …)
  | 'cancelled'
  | 'permission'        // user declined the Windows admin prompt
  | 'internal';

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly detail?: string;
  /** Finer reason within `code` (e.g. 'private', 'age') — becomes part of the incident code. */
  readonly reason?: ErrorReason;
  constructor(code: ErrorCode, message: string, detail?: string, reason?: ErrorReason) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.detail = detail;
    this.reason = reason;
  }
}

/** Finer-grained reasons; see docs/ERROR_CODES.md for the number each maps to. */
export type ErrorReason =
  | 'stalled' | 'bot-check'
  | 'private' | 'age' | 'removed' | 'members' | 'live' | 'geo' | 'no-audio' | 'unsupported-url'
  | 'pc-disk-full' | 'fat32-4gb' | 'tool-vanished'
  | 'downloader-outdated';  // YouTube changed; yt-dlp needs an update

/** Reasons that are about the video itself: a newer yt-dlp can't fix these. */
export const VIDEO_REASONS: ReadonlySet<ErrorReason> = new Set(['private', 'age', 'removed', 'members', 'live', 'geo', 'unsupported-url']);

/** Is `e` an AppError with one of these codes? */
export const isCode = (e: unknown, ...codes: ErrorCode[]): e is AppError => e instanceof AppError && codes.includes(e.code);

/** The code callers and the UI branch on; anything that isn't an AppError is 'internal'. */
export const errorCode = (e: unknown): ErrorCode => (e instanceof AppError ? e.code : 'internal');

/** The errno code of a Node/Bun system error (ENOENT, EPERM…), if it is one. */
export function errnoCode(e: unknown): string | undefined {
  if (e instanceof AppError || typeof e !== 'object' || e === null) return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export const cancelledError = (message = 'Cancelled.') => new AppError('cancelled', message);

export const usbRemovedError = (detail?: string) =>
  new AppError('usb-absent', 'The USB was removed. Plug it back in and the app carries on.', detail);

/** Map a Node/Bun fs error from an operation on the USB to an AppError. */
export function usbFsError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const code = errnoCode(e);
  const detail = e instanceof Error ? `${code ?? ''} ${e.message}`.trim() : String(e);
  switch (code) {
    case 'ENOSPC': return new AppError('usb-full', 'Your USB is full, or its folder can’t hold more files.', detail);
    case 'EFBIG': return new AppError('usb-io', 'This song is too big for your USB. Its format (FAT32) allows at most 4 GB per file.', detail, 'fat32-4gb');
    case 'ENOENT': case 'ENODEV': case 'ENXIO': case 'ENOTDIR':
      return usbRemovedError(detail);
    case 'EROFS': case 'EACCES': case 'EPERM':
      return new AppError('usb-readonly', 'Your USB is locked (write-protected). Slide the lock switch on its side, then plug it in again.', detail);
    case 'EIO':
      return new AppError('usb-io', 'Your USB reported a read or write error. In “My songs”, open the ⋯ menu and choose Check this USB for problems.', detail);
    default:
      return new AppError('usb-io', 'Couldn’t reach your USB. Unplug it, plug it back in and try again.', detail);
  }
}

/** The text to show the user for any thrown value. Logs unexpected errors. */
export function userMessage(e: unknown, context = 'operation'): string {
  if (e instanceof AppError) return e.message;
  console.error(`[error] unexpected failure during ${context}:`, e);
  return 'Something went wrong. Try again.';
}
