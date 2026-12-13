/**
 * MediTrack Phase 5.0 — staging environment bootstrap.
 *
 * Loaded with `ts-node --require` before every staging entry point so the
 * environment target is set before any module imports `config/env`.
 *
 * This makes `backend/.env.staging` the single source of staging values:
 *   - backend/.env (application/production) is never loaded for staging,
 *   - the dedicated staging file overrides inherited shell variables,
 *   - config/loadEnv refuses to run a staging target against backend/.env.
 *
 * It performs no database or network access and reads no secret values.
 */
process.env.MEDITRACK_ENV_TARGET = 'staging';
