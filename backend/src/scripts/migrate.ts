import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Client } from 'pg';
import dotenv from 'dotenv';
import { assertSafeExecutionEnvironment, extractProjectRef } from '../utils/environmentGuard';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export interface MigrationTargetOptions {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean | object;
  approvedProjectRef?: string;
}

export interface ValidatedDatabaseConfig {
  host: string;
  port: number;
  user: string;
  password?: string;
  database: string;
  ssl: boolean | object;
  projectRef: string;
  sanitizedTarget: string;
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
  applied_at: string;
}

export interface MigrationSummary {
  total: number;
  applied: number;
  skipped: number;
  appliedVersions: string[];
  skippedVersions: string[];
}

export interface DeliveryLogChannelDuplicateGroup {
  notificationId: string;
  channel: string;
  count: number;
  rowIds: string[];
}

export interface Migration005PreflightReport {
  clean: boolean;
  totalRowsScanned?: number;
  duplicateGroupCount: number;
  totalExtraDuplicateRows: number;
  duplicateGroups: DeliveryLogChannelDuplicateGroup[];
}

/**
 * Pure read-only aggregation identifying duplicate (notification_id, channel) pairs
 * without modifying or deleting any rows.
 */
export function findNotificationDeliveryLogChannelDuplicatesFromRows(
  rows: Array<{ id?: string; notification_id?: string | null; channel?: string | null }>
): Migration005PreflightReport {
  const grouped = new Map<string, DeliveryLogChannelDuplicateGroup>();

  for (const row of rows || []) {
    if (!row?.notification_id || !row?.channel) continue;
    const key = `${row.notification_id}::${row.channel}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count++;
      if (row.id) existing.rowIds.push(String(row.id));
    } else {
      grouped.set(key, {
        notificationId: String(row.notification_id),
        channel: String(row.channel),
        count: 1,
        rowIds: row.id ? [String(row.id)] : [],
      });
    }
  }

  const duplicateGroups = Array.from(grouped.values())
    .filter(g => g.count > 1)
    .sort((a, b) => b.count - a.count || a.notificationId.localeCompare(b.notificationId));

  const totalExtraDuplicateRows = duplicateGroups.reduce((acc, g) => acc + (g.count - 1), 0);

  return {
    clean: duplicateGroups.length === 0,
    totalRowsScanned: rows.length,
    duplicateGroupCount: duplicateGroups.length,
    totalExtraDuplicateRows,
    duplicateGroups,
  };
}

export function formatMigration005PreflightError(report: Migration005PreflightReport): string {
  const details = report.duplicateGroups
    .slice(0, 25)
    .map(
      g =>
        `(notification_id=${g.notificationId}, channel=${g.channel}, count=${g.count}, row_ids=[${g.rowIds.join(',')}])`
    )
    .join('; ');
  return (
    `[MIGRATION 005 PREFLIGHT BLOCKED] Found ${report.duplicateGroupCount} duplicate (notification_id, channel) group(s) ` +
    `totaling ${report.totalExtraDuplicateRows} extra row(s) in public.notification_delivery_logs. ` +
    `Resolve duplicates manually without automatic deletion before creating uq_deliv_logs_notif_channel. ` +
    `Affected groups: ${details}`
  );
}

/**
 * Read-only PostgreSQL duplicate preflight before applying migration 005 (`uq_deliv_logs_notif_channel`).
 */
export async function inspectMigration005DuplicatePreflightPg(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Migration005PreflightReport> {
  const regRes = await client.query(
    `SELECT to_regclass('public.notification_delivery_logs') AS table_name`
  );
  const tableExists = Boolean(regRes?.rows?.[0]?.table_name);
  if (!tableExists) {
    return {
      clean: true,
      duplicateGroupCount: 0,
      totalExtraDuplicateRows: 0,
      duplicateGroups: [],
    };
  }

  const dupRes = await client.query(`
    SELECT
      d.notification_id::text AS notification_id,
      d.channel::text AS channel,
      COUNT(*)::int AS row_count,
      ARRAY_AGG(d.id::text ORDER BY d.created_at ASC, d.id ASC) AS row_ids
    FROM public.notification_delivery_logs d
    WHERE d.notification_id IS NOT NULL
      AND d.channel IS NOT NULL
    GROUP BY d.notification_id, d.channel
    HAVING COUNT(*) > 1
    ORDER BY COUNT(*) DESC, d.notification_id ASC, d.channel ASC
  `);

  const duplicateGroups: DeliveryLogChannelDuplicateGroup[] = (dupRes?.rows || []).map((r: any) => ({
    notificationId: String(r.notification_id),
    channel: String(r.channel),
    count: Number(r.row_count),
    rowIds: Array.isArray(r.row_ids) ? r.row_ids.map(String) : [],
  }));

  return {
    clean: duplicateGroups.length === 0,
    duplicateGroupCount: duplicateGroups.length,
    totalExtraDuplicateRows: duplicateGroups.reduce((acc, g) => acc + (g.count - 1), 0),
    duplicateGroups,
  };
}

export async function assertMigration005PreflightCleanPg(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Migration005PreflightReport> {
  const report = await inspectMigration005DuplicatePreflightPg(client);
  if (!report.clean) {
    throw new Error(formatMigration005PreflightError(report));
  }
  return report;
}

/**
 * Read-only paginated Supabase/PostgREST preflight check for duplicate (notification_id, channel) pairs.
 * Never mutates, deletes, or merges any rows.
 */
export async function inspectMigration005DuplicatePreflightRest(
  supabaseClient: any,
  pageSize = 1000
): Promise<Migration005PreflightReport> {
  const allRows: Array<{ id?: string; notification_id?: string | null; channel?: string | null }> = [];
  let offset = 0;

  while (true) {
    const query = supabaseClient
      .from('notification_delivery_logs')
      .select('id, notification_id, channel, created_at')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });

    const { data, error } =
      typeof query.range === 'function'
        ? await query.range(offset, offset + pageSize - 1)
        : await query;

    if (error) {
      throw new Error(`Failed reading notification_delivery_logs for 005 duplicate preflight: ${error.message}`);
    }

    const batch = data || [];
    allRows.push(...batch);

    if (typeof query.range !== 'function' || batch.length < pageSize) {
      break;
    }
    offset += pageSize;
  }

  return findNotificationDeliveryLogChannelDuplicatesFromRows(allRows);
}

/**
 * Sanitizes connection strings, passwords, and sensitive parameters from error messages.
 */
export function sanitizeErrorMessage(msg: string): string {
  if (!msg) return '';
  return msg
    .replace(/(postgres(?:ql)?:\/\/[^:]+:)([^@]+)(@)/gi, '$1***REDACTED***$3')
    .replace(/password\s*=\s*['"]?[^'"\s]+['"]?/gi, 'password=***REDACTED***')
    .replace(/pwd\s*=\s*['"]?[^'"\s]+['"]?/gi, 'pwd=***REDACTED***');
}

/**
 * Strips SQL comments (both block /* ... *\/ and line -- ...) before parsing.
 */
export function removeSqlComments(sql: string): string {
  const noBlock = sql.replace(/\/\*[\s\S]*?\*\//g, '');
  return noBlock.replace(/--.*$/gm, '');
}

/**
 * Enforces non-destructive SQL policy.
 * Disallows DROP DATABASE, DROP SCHEMA, DROP TABLE, TRUNCATE, and user/role deletion.
 */
export function assertNonDestructiveSql(sql: string, filename: string = 'migration'): void {
  const cleaned = removeSqlComments(sql);
  const destructiveRegex = /\b(DROP\s+DATABASE|DROP\s+SCHEMA|DROP\s+TABLE|TRUNCATE|DROP\s+ROLE|DROP\s+USER)\b/i;
  const match = cleaned.match(destructiveRegex);
  if (match) {
    const errorMsg = `[DESTRUCTIVE MIGRATION BLOCKED] Migration "${filename}" contains destructive SQL statement "${match[0]}". Execution blocked by MediTrack migration safety policy.`;
    throw new Error(errorMsg);
  }
}

/**
 * Derives and validates the PostgreSQL database connection target against the approved project reference.
 * Prevents targeting mismatched databases, production databases, or unvalidated external hosts.
 */
export function deriveAndValidateDatabaseTarget(options?: MigrationTargetOptions): ValidatedDatabaseConfig {
  const envProjectRef = process.env.APPROVED_TEST_PROJECT_REF || extractProjectRef(process.env.SUPABASE_URL || '');
  const approvedProjectRef = (options?.approvedProjectRef || envProjectRef || '').trim().toLowerCase();

  if (!approvedProjectRef) {
    throw new Error(
      '[CONFIGURATION REJECTION] APPROVED_TEST_PROJECT_REF or SUPABASE_URL is required to derive database target.'
    );
  }

  // Reject production references immediately
  const prodRefs = (process.env.PRODUCTION_PROJECT_REF || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  if (prodRefs.includes(approvedProjectRef)) {
    throw new Error(
      `[CRITICAL DATABASE GUARD REJECTION] Target project "${approvedProjectRef}" is explicitly designated as PRODUCTION.`
    );
  }

  let targetHost = '';
  let targetPort = 5432;
  let targetUser = 'postgres';
  let targetPassword = '';
  let targetDatabase = 'postgres';

  // TLS Security: Prefer certificate-verified TLS.
  // Standard Supabase endpoints use valid certificates from trusted public CAs.
  // Custom CA certificates can be provided via DB_SSL_CA.
  // Disabling verification requires explicit DB_SSL_INSECURE_ALLOW_UNVERIFIED=true with logged warning.
  let sslOption: boolean | object;
  if (options?.ssl !== undefined) {
    sslOption = options.ssl;
  } else if (process.env.DB_SSL_CA && fs.existsSync(process.env.DB_SSL_CA)) {
    sslOption = {
      rejectUnauthorized: true,
      ca: fs.readFileSync(process.env.DB_SSL_CA, 'utf-8')
    };
  } else if (process.env.DB_SSL_INSECURE_ALLOW_UNVERIFIED === 'true') {
    console.warn('\n⚠️  [SECURITY WARNING] Certificate verification explicitly bypassed via DB_SSL_INSECURE_ALLOW_UNVERIFIED=true.');
    sslOption = { rejectUnauthorized: false };
  } else {
    // Default: Certificate-verified TLS
    sslOption = { rejectUnauthorized: true };
  }

  // Parse connection string if provided
  const rawConnString = options?.connectionString || process.env.DATABASE_URL || '';
  if (rawConnString && rawConnString.trim() !== '') {
    try {
      const parsed = new URL(rawConnString);
      targetHost = parsed.hostname;
      if (parsed.port) {
        targetPort = parseInt(parsed.port, 10);
      }
      if (parsed.username) {
        targetUser = decodeURIComponent(parsed.username);
      }
      if (parsed.password) {
        targetPassword = decodeURIComponent(parsed.password);
      }
      if (parsed.pathname && parsed.pathname.length > 1) {
        targetDatabase = parsed.pathname.replace(/^\//, '');
      }
    } catch (parseErr: any) {
      throw new Error(
        `[CONFIGURATION REJECTION] Invalid DATABASE_URL connection string provided: ${sanitizeErrorMessage(parseErr.message || String(parseErr))}`
      );
    }
  } else {
    // Discrete options or environment variables
    targetHost = options?.host || process.env.DB_HOST || process.env.PGHOST || '';
    if (options?.port) {
      targetPort = options.port;
    } else if (process.env.DB_PORT || process.env.PGPORT) {
      targetPort = parseInt(process.env.DB_PORT || process.env.PGPORT || '5432', 10);
    }
    targetUser = options?.user || process.env.DB_USER || process.env.PGUSER || 'postgres';
    targetPassword = options?.password || process.env.DB_PASSWORD || process.env.SUPABASE_DB_PASSWORD || process.env.PGPASSWORD || '';
    targetDatabase = options?.database || process.env.DB_NAME || process.env.PGDATABASE || 'postgres';
  }

  // If host is not explicitly specified, derive it deterministically from approved project ref
  if (!targetHost || targetHost.trim() === '') {
    targetHost = `db.${approvedProjectRef}.supabase.co`;
  }

  const normalizedHost = targetHost.trim().toLowerCase();

  // Guard: Check if host or user targets any production project ref
  for (const prodRef of prodRefs) {
    if (normalizedHost.includes(prodRef) || targetUser.toLowerCase().includes(prodRef)) {
      throw new Error(
        `[CRITICAL DATABASE GUARD REJECTION] Target host "${targetHost}" targets production project reference "${prodRef}". Execution blocked.`
      );
    }
  }

  // Strict Hostname Validation:
  // Remote Supabase migration runner only permits:
  // 1. Direct Supabase hosts: db.<approved_project_ref>.supabase.co
  // 2. Dedicated poolers: <approved_project_ref>.pooler.supabase.com
  // 3. Supported shared poolers: aws-[a-z0-9-]+\.pooler\.supabase\.com (with project-qualified user: postgres.<approved_project_ref>)
  // All other hosts (localhost, loopback, external domains containing project ref, or unrecognized patterns) are strictly rejected.

  // Reject localhost and loopback addresses
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(normalizedHost);
  if (isLocal) {
    throw new Error(
      `[DATABASE TARGET REJECTION] Localhost/loopback host "${targetHost}" is rejected by the remote Supabase migration runner. Migrations must target the approved Supabase project.`
    );
  }

  // Case 1: Supabase direct host db.<project_ref>.supabase.co
  const directMatch = normalizedHost.match(/^db\.([a-z0-9_-]+)\.supabase\.co$/);
  if (directMatch) {
    const hostRef = directMatch[1];
    if (hostRef !== approvedProjectRef) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Connection target host "${targetHost}" specifies project "${hostRef}", which does not match approved test project "${approvedProjectRef}".`
      );
    }
  } else {
    // Case 2: Supabase regional / shared pooler (e.g. aws-0-<region>.pooler.supabase.com)
    // where user is postgres.<project_ref>
    const isSharedPooler = /^aws-[a-z0-9-]+\.pooler\.supabase\.com$/.test(normalizedHost);
    if (isSharedPooler) {
      const userParts = targetUser.split('.');
      if (userParts.length !== 2 || !userParts[0] || !userParts[1]) {
        throw new Error(
          `[DATABASE TARGET MISMATCH] Shared Supabase pooler requires a project-qualified username (e.g. postgres.<project_ref>), but received "${targetUser}".`
        );
      }
      const userRef = userParts[1].toLowerCase();
      if (userRef !== approvedProjectRef) {
        throw new Error(
          `[DATABASE TARGET MISMATCH] Connection user "${targetUser}" specifies project "${userRef}", which does not match approved test project "${approvedProjectRef}".`
        );
      }
    } else {
      // Case 3: Supabase dedicated pooler host <project_ref>.pooler.supabase.com
      const poolerMatch = normalizedHost.match(/^([a-z0-9_-]+)\.pooler\.supabase\.com$/);
      if (poolerMatch) {
        const hostRef = poolerMatch[1];
        if (hostRef !== approvedProjectRef) {
          throw new Error(
            `[DATABASE TARGET MISMATCH] Connection target host "${targetHost}" specifies project "${hostRef}", which does not match approved test project "${approvedProjectRef}".`
          );
        }
      } else {
        // Case 4: Any arbitrary external hostname or unrecognized format (even if containing approvedProjectRef) is strictly rejected
        throw new Error(
          `[DATABASE TARGET MISMATCH] Unrecognized or unauthorized database host "${targetHost}". Remote Supabase migration runner only permits direct Supabase hosts (db.<project_ref>.supabase.co), dedicated poolers (<project_ref>.pooler.supabase.com), or supported shared poolers (aws-*.pooler.supabase.com).`
        );
      }
    }
  }

  // Verify credentials presence
  if (!targetPassword || targetPassword.trim() === '') {
    throw new Error(
      `[CONFIGURATION REQUIRED] Missing database credentials for approved project "${approvedProjectRef}". Direct migration requires DB_PASSWORD or validated DATABASE_URL.`
    );
  }

  const sanitizedTarget = `${targetUser}@${targetHost}:${targetPort}/${targetDatabase}`;

  return {
    host: targetHost,
    port: targetPort,
    user: targetUser,
    password: targetPassword,
    database: targetDatabase,
    ssl: sslOption,
    projectRef: approvedProjectRef,
    sanitizedTarget
  };
}

