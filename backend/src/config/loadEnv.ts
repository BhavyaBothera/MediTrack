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
/** Dedicated staging environment file. Never the application/production file. */
export const STAGING_ENV_FILE = path.join(BACKEND_ROOT, '.env.staging');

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
  /** True when a dedicated staging env file was loaded with override precedence. */
  dedicatedStagingFile: boolean;
}

let cached: EnvLoadResult | null = null;

/**
 * Selects the environment file for this process.
 *
 * Default: backend/.env (application runtime).
 * Staging: MEDITRACK_ENV_TARGET=staging loads a dedicated staging file
 * (MEDITRACK_ENV_FILE, default backend/.env.staging) and refuses backend/.env,
 * so a production environment file can never supply staging values.
 */
function resolveEnvFile(): { file: string; dedicated: boolean } {
  const stagingTarget = (process.env.MEDITRACK_ENV_TARGET || '').trim().toLowerCase() === 'staging';
  const explicitFile = (process.env.MEDITRACK_ENV_FILE || '').trim();

  if (!stagingTarget && !explicitFile) {
    return { file: BACKEND_ENV_FILE, dedicated: false };
  }

  const file = explicitFile
    ? path.isAbsolute(explicitFile)
      ? path.normalize(explicitFile)
      : path.resolve(BACKEND_ROOT, explicitFile)
    : STAGING_ENV_FILE;

  if (path.resolve(file) === path.resolve(BACKEND_ENV_FILE)) {
    throw new Error(
      `[ENVIRONMENT REJECTION] A staging run must load a dedicated staging environment file, not backend/.env. ` +
        `Copy backend/staging.env.example to backend/.env.staging and fill in the staging values.`
    );
  }

  if (!fs.existsSync(file)) {
    throw new Error(
      `[ENVIRONMENT REJECTION] Staging environment file not found: ${file}. ` +
        `Copy backend/staging.env.example to backend/.env.staging and fill in the staging values.`
    );
  }

  return { file, dedicated: true };
}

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

  const { file: envFile, dedicated } = resolveEnvFile();

  let fileVars: Record<string, string> = {};
  if (fs.existsSync(envFile)) {
    try {
      fileVars = dotenv.parse(fs.readFileSync(envFile));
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

  // A dedicated staging file always wins over inherited shell values so stale
  // production variables cannot leak into a staging run.
  const result = dedicated
    ? dotenv.config({ path: envFile, override: true })
    : dotenv.config({ path: envFile });

  if (shadowedKeys.length > 0) {
    console.warn(
      dedicated
        ? `[env] Dedicated staging file overrides process environment for: ${shadowedKeys.join(', ')}.`
        : `[env] Process environment takes precedence over backend/.env for: ${shadowedKeys.join(', ')}. ` +
            `Unset stale shell variables if the backend/.env values should be used.`
    );
  }

  if (result.error) {
    throw new Error(
      `[ENVIRONMENT REJECTION] Could not load environment file ${envFile}: ${result.error.message}`
    );
  }

  cached = {
    path: envFile,
    loaded: true,
    shadowedKeys,
    dedicatedStagingFile: dedicated,
  };
  return cached;
}
