import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Client } from 'pg';
import { extractProjectRef, getProductionProjectRefs } from '../utils/environmentGuard';
import { BACKEND_ROOT } from './loadEnv';

/**
 * Single canonical PostgreSQL connection configuration for every direct-Postgres
 * consumer in the backend (remote migration audit, migration runner, live
 * idempotency tests, and any other audit utility).
 *
 * Canonical approach
 * ------------------
 * 1. `DATABASE_URL` is the preferred configuration (Supabase Session Pooler URL).
 * 2. Individual `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_NAME` / `DB_PASSWORD`
 *    variables are the supported alternative when no URL is set.
 * 3. Explicit programmatic options (tests, callers) always win over the
 *    environment.
 *
 * There is deliberately NO derived host fallback. If no host is configured the
 * resolver fails closed instead of silently connecting to
 * `db.<ref>.supabase.co` (the Direct Connection hostname that does not resolve
 * on many networks).
 */

/**
 * Single canonical PostgreSQL advisory lock key pair shared by ALL migration
 * and baseline-repair operations (`migrate.ts` and `baselineRepair.ts`).
 *
 * PostgreSQL's session-level `pg_try_advisory_lock(k1, k2)` and
 * transaction-level `pg_advisory_xact_lock(k1, k2)` share the same advisory
 * lock namespace, so using one shared constant pair guarantees mutual exclusion
 * between `runMigrations()` and `executeBaselineRepair()` and eliminates key drift.
 */
export const MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1 = 472026 as const;
export const MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2 = 1 as const;

export type PoolMode = 'session' | 'transaction' | 'unknown';

export interface DatabaseTargetOptions {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | object;
  approvedProjectRef?: string;
  caPath?: string;
  /**
   * When true, rejects connections that cannot guarantee PostgreSQL session
   * affinity (for example Supabase Transaction Pooler port 6543, non-5432
   * pooler ports, `pgbouncer=true`, or `pool_mode=transaction`).
   */
  requireSessionAffinity?: boolean;
}

export interface ValidatedPgSslOptions {
  rejectUnauthorized: true;
  ca?: string;
}

export interface ValidatedDatabaseConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: ValidatedPgSslOptions;
  projectRef: string;
  sanitizedTarget: string;
  source: 'connection_string' | 'discrete';
  caPath: string;
  poolMode?: PoolMode;
  pgbouncer?: boolean;
}

function configError(code: string, message: string): Error {
  return new Error(`[${code}] ${message}`);
}

function safeDecode(value: string, label: string): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    throw configError(
      'CONFIGURATION REJECTION',
      `DATABASE_URL ${label} contains an invalid percent-encoding sequence. ` +
        `Percent-encode special characters in the URL (for example %40 for @, %23 for #, ` +
        `%2F for /, %3A for : and %25 for %).`
    );
  }
}

/**
 * Resolves the approved test project reference and rejects production targets.
 */
function resolveApprovedProjectRef(options?: DatabaseTargetOptions): string {
  const approved = (
    options?.approvedProjectRef ||
    process.env.APPROVED_TEST_PROJECT_REF ||
    extractProjectRef(process.env.SUPABASE_URL || '') ||
    ''
  )
    .trim()
    .toLowerCase();

  if (!approved) {
    throw configError(
      'CONFIGURATION REJECTION',
      'APPROVED_TEST_PROJECT_REF (or a SUPABASE_URL containing the project reference) is required to validate the database target.'
    );
  }

  if (!/^[a-z0-9_-]+$/.test(approved)) {
    throw configError(
      'CONFIGURATION REJECTION',
      'APPROVED_TEST_PROJECT_REF is malformed. It must contain only letters, digits, "_" or "-".'
    );
  }

  const prodRefs = getProductionProjectRefs();

  if (prodRefs.includes(approved)) {
    throw configError(
      'CRITICAL DATABASE GUARD REJECTION',
      `Target project "${approved}" is explicitly designated as PRODUCTION.`
    );
  }

  return approved;
}

