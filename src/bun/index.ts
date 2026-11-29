/**
 * Entry point. Only the single-instance check happens here; the app itself
 * is loaded afterwards so a second launch never touches the first one's data
 * (queue recovery at load time would otherwise delete its in-progress files).
 */

import './log'; // first: capture everything to the log file
import { acquireInstanceLock } from './instance';

if (acquireInstanceLock()) {
  void import('./app');
} else {
  console.log('[main] already running — asked the open window to come to the front');
  process.exit(0);
}