/**
 * Ensures public.schema_migrations tracking table exists.
 */
export async function ensureSchemaMigrationsTable(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<void> {
  const ddl = `
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version VARCHAR(50) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      checksum VARCHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;
  await client.query(ddl);
}

/**
 * Retrieves map of already applied migration versions.
 */
export async function getAppliedMigrationVersions(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Map<string, AppliedMigration>> {
  const result = await client.query(
    'SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC'
  );
  const map = new Map<string, AppliedMigration>();
  for (const row of result.rows || []) {
    map.set(row.version, {
      version: row.version,
      name: row.name,
      checksum: row.checksum,
      applied_at: String(row.applied_at)
    });
  }
  return map;
}

/**
 * Applies unapplied migrations sequentially in deterministic order.
 * Tracks applied migrations in public.schema_migrations with SHA-256 checksums.
 */
export async function runMigrations(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  migrationsDir: string = path.resolve(__dirname, '../../migrations')
): Promise<MigrationSummary> {
  await ensureSchemaMigrationsTable(client);
  const appliedMap = await getAppliedMigrationVersions(client);

  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  const summary: MigrationSummary = {
    total: files.length,
    applied: 0,
    skipped: 0,
    appliedVersions: [],
    skippedVersions: []
  };

  for (const file of files) {
    const versionMatch = file.match(/^([0-9]+)/);
    const version = versionMatch ? versionMatch[1] : file;

    const fullPath = path.join(migrationsDir, file);
    const content = fs.readFileSync(fullPath, 'utf-8');

    assertNonDestructiveSql(content, file);

    const checksum = crypto.createHash('sha256').update(content, 'utf-8').digest('hex');

    if (appliedMap.has(version)) {
      const existing = appliedMap.get(version)!;
      const storedChecksum = (existing.checksum || '').trim().toLowerCase();

      // Enforce fail-closed integrity: Check missing or empty checksum
      if (!storedChecksum) {
        throw new Error(
          `[MIGRATION CHECKSUM INVALID] Migration version "${version}" (${file}) has a missing or empty checksum in schema_migrations! Historical migrations must have verifiable SHA-256 checksums.`
        );
      }

      // Enforce fail-closed integrity: Check malformed checksum (must be exactly 64 hexadecimal characters)
      const sha256Regex = /^[0-9a-f]{64}$/;
      if (!sha256Regex.test(storedChecksum)) {
        throw new Error(
          `[MIGRATION CHECKSUM INVALID] Migration version "${version}" (${file}) has a malformed checksum "${existing.checksum}" in schema_migrations! Expected a 64-character hexadecimal SHA-256 hash.`
        );
      }

      // Enforce fail-closed integrity: Check checksum mismatch
      if (storedChecksum !== checksum.toLowerCase()) {
        throw new Error(
          `[MIGRATION CHECKSUM MISMATCH] Migration version "${version}" (${file}) has been modified since it was applied! Stored checksum: ${existing.checksum}, current file checksum: ${checksum}. Historical migrations must be immutable.`
        );
      }

      console.log(
        `[Migration] Version ${version} (${file}) already applied at ${existing.applied_at} with matching checksum (${checksum.substring(0, 12)}...). Skipping.`
      );
      summary.skipped++;
      summary.skippedVersions.push(version);
      continue;
    }

    if (version === '005') {
      await assertMigration005PreflightCleanPg(client);
    }

    console.log(`[Migration] Applying version ${version} (${file}, sha256: ${checksum.substring(0, 12)}...)...`);

    await client.query('BEGIN');
    try {
      await client.query(content);
      await client.query(
        'INSERT INTO public.schema_migrations (version, name, checksum, applied_at) VALUES ($1, $2, $3, NOW())',
        [version, file, checksum]
      );
      await client.query('COMMIT');
      console.log(`[Migration] Successfully applied version ${version} (${file}).`);
      summary.applied++;
      summary.appliedVersions.push(version);
    } catch (err: any) {
      await client.query('ROLLBACK');
      const sanitized = sanitizeErrorMessage(err.message || String(err));
      throw new Error(`Failed applying migration ${file}: ${sanitized}`);
    }
  }

  return summary;
}

/**
 * Main migration entry point.
 */
export async function run(): Promise<void> {
  assertSafeExecutionEnvironment('Database Migration');

  console.log('--- MediTrack Database Migration Runner ---');

  let config: ValidatedDatabaseConfig;
  try {
    config = deriveAndValidateDatabaseTarget();
  } catch (err: any) {
    if (err.message && err.message.includes('[CONFIGURATION REQUIRED]')) {
      const projectRef = process.env.APPROVED_TEST_PROJECT_REF || extractProjectRef(process.env.SUPABASE_URL || '') || 'unknown';
      console.error(`\n🚨 ${err.message}`);
      console.log('\n======================================================');
      console.log('ACTION REQUIRED: Database Migration (Direct Postgres Credentials Missing)');
      console.log('======================================================');
      console.log(`Target project: ${projectRef}`);
      console.log('Direct migration requires DB_PASSWORD or DATABASE_URL in .env.');
      console.log('Alternatively, you can apply migrations via the Supabase SQL editor:');
      console.log(`1. Go to your Supabase Dashboard: https://supabase.com/dashboard/project/${projectRef}/sql`);
      console.log('2. Click on "SQL Editor" -> "New query"');
      console.log('3. Run backend/migrations/001_initial_schema.sql');
      console.log('4. Run backend/migrations/002_outbox_idempotency.sql');
      console.log('5. Run backend/migrations/003_overdue_alert_reliability.sql');
      console.log('6. Run backend/migrations/004_overdue_dispatch_atomic_fencing.sql');
      console.log('7. Run backend/migrations/005_notification_creation_idempotency.sql');
      console.log('======================================================\n');
      throw new Error(`[CONFIGURATION ERROR] Migration aborted: ${err.message}`);
    }
    throw err;
  }

  console.log(`Target: ${config.sanitizedTarget}`);
  const client = new Client({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    ssl: config.ssl
  });

  try {
    await client.connect();
    console.log('Connected to PostgreSQL successfully.');
    const summary = await runMigrations(client);
    console.log(`✓ Migration completed: ${summary.applied} applied, ${summary.skipped} skipped (total ${summary.total}).`);
  } catch (err: any) {
    const sanitized = sanitizeErrorMessage(err.message || String(err));
    console.error('Migration failed:', sanitized);
    throw new Error(`Migration execution failed: ${sanitized}`);
  } finally {
    try {
      await client.end();
    } catch {
      // Ignore disconnect errors
    }
  }
}

export async function runReadOnlyPreflight005(): Promise<Migration005PreflightReport> {
  assertSafeExecutionEnvironment('Migration 005 Read-Only Duplicate Preflight');

  const { supabaseAdmin } = await import('../config/supabase');
  const report = await inspectMigration005DuplicatePreflightRest(supabaseAdmin);
  console.log('--- Migration 005 Read-Only Duplicate (notification_id, channel) Preflight ---');
  console.log(
    `Rows scanned: ${report.totalRowsScanned ?? 'N/A'}, Duplicate groups: ${report.duplicateGroupCount}, Extra rows: ${report.totalExtraDuplicateRows}`
  );
  if (!report.clean) {
    console.error(formatMigration005PreflightError(report));
    throw new Error(formatMigration005PreflightError(report));
  }
  console.log('✓ Preflight CLEAN: zero duplicate (notification_id, channel) rows present.');
  return report;
}

if (require.main === module) {
  const runner = process.argv.includes('--preflight-005') ? runReadOnlyPreflight005 : run;
  runner().catch((err) => {
    console.error('Migration aborted:', sanitizeErrorMessage(err.message || String(err)));
    process.exit(1);
  });
}