/**
 * Resolves TLS options. Certificate verification is mandatory and cannot be
 * disabled: `rejectUnauthorized` is always `true`.
 */
export function resolvePgSslOptions(options?: DatabaseTargetOptions): ValidatedPgSslOptions {
  if (process.env.DB_SSL_INSECURE_ALLOW_UNVERIFIED === 'true') {
    throw configError(
      'SECURITY REJECTION',
      'DB_SSL_INSECURE_ALLOW_UNVERIFIED is not supported. TLS certificate verification is mandatory for Supabase PostgreSQL connections.'
    );
  }

  const explicit = options?.ssl;
  if (explicit === false) {
    throw configError(
      'SECURITY REJECTION',
      'Insecure PostgreSQL TLS configuration rejected. Certificate verification cannot be disabled.'
    );
  }

  let ssl: ValidatedPgSslOptions;
  if (explicit === true) {
    ssl = { rejectUnauthorized: true };
  } else if (explicit && typeof explicit === 'object') {
    const explicitObj = explicit as Record<string, any>;
    if (explicitObj.rejectUnauthorized === false) {
      throw configError(
        'SECURITY REJECTION',
        'Insecure PostgreSQL TLS configuration rejected (rejectUnauthorized: false). Certificate verification cannot be disabled.'
      );
    }
    ssl = { ...explicitObj, rejectUnauthorized: true } as ValidatedPgSslOptions;
  } else {
    ssl = { rejectUnauthorized: true };
  }

  const rawCaPath = (options?.caPath || process.env.DB_SSL_CA || '').trim();
  if (!rawCaPath) {
    return ssl;
  }

  // Resolve relative certificate paths against the backend root, never against
  // the caller's current working directory (npm --prefix changes the cwd).
  const resolvedCaPath = path.isAbsolute(rawCaPath)
    ? path.normalize(rawCaPath)
    : path.resolve(BACKEND_ROOT, rawCaPath);

  let pem: string;
  try {
    const stat = fs.statSync(resolvedCaPath);
    if (!stat.isFile()) {
      throw new Error('not a file');
    }
    fs.accessSync(resolvedCaPath, fs.constants.R_OK);
    pem = fs.readFileSync(resolvedCaPath, 'utf-8');
  } catch {
    throw configError(
      'CONFIGURATION REJECTION',
      'DB_SSL_CA does not point to a readable certificate file. Configure DB_SSL_CA with the path to the Supabase CA certificate (backend/certs/prod-ca-2021.crt).'
    );
  }

  if (!pem.includes('-----BEGIN CERTIFICATE-----') || !pem.includes('-----END CERTIFICATE-----')) {
    throw configError(
      'CONFIGURATION REJECTION',
      'DB_SSL_CA file does not contain a PEM certificate (missing BEGIN/END CERTIFICATE markers).'
    );
  }

  try {
    // Throws when the PEM does not contain a parseable X.509 certificate.
    new crypto.X509Certificate(pem);
  } catch {
    throw configError(
      'CONFIGURATION REJECTION',
      'DB_SSL_CA file does not contain a valid X.509 PEM certificate.'
    );
  }

  ssl.ca = pem;
  return ssl;
}

interface ParsedConnectionString {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  poolMode: PoolMode;
  pgbouncer: boolean;
}

function parsePoolMode(value: string | null | undefined): PoolMode {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'session') return 'session';
  if (normalized === 'transaction') return 'transaction';
  return 'unknown';
}

export interface SessionAffinityTarget {
  host?: string;
  port?: number | string;
  poolMode?: PoolMode | string;
  pgbouncer?: boolean | string;
}

/**
 * Verifies that a PostgreSQL connection target can safely hold session-level
 * advisory locks (used by the migration runner across per-migration commits).
 * Fails closed without rewriting the port or falling back to a direct host.
 */
