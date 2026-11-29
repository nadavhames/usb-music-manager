// Point every app data directory at a throwaway temp folder BEFORE any app
// module is imported, so tests never touch a real install.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const root = mkdtempSync(join(tmpdir(), 'umm-test-'));
for (const k of ['APPDATA', 'LOCALAPPDATA', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) process.env[k] = root;
process.env['UMM_TEST_ROOT'] = root;
