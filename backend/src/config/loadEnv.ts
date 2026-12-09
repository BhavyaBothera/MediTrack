import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

/**
 * Canonical backend root and .env location.
 *
 * Both `ts-node src/...` (__dirname = backend/src/<dir>) and the compiled
 * `node dist/...` tree (__dirname = backend/dist/<dir>) resolve to backend/,
 * so the same environment file is loaded regardless of the process cwd.
 * This is what makes `npm --prefix backend run <script>` behave identically
 * to running the script from inside backend/.
 */
export const BACKEND_ROOT = path.resolve(__dirname, '../..');
export const BACKEND_ENV_FILE = path.join(BACKEND_ROOT, '.env');

/**
 * Keys whose stale shell values can silently shadow backend/.env. Only names are
 * ever reported — values are never logged.
 */
const TRACKED_KEYS = [
  'DATABASE_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_NAME',
  'DB_PASSWORD',
  'DB_SSL_CA',
  'DB_SSL_INSECURE_ALLOW_UNVERIFIED',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGDATABASE',
  'PGPASSWORD',
  'SUPABASE_URL',
  'APPROVED_TEST_PROJECT_REF',
  'PRODUCTION_PROJECT_REF',
  'TEST_EXECUTION_AUTHORIZED',
];

export interface EnvLoadResult {
  path: string;
  loaded: boolean;
  /** Variable names that existed in process.env with a different value than backend/.env. */
  shadowedKeys: string[];
}

let cached: EnvLoadResult | null = null;

/**
 * Loads backend/.env exactly once (dotenv does not override variables that are
 * already present in process.env). When a shell variable shadows a key that is
 * also configured in backend/.env, a warning lists the conflicting KEY NAMES so
 * the operator can unset the stale variable. Values are never printed.
 *
 * @param force Re-read the file even if it was already loaded (used by tests).
 */
export function loadBackendEnv(force = false): EnvLoadResult {
  if (cached && !force && !process.env.MEDITRACK_ENV_RELOAD) {
    return cached;
  }

  let fileVars: Record<string, string> = {};
  if (fs.existsSync(BACKEND_ENV_FILE)) {
    try {
      fileVars = dotenv.parse(fs.readFileSync(BACKEND_ENV_FILE));
    } catch {
      // Unreadable file is surfaced by dotenv.config below.
    }
  }

  const shadowedKeys = TRACKED_KEYS.filter(
    key =>
      process.env[key] !== undefined &&
      fileVars[key] !== undefined &&
      process.env[key] !== fileVars[key]
  );

  const result = dotenv.config({ path: BACKEND_ENV_FILE });

  if (shadowedKeys.length > 0) {
    console.warn(
      `[env] Process environment takes precedence over backend/.env for: ${shadowedKeys.join(', ')}. ` +
        `Unset stale shell variables if the backend/.env values should be used.`
    );
  }

  cached = {
    path: BACKEND_ENV_FILE,
    loaded: !result.error,
    shadowedKeys,
  };
  return cached;
}