export function assertSessionAffinityConnection(
  target: SessionAffinityTarget,
  operationName: string = 'session-level advisory lock operation'
): void {
  const normalizedHost = String(target.host || '').trim().toLowerCase();
  const rawPort = target.port;
  const parsedPort =
    rawPort === undefined || rawPort === null || String(rawPort).trim() === ''
      ? undefined
      : Number(String(rawPort).trim());
  const rawPoolMode = String(target.poolMode ?? process.env.DB_POOL_MODE ?? process.env.PGPOOLMODE ?? '')
    .trim()
    .toLowerCase();
  const pgbouncerEnabled =
    target.pgbouncer === true ||
    String(target.pgbouncer ?? '').trim().toLowerCase() === 'true';

  if (pgbouncerEnabled) {
    throw configError(
      'SESSION AFFINITY REJECTION',
      `${operationName} cannot run on a PgBouncer/transaction-pooled connection (pgbouncer=true). ` +
        'Use Supabase Session Pooler (port 5432) or a direct PostgreSQL connection without fallback.'
    );
  }

  if (rawPoolMode === 'transaction') {
    throw configError(
      'SESSION AFFINITY REJECTION',
      `${operationName} cannot run in transaction pooling mode (pool_mode=transaction). ` +
        'Session-level advisory locks require session affinity (Supabase Session Pooler port 5432).'
    );
  }

  if (parsedPort !== undefined && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
    throw configError(
      'SESSION AFFINITY REJECTION',
      `${operationName} received an invalid port for session-affinity validation.`
    );
  }

  if (parsedPort === 6543) {
    throw configError(
      'SESSION AFFINITY REJECTION',
      `${operationName} is blocked on port 6543 (Supabase Transaction Pooler). ` +
        'Session-level advisory locks are unsafe on transaction poolers; configure Session Pooler port 5432 explicitly.'
    );
  }

  const isSupabasePoolerHost = /\.pooler\.supabase\.com$/.test(normalizedHost);
  if (isSupabasePoolerHost && parsedPort !== undefined && parsedPort !== 5432) {
    throw configError(
      'SESSION AFFINITY REJECTION',
      `${operationName} is blocked on Supabase pooler host "${target.host}" with non-session port ${parsedPort}. ` +
        'Only port 5432 is permitted for Session Pooler operations requiring session affinity.'
    );
  }
}

export function parseConnectionString(raw: string): ParsedConnectionString {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw configError(
      'CONFIGURATION REJECTION',
      'DATABASE_URL is not a valid connection URL. Expected the form postgresql://<user>:<password>@<host>:<port>/<database>.'
    );
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw configError(
      'CONFIGURATION REJECTION',
      `DATABASE_URL must use the postgres:// or postgresql:// scheme (received "${parsed.protocol}").`
    );
  }

  if (parsed.hash) {
    throw configError(
      'CONFIGURATION REJECTION',
      'DATABASE_URL contains an unencoded "#" (parsed as a URL fragment). Percent-encode special characters in the password as %23.'
    );
  }

  if (!parsed.hostname) {
    throw configError('CONFIGURATION REJECTION', 'DATABASE_URL is missing a hostname.');
  }

  const user = safeDecode(parsed.username, 'username');
  const password = safeDecode(parsed.password, 'password');

  if (!user) {
    throw configError(
      'CONFIGURATION REQUIRED',
      'DATABASE_URL is missing a username. Supabase Session Pooler requires the project-qualified user "postgres.<project_ref>".'
    );
  }

  let port = 5432;
  if (parsed.port) {
    port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw configError('CONFIGURATION REJECTION', 'DATABASE_URL contains an invalid port.');
    }
  }

  const pathname = parsed.pathname.replace(/^\//, '');
  const database = pathname ? safeDecode(pathname, 'database name') : 'postgres';
  const pgbouncer = (parsed.searchParams.get('pgbouncer') || '').trim().toLowerCase() === 'true';
  const poolMode = parsePoolMode(
    parsed.searchParams.get('pool_mode') || parsed.searchParams.get('pooler_mode')
  );

  return { host: parsed.hostname, port, user, password, database, poolMode, pgbouncer };
}

/**
 * Validates that the host is an approved Supabase target and that a shared
 * pooler carries the project-qualified username.
 */
function validateTarget(approvedProjectRef: string, host: string, user: string): void {
  const normalizedHost = host.trim().toLowerCase();
  const normalizedUser = user.trim().toLowerCase();

  if (['localhost', '127.0.0.1', '::1'].includes(normalizedHost)) {
    throw configError(
      'DATABASE TARGET REJECTION',
      `Localhost/loopback host "${host}" is rejected by the remote Supabase migration runner.`
    );
  }

  const prodRefs = getProductionProjectRefs();

  for (const prodRef of prodRefs) {
    if (normalizedHost.includes(prodRef)) {
      throw configError(
        'CRITICAL DATABASE GUARD REJECTION',
        `Target host "${host}" targets production project reference "${prodRef}".`
      );
    }
  }

  const directMatch = normalizedHost.match(/^db\.([a-z0-9_-]+)\.supabase\.co$/);
  if (directMatch) {
    if (directMatch[1] !== approvedProjectRef) {
      throw configError(
        'DATABASE TARGET MISMATCH',
        `Connection target host "${host}" specifies project "${directMatch[1]}", which does not match approved test project "${approvedProjectRef}".`
      );
    }
    if (!normalizedUser) {
      throw configError('CONFIGURATION REQUIRED', 'Database username is not configured.');
    }
    return;
  }

  const isSharedPooler = /^aws-[a-z0-9-]+\.pooler\.supabase\.com$/.test(normalizedHost);
  if (isSharedPooler) {
    const parts = normalizedUser.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw configError(
        'DATABASE TARGET MISMATCH',
        'Shared Supabase pooler requires a project-qualified username (postgres.<project_ref>), but the configured username is not project-qualified.'
      );
    }
    if (parts[1] !== approvedProjectRef) {
      throw configError(
        'DATABASE TARGET MISMATCH',
        `Connection username specifies project "${parts[1]}", which does not match approved test project "${approvedProjectRef}".`
      );
    }
    return;
  }

  const poolerMatch = normalizedHost.match(/^([a-z0-9_-]+)\.pooler\.supabase\.com$/);
  if (poolerMatch) {
    if (poolerMatch[1] !== approvedProjectRef) {
      throw configError(
        'DATABASE TARGET MISMATCH',
        `Connection target host "${host}" specifies project "${poolerMatch[1]}", which does not match approved test project "${approvedProjectRef}".`
      );
    }
    if (!normalizedUser) {
      throw configError('CONFIGURATION REQUIRED', 'Database username is not configured.');
    }
    return;
  }

  throw configError(
    'DATABASE TARGET MISMATCH',
    `Unrecognized or unauthorized database host "${host}". Only db.<project_ref>.supabase.co, <project_ref>.pooler.supabase.com and aws-*.pooler.supabase.com are permitted.`
  );
}

function withHiddenPassword<T extends { password: string }>(config: T, password: string): T {
  // Keep the password usable by pg while preventing it from appearing in
  // JSON.stringify()/console.log()/error dumps.
  Object.defineProperty(config, 'password', {
    value: password,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return config;
}

export function resolveDatabaseConfig(options?: DatabaseTargetOptions): ValidatedDatabaseConfig {
  const approvedProjectRef = resolveApprovedProjectRef(options);
  const ssl = resolvePgSslOptions(options);

  const explicitConnectionString = options?.connectionString?.trim();
  const hasDiscreteOverrides = (['host', 'port', 'user', 'password', 'database'] as const).some(
    key => options?.[key] !== undefined
  );
  const envConnectionString = (process.env.DATABASE_URL || '').trim();

  const connectionString =
    explicitConnectionString && explicitConnectionString.length > 0
      ? explicitConnectionString
      : !hasDiscreteOverrides && envConnectionString.length > 0
      ? envConnectionString
      : '';

  let target: ParsedConnectionString;
  let source: 'connection_string' | 'discrete';

  if (connectionString) {
    target = parseConnectionString(connectionString);
    source = 'connection_string';
  } else {
    const host = (options?.host ?? process.env.DB_HOST ?? process.env.PGHOST ?? '').trim();
    const user = (options?.user ?? process.env.DB_USER ?? process.env.PGUSER ?? '').trim();
    const password =
      options?.password ?? process.env.DB_PASSWORD ?? process.env.SUPABASE_DB_PASSWORD ?? process.env.PGPASSWORD ?? '';
    const database = (options?.database ?? process.env.DB_NAME ?? process.env.PGDATABASE ?? 'postgres').trim();

    const rawPort = options?.port ?? process.env.DB_PORT ?? process.env.PGPORT ?? 5432;
    const port = typeof rawPort === 'number' ? rawPort : Number(String(rawPort).trim());

    if (!host) {
      throw configError(
        'CONFIGURATION REQUIRED',
        'Database host is not configured. Set DATABASE_URL to the Supabase Session Pooler connection string, ' +
          'or set DB_HOST explicitly (no Direct Connection fallback is applied).'
      );
    }
    if (!user) {
      throw configError(
        'CONFIGURATION REQUIRED',
        'Database username is not configured. Set DB_USER (Supabase Session Pooler requires "postgres.<project_ref>").'
      );
    }
    if (!password || String(password).trim() === '') {
      throw configError(
        'CONFIGURATION REQUIRED',
        'Database password is not configured. Set DB_PASSWORD or provide the password in DATABASE_URL.'
      );
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw configError('CONFIGURATION REJECTION', 'DB_PORT must be an integer between 1 and 65535.');
    }

    target = {
      host,
      port,
      user,
      password: String(password),
      database: database || 'postgres',
      poolMode: parsePoolMode(process.env.DB_POOL_MODE || process.env.PGPOOLMODE),
      pgbouncer: String(process.env.DB_PGBOUNCER || '').trim().toLowerCase() === 'true',
    };
    source = 'discrete';
  }

  if (!target.password || target.password.trim() === '') {
    throw configError(
      'CONFIGURATION REQUIRED',
      'Database password is not configured. Include the password in DATABASE_URL or set DB_PASSWORD.'
    );
  }

  validateTarget(approvedProjectRef, target.host, target.user);

  if (options?.requireSessionAffinity === true) {
    assertSessionAffinityConnection(
      {
        host: target.host,
        port: target.port,
        poolMode: target.poolMode,
        pgbouncer: target.pgbouncer,
      },
      'PostgreSQL session-affinity operation'
    );
  }

  const caPath = (options?.caPath || process.env.DB_SSL_CA || '').trim();
  const resolvedCaPath = caPath
    ? path.isAbsolute(caPath)
      ? path.normalize(caPath)
      : path.resolve(BACKEND_ROOT, caPath)
    : '';

  const config = {
    host: target.host,
    port: target.port,
    user: target.user,
    database: target.database || 'postgres',
    ssl,
    projectRef: approvedProjectRef,
    sanitizedTarget: `${target.user}@${target.host}:${target.port}/${target.database || 'postgres'}`,
    source,
    caPath: resolvedCaPath,
    poolMode: target.poolMode,
    pgbouncer: target.pgbouncer,
  } as ValidatedDatabaseConfig;

  return withHiddenPassword(config, target.password);
}

/**
 * Builds the exact options object handed to `pg.Client` for a validated config.
 */
export function buildPgClientOptions(config: ValidatedDatabaseConfig) {
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    ssl: config.ssl,
  };
}

export function createPostgresClient(config: ValidatedDatabaseConfig): Client {
  return new Client(buildPgClientOptions(config));
}
