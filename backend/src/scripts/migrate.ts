import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  assertSafeExecutionEnvironment,
  extractProjectRef,
  getProductionProjectRefs,
} from '../utils/environmentGuard';
import { loadBackendEnv } from '../config/loadEnv';
import {
  DatabaseTargetOptions,
  MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1,
  MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2,
  ValidatedDatabaseConfig,
  assertSessionAffinityConnection,
  createPostgresClient,
  parseConnectionString,
  resolveDatabaseConfig,
} from '../config/database';
import {
  EXPECTED_FORWARD_COLUMNS_009,
  EXPECTED_FORWARD_DEFAULT_DENY_TABLES,
  EXPECTED_FORWARD_SECURITY_HELPERS,
  EXPECTED_FORWARD_SERVICE_ROLE_RPCS,
} from './baselineSchemaManifest';

// Canonical backend/.env loading (cwd-independent, shared by every direct-Postgres entry point).
loadBackendEnv();

export type MigrationTargetOptions = DatabaseTargetOptions;
export type { ValidatedDatabaseConfig };

/**
 * Delegates to the single canonical PostgreSQL resolver in ../config/database.
 * Kept as a named export for existing callers and migration-safety tests.
 */
export function deriveAndValidateDatabaseTarget(
  options?: MigrationTargetOptions
): ValidatedDatabaseConfig {
  return resolveDatabaseConfig(options);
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

export type MigrationExecutionMode = 'migration_write' | 'read_only_audit';

/**
 * Centralized environment, authorization, production-target, and execution-mode
 * guard enforced at EVERY exported migration-runner function boundary (not only
 * CLI entry points). Caller-supplied booleans/flags are never accepted as
 * authorization overrides.
 */
export function assertMigrationExecutionGuard(
  mode: MigrationExecutionMode,
  operationName: string
): void {
  assertSafeExecutionEnvironment(operationName);

  if (mode === 'migration_write' && process.env.MEDITRACK_READ_ONLY_AUDIT === 'true') {
    throw new Error(
      `[MODE REJECTION] Operation "${operationName}" requires migration_write mode, ` +
        `but MEDITRACK_READ_ONLY_AUDIT=true restricts this process to read-only audits.`
    );
  }
}

/**
 * Inspects optional connection metadata attached to a `pg.Client` (or mock
 * carrying `host`/`port`/`user`/`connectionParameters`/`connectionString`) to
 * fail closed against production targets, project mismatches, and transaction
 * poolers that break session-level advisory locks.
 */
export function assertClientConnectionBoundary(
  client: any,
  mode: MigrationExecutionMode,
  operationName: string
): void {
  if (!client || typeof client.query !== 'function') {
    throw new Error(
      `[CONFIGURATION REJECTION] Operation "${operationName}" requires a PostgreSQL client with a query() method.`
    );
  }

  const connParams = client.connectionParameters || {};
  const rawConnStr = String(client.connectionString ?? connParams.connectionString ?? '').trim();
  let parsedUrlMeta:
    | { host: string; port: number; user: string; poolMode: string; pgbouncer: boolean }
    | undefined;
  if (rawConnStr) {
    const parsed = parseConnectionString(rawConnStr);
    parsedUrlMeta = {
      host: parsed.host,
      port: parsed.port,
      user: parsed.user,
      poolMode: parsed.poolMode,
      pgbouncer: parsed.pgbouncer,
    };
  }

  const host = String(client.host ?? connParams.host ?? parsedUrlMeta?.host ?? '').trim();
  const user = String(client.user ?? connParams.user ?? parsedUrlMeta?.user ?? '').trim();
  const rawPort = client.port ?? connParams.port ?? parsedUrlMeta?.port;
  const poolMode = String(
    client.poolMode ?? connParams.poolMode ?? parsedUrlMeta?.poolMode ?? ''
  ).trim();
  const pgbouncer =
    client.pgbouncer ?? connParams.pgbouncer ?? parsedUrlMeta?.pgbouncer;

  const normalizedHost = host.toLowerCase();
  const normalizedUser = user.toLowerCase();

  if (normalizedHost && ['localhost', '127.0.0.1', '::1'].includes(normalizedHost)) {
    throw new Error(
      `[DATABASE TARGET REJECTION] Operation "${operationName}" rejected localhost/loopback client host "${host}".`
    );
  }

  const prodRefs = getProductionProjectRefs();
  for (const prodRef of prodRefs) {
    if (
      (normalizedHost && normalizedHost.includes(prodRef)) ||
      (normalizedUser && normalizedUser.includes(prodRef))
    ) {
      throw new Error(
        `[CRITICAL DATABASE GUARD REJECTION] Operation "${operationName}" rejected client targeting production reference "${prodRef}".`
      );
    }
  }

  const approvedRefs = (process.env.APPROVED_TEST_PROJECT_REF || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  if (normalizedHost) {
    const directMatch = normalizedHost.match(/^db\.([a-z0-9_-]+)\.supabase\.co$/);
    const poolerMatch = normalizedHost.match(/^([a-z0-9_-]+)\.pooler\.supabase\.com$/);
    const isSharedPooler = /^aws-[a-z0-9-]+\.pooler\.supabase\.com$/.test(normalizedHost);
    const refFromHost = directMatch ? directMatch[1] : !isSharedPooler && poolerMatch ? poolerMatch[1] : '';

    if (refFromHost && approvedRefs.length > 0 && !approvedRefs.includes(refFromHost)) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Operation "${operationName}" rejected client host "${host}" (project "${refFromHost}" != approved [${approvedRefs.join(', ')}]).`
      );
    }

    if (isSharedPooler && normalizedUser) {
      const userParts = normalizedUser.split('.');
      if (userParts.length !== 2 || !userParts[0] || !userParts[1]) {
        throw new Error(
          `[DATABASE TARGET MISMATCH] Operation "${operationName}" requires project-qualified username (postgres.<ref>) on shared pooler "${host}".`
        );
      }
      if (approvedRefs.length > 0 && !approvedRefs.includes(userParts[1])) {
        throw new Error(
          `[DATABASE TARGET MISMATCH] Operation "${operationName}" rejected shared-pooler user project "${userParts[1]}" (expected [${approvedRefs.join(', ')}]).`
        );
      }
    }
  } else if (normalizedUser) {
    const userParts = normalizedUser.split('.');
    if (userParts.length === 2 && userParts[1] && approvedRefs.length > 0 && !approvedRefs.includes(userParts[1])) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Operation "${operationName}" rejected client user project "${userParts[1]}" (expected [${approvedRefs.join(', ')}]).`
      );
    }
  }

  if (
    mode === 'migration_write' &&
    (host ||
      rawPort !== undefined ||
      poolMode ||
      pgbouncer !== undefined ||
      process.env.DB_POOL_MODE ||
      process.env.PGPOOLMODE ||
      process.env.DB_PGBOUNCER)
  ) {
    assertSessionAffinityConnection(
      {
        host: host || undefined,
        port: rawPort,
        poolMode: poolMode || undefined,
        pgbouncer: pgbouncer ?? (String(process.env.DB_PGBOUNCER || '').trim().toLowerCase() === 'true' ? true : undefined),
      },
      operationName
    );
  }
}

export type MigrationLedgerIssueSeverity = 'error' | 'warning';

export type MigrationLedgerIssueCode =
  | 'INVALID_LOCAL_FILENAME'
  | 'INVALID_LOCAL_VERSION'
  | 'DUPLICATE_LOCAL_VERSION'
  | 'DUPLICATE_LOCAL_FILENAME'
  | 'INVALID_REMOTE_VERSION'
  | 'INVALID_REMOTE_NAME'
  | 'DUPLICATE_REMOTE_VERSION'
  | 'DUPLICATE_REMOTE_FILENAME'
  | 'ORPHANED_REMOTE_LEDGER_ENTRY'
  | 'FILENAME_MISMATCH'
  | 'CHECKSUM_INVALID'
  | 'CHECKSUM_MISMATCH'
  | 'MISSING_REMOTE_RECORD';

export interface MigrationLedgerIssue {
  code: MigrationLedgerIssueCode;
  severity: MigrationLedgerIssueSeverity;
  version: string;
  localFile?: string;
  remoteFile?: string;
  storedChecksum?: string;
  localChecksum?: string;
  message: string;
}

export interface LocalMigrationFileEntry {
  version: string;
  file: string;
  checksum: string;
  content: string;
}

export interface MigrationLedgerVerificationResult {
  issues: MigrationLedgerIssue[];
  blockingErrors: MigrationLedgerIssue[];
  warnings: MigrationLedgerIssue[];
  pendingLocalFiles: LocalMigrationFileEntry[];
  matchedVersions: string[];
  comparisons: RemoteSchemaComparisonEntry[];
}

const MIGRATION_FILENAME_REGEX = /^([0-9]+)_([A-Za-z0-9][A-Za-z0-9._-]*)\.sql$/;
const NUMERIC_VERSION_REGEX = /^[0-9]+$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

function canonicalizeNumericVersion(version: string): string {
  return String(version || '').trim().replace(/^0+(?=\d)/, '');
}

function compareCanonicalNumericVersions(a: string, b: string): number {
  const ca = canonicalizeNumericVersion(a);
  const cb = canonicalizeNumericVersion(b);
  if (ca.length !== cb.length) return ca.length - cb.length;
  return ca.localeCompare(cb);
}

/**
 * Pure, non-destructive verification comparing local migration files against
 * raw remote `public.schema_migrations` rows. Explicitly classifies every
 * mismatch, duplicate, malformed version/name, orphan row, hash error, and
 * out-of-order historical gap without deleting or rewriting any entry.
 */
export function verifyMigrationLedgerState(
  localEntries: LocalMigrationFileEntry[],
  remoteRows: AppliedMigration[],
  options: { schemaMigrationsExists: boolean }
): MigrationLedgerVerificationResult {
  const issues: MigrationLedgerIssue[] = [];
  const localByCanonical = new Map<string, LocalMigrationFileEntry>();
  const localFilenamesSeen = new Set<string>();
  const validLocalEntries: LocalMigrationFileEntry[] = [];

  for (const entry of localEntries) {
    const file = String(entry.file || '').trim();
    const version = String(entry.version || '').trim();
    const fileMatch = file.match(MIGRATION_FILENAME_REGEX);

    if (!fileMatch) {
      issues.push({
        code: 'INVALID_LOCAL_FILENAME',
        severity: 'error',
        version: version || file,
        localFile: file,
        localChecksum: entry.checksum,
        message: `[MIGRATION LEDGER INVALID] Invalid local migration filename "${file}". Expected "<digits>_<name>.sql".`,
      });
      continue;
    }

    if (!NUMERIC_VERSION_REGEX.test(version) || canonicalizeNumericVersion(version) !== canonicalizeNumericVersion(fileMatch[1])) {
      issues.push({
        code: 'INVALID_LOCAL_VERSION',
        severity: 'error',
        version,
        localFile: file,
        localChecksum: entry.checksum,
        message: `[MIGRATION LEDGER INVALID] Invalid local migration version "${version}" for file "${file}".`,
      });
      continue;
    }

    const lowerFile = file.toLowerCase();
    if (localFilenamesSeen.has(lowerFile)) {
      issues.push({
        code: 'DUPLICATE_LOCAL_FILENAME',
        severity: 'error',
        version,
        localFile: file,
        localChecksum: entry.checksum,
        message: `[MIGRATION LEDGER INVALID] Duplicate local migration filename "${file}".`,
      });
      continue;
    }
    localFilenamesSeen.add(lowerFile);

    const canonical = canonicalizeNumericVersion(version);
    const existingLocal = localByCanonical.get(canonical);
    if (existingLocal) {
      issues.push({
        code: 'DUPLICATE_LOCAL_VERSION',
        severity: 'error',
        version,
        localFile: file,
        remoteFile: existingLocal.file,
        localChecksum: entry.checksum,
        message: `[MIGRATION LEDGER INVALID] Duplicate local migration version "${version}" shared by "${existingLocal.file}" and "${file}".`,
      });
      continue;
    }

    localByCanonical.set(canonical, entry);
    validLocalEntries.push(entry);
  }

  validLocalEntries.sort((a, b) => compareCanonicalNumericVersions(a.version, b.version));

  const remoteByCanonical = new Map<string, AppliedMigration>();
  const remoteFilenamesSeen = new Set<string>();
  const validRemoteEntries: Array<{ canonical: string; row: AppliedMigration }> = [];
  let maxAppliedCanonical: string | null = null;

  if (options.schemaMigrationsExists) {
    for (const row of remoteRows) {
      const version = String(row.version ?? '').trim();
      const name = String(row.name ?? '').trim();
      const rawChecksum = row.checksum === undefined || row.checksum === null ? '' : String(row.checksum);

      if (!version || !NUMERIC_VERSION_REGEX.test(version)) {
        issues.push({
          code: 'INVALID_REMOTE_VERSION',
          severity: 'error',
          version: version || '<empty>',
          remoteFile: name || undefined,
          storedChecksum: rawChecksum,
          message: `[MIGRATION LEDGER INVALID] Remote schema_migrations row has invalid version "${version}" (name="${name}").`,
        });
        continue;
      }

      const nameMatch = name.match(MIGRATION_FILENAME_REGEX);
      if (!nameMatch || canonicalizeNumericVersion(nameMatch[1]) !== canonicalizeNumericVersion(version)) {
        issues.push({
          code: 'INVALID_REMOTE_NAME',
          severity: 'error',
          version,
          remoteFile: name || '<empty>',
          storedChecksum: rawChecksum,
          message: `[MIGRATION LEDGER INVALID] Remote schema_migrations version "${version}" has invalid or mismatched filename "${name}".`,
        });
        continue;
      }

      const lowerName = name.toLowerCase();
      if (remoteFilenamesSeen.has(lowerName)) {
        issues.push({
          code: 'DUPLICATE_REMOTE_FILENAME',
          severity: 'error',
          version,
          remoteFile: name,
          storedChecksum: rawChecksum,
          message: `[MIGRATION LEDGER INVALID] Duplicate remote schema_migrations filename "${name}".`,
        });
        continue;
      }
      remoteFilenamesSeen.add(lowerName);

      const canonical = canonicalizeNumericVersion(version);
      if (remoteByCanonical.has(canonical)) {
        const first = remoteByCanonical.get(canonical)!;
        issues.push({
          code: 'DUPLICATE_REMOTE_VERSION',
          severity: 'error',
          version,
          remoteFile: name,
          localFile: first.name,
          storedChecksum: rawChecksum,
          message: `[MIGRATION LEDGER INVALID] Duplicate remote schema_migrations version "${version}" (rows "${first.name}" and "${name}").`,
        });
        continue;
      }

      remoteByCanonical.set(canonical, {
        ...row,
        version,
        name,
        checksum: rawChecksum,
      });
      validRemoteEntries.push({ canonical, row: remoteByCanonical.get(canonical)! });

      if (maxAppliedCanonical === null || compareCanonicalNumericVersions(canonical, maxAppliedCanonical) > 0) {
        maxAppliedCanonical = canonical;
      }
    }
  }

  const comparisons: RemoteSchemaComparisonEntry[] = [];
  const pendingLocalFiles: LocalMigrationFileEntry[] = [];
  const matchedVersions: string[] = [];

  for (const local of validLocalEntries) {
    const canonical = canonicalizeNumericVersion(local.version);

    if (!options.schemaMigrationsExists) {
      comparisons.push({
        version: local.version,
        file: local.file,
        localSha256: local.checksum,
        remoteChecksum: null,
        appliedAt: null,
        status: 'SCHEMA_MIGRATIONS_ABSENT',
      });
      pendingLocalFiles.push(local);
      continue;
    }

    const remote = remoteByCanonical.get(canonical);
    if (!remote) {
      const isOutOfOrderGap =
        maxAppliedCanonical !== null &&
        compareCanonicalNumericVersions(canonical, maxAppliedCanonical) < 0;

      issues.push({
        code: 'MISSING_REMOTE_RECORD',
        severity: isOutOfOrderGap ? 'error' : 'warning',
        version: local.version,
        localFile: local.file,
        localChecksum: local.checksum,
        message: isOutOfOrderGap
          ? `[MIGRATION LEDGER DRIFT] Out-of-order gap: local migration "${local.version}" (${local.file}) is missing from schema_migrations while higher version "${maxAppliedCanonical}" is already applied.`
          : `Pending local migration "${local.version}" (${local.file}) is not yet recorded in schema_migrations.`,
      });

      comparisons.push({
        version: local.version,
        file: local.file,
        localSha256: local.checksum,
        remoteChecksum: null,
        appliedAt: null,
        status: 'MISSING_REMOTE_RECORD',
      });
      if (!isOutOfOrderGap) {
        pendingLocalFiles.push(local);
      }
      continue;
    }

    const storedChecksum = remote.checksum.trim().toLowerCase();
    const localChecksum = local.checksum.trim().toLowerCase();

    let checksumError = false;
    if (!storedChecksum) {
      checksumError = true;
      issues.push({
        code: 'CHECKSUM_INVALID',
        severity: 'error',
        version: local.version,
        localFile: local.file,
        remoteFile: remote.name,
        storedChecksum: remote.checksum,
        localChecksum: local.checksum,
        message: `[MIGRATION CHECKSUM INVALID] Migration version "${local.version}" (${local.file}) has a missing or empty checksum in schema_migrations! Historical migrations must have verifiable SHA-256 checksums.`,
      });
    } else if (!SHA256_HEX_REGEX.test(storedChecksum)) {
      checksumError = true;
      issues.push({
        code: 'CHECKSUM_INVALID',
        severity: 'error',
        version: local.version,
        localFile: local.file,
        remoteFile: remote.name,
        storedChecksum: remote.checksum,
        localChecksum: local.checksum,
        message: `[MIGRATION CHECKSUM INVALID] Migration version "${local.version}" (${local.file}) has a malformed checksum "${remote.checksum}" in schema_migrations! Expected a 64-character hexadecimal SHA-256 hash.`,
      });
    } else if (storedChecksum !== localChecksum) {
      checksumError = true;
      issues.push({
        code: 'CHECKSUM_MISMATCH',
        severity: 'error',
        version: local.version,
        localFile: local.file,
        remoteFile: remote.name,
        storedChecksum: remote.checksum,
        localChecksum: local.checksum,
        message: `[MIGRATION CHECKSUM MISMATCH] Migration version "${local.version}" (${local.file}) has been modified since it was applied! Stored checksum: ${remote.checksum}, current file checksum: ${local.checksum}. Historical migrations must be immutable.`,
      });
    }

    const filenameMismatch = remote.name !== local.file;
    if (filenameMismatch) {
      issues.push({
        code: 'FILENAME_MISMATCH',
        severity: 'error',
        version: local.version,
        localFile: local.file,
        remoteFile: remote.name,
        storedChecksum: remote.checksum,
        localChecksum: local.checksum,
        message: `[MIGRATION LEDGER DRIFT] Filename mismatch for version "${local.version}": schema_migrations records "${remote.name}", local file is "${local.file}".`,
      });
    }

    if (checksumError) {
      comparisons.push({
        version: local.version,
        file: local.file,
        localSha256: local.checksum,
        remoteChecksum: remote.checksum,
        appliedAt: remote.applied_at,
        status: !storedChecksum || !SHA256_HEX_REGEX.test(storedChecksum) ? 'INVALID_CHECKSUM' : 'MISMATCH',
      });
    } else if (filenameMismatch) {
      comparisons.push({
        version: local.version,
        file: local.file,
        localSha256: local.checksum,
        remoteChecksum: remote.checksum,
        appliedAt: remote.applied_at,
        status: 'FILENAME_MISMATCH',
      });
    } else {
      comparisons.push({
        version: local.version,
        file: local.file,
        localSha256: local.checksum,
        remoteChecksum: remote.checksum,
        appliedAt: remote.applied_at,
        status: 'MATCH',
      });
      matchedVersions.push(local.version);
    }
  }

  // Flag orphaned remote ledger rows missing from local migrations directory
  if (options.schemaMigrationsExists) {
    for (const { canonical, row } of validRemoteEntries) {
      if (!localByCanonical.has(canonical)) {
        issues.push({
          code: 'ORPHANED_REMOTE_LEDGER_ENTRY',
          severity: 'error',
          version: row.version,
          remoteFile: row.name,
          storedChecksum: row.checksum,
          message: `[MIGRATION LEDGER DRIFT] Orphaned remote ledger entry: version "${row.version}" (${row.name}) exists in schema_migrations but no matching local migration file was found.`,
        });
        comparisons.push({
          version: row.version,
          file: row.name,
          localSha256: '',
          remoteChecksum: row.checksum,
          appliedAt: row.applied_at,
          status: 'ORPHANED_REMOTE_ENTRY',
        });
      }
    }

    for (const iss of issues) {
      if (
        iss.code === 'INVALID_REMOTE_VERSION' ||
        iss.code === 'INVALID_REMOTE_NAME' ||
        iss.code === 'DUPLICATE_REMOTE_VERSION' ||
        iss.code === 'DUPLICATE_REMOTE_FILENAME'
      ) {
        comparisons.push({
          version: iss.version,
          file: iss.remoteFile || iss.localFile || '',
          localSha256: iss.localChecksum || '',
          remoteChecksum: iss.storedChecksum ?? null,
          appliedAt: null,
          status:
            iss.code === 'DUPLICATE_REMOTE_VERSION' || iss.code === 'DUPLICATE_REMOTE_FILENAME'
              ? 'DUPLICATE_ENTRY'
              : 'INVALID_REMOTE_ENTRY',
        });
      }
    }
  }

  const blockingErrors = issues.filter(i => i.severity === 'error');
  const warnings = issues.filter(i => i.severity === 'warning');

  return {
    issues,
    blockingErrors,
    warnings,
    pendingLocalFiles,
    matchedVersions,
    comparisons,
  };
}

export function formatMigrationLedgerBlockingError(
  verification: MigrationLedgerVerificationResult
): string {
  return verification.blockingErrors.map(e => e.message).join(' | ');
}

function readLocalMigrationEntries(migrationsDir: string): LocalMigrationFileEntry[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  const entries: LocalMigrationFileEntry[] = [];
  for (const file of files) {
    const versionMatch = file.match(/^([0-9]+)/);
    const version = versionMatch ? versionMatch[1] : '';
    const fullPath = path.join(migrationsDir, file);
    const content = fs.readFileSync(fullPath, 'utf-8');
    assertNonDestructiveSql(content, file);
    const checksum = crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
    entries.push({ version, file, checksum, content });
  }
  return entries;
}

/**
 * Read-only PostgreSQL duplicate preflight before applying migration 005 (`uq_deliv_logs_notif_channel`).
 */
async function inspectMigration005DuplicatePreflightPgInternal(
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

export async function inspectMigration005DuplicatePreflightPg(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Migration005PreflightReport> {
  assertMigrationExecutionGuard('read_only_audit', 'inspectMigration005DuplicatePreflightPg');
  assertClientConnectionBoundary(client, 'read_only_audit', 'inspectMigration005DuplicatePreflightPg');
  return inspectMigration005DuplicatePreflightPgInternal(client);
}

async function assertMigration005PreflightCleanPgInternal(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Migration005PreflightReport> {
  const report = await inspectMigration005DuplicatePreflightPgInternal(client);
  if (!report.clean) {
    throw new Error(formatMigration005PreflightError(report));
  }
  return report;
}

export async function assertMigration005PreflightCleanPg(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Migration005PreflightReport> {
  assertMigrationExecutionGuard('read_only_audit', 'assertMigration005PreflightCleanPg');
  assertClientConnectionBoundary(client, 'read_only_audit', 'assertMigration005PreflightCleanPg');
  return assertMigration005PreflightCleanPgInternal(client);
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
 * Single canonical PostgreSQL advisory lock key pair aliased from config/database.ts.
 *
 * The runner takes the SESSION-level lock `pg_try_advisory_lock(k1, k2)` because
 * it executes a separate transaction per migration file (a transaction-level lock
 * would release prematurely on per-migration COMMIT). Baseline ledger repair
 * takes `pg_advisory_xact_lock(k1, k2)` on the EXACT SAME key pair inside its
 * single transaction. Because session- and transaction-level advisory locks share
 * PostgreSQL's advisory lock namespace, both runners mutually exclude each other.
 */
export const MIGRATION_ADVISORY_LOCK_KEY1 = MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1;
export const MIGRATION_ADVISORY_LOCK_KEY2 = MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2;

/**
 * Ledger protection DDL. It has NO BEGIN / COMMIT, so callers can run it inside
 * their own transaction (runner bootstrap, baseline ledger repair).
 * Running it again on an existing ledger re-applies the protection (idempotent).
 *
 * - REVOKE ALL FROM PUBLIC removes default PUBLIC privileges.
 * - anon / authenticated are the Supabase PostgREST roles. They are revoked only
 *   when the roles exist, so the statement also works on plain PostgreSQL.
 * - Row level security with ZERO policies is added as defence in depth. The
 *   migration owner (staging `postgres`) bypasses RLS, so the runner can still
 *   SELECT / INSERT into the ledger.
 */
export const SCHEMA_MIGRATIONS_PROTECTION_DDL = `
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.schema_migrations FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.schema_migrations FROM authenticated';
  END IF;
END
$$;

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
`;

/**
 * Full ledger bootstrap: create (if absent) + protection in ONE transaction.
 *
 * Sent as ONE multi-statement simple query so PostgreSQL applies it in a single
 * implicit transaction: the ledger is never exposed between CREATE TABLE and the
 * REVOKE / RLS statements. The protection block is shared with baseline ledger
 * repair.
 */
export const SCHEMA_MIGRATIONS_LEDGER_DDL = `
BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version VARCHAR(50) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
${SCHEMA_MIGRATIONS_PROTECTION_DDL}
COMMIT;
`;

/**
 * Re-applies the ledger protection on an existing ledger.
 * Safe inside an already-open transaction (no BEGIN / COMMIT here).
 * The owner (staging `postgres`) bypasses RLS with zero policies, so the
 * runner and baseline repair can still read and write the ledger.
 */
export async function protectSchemaMigrationsTable(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<void> {
  assertMigrationExecutionGuard('migration_write', 'protectSchemaMigrationsTable');
  assertClientConnectionBoundary(client, 'migration_write', 'protectSchemaMigrationsTable');
  await client.query(SCHEMA_MIGRATIONS_PROTECTION_DDL);
}

async function ensureSchemaMigrationsTableInternal(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<void> {
  await client.query(SCHEMA_MIGRATIONS_LEDGER_DDL);
}

/**
 * Ensures public.schema_migrations exists AND is protected from anon/authenticated
 * writes, atomically and without a manual post-migration step.
 */
export async function ensureSchemaMigrationsTable(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<void> {
  assertMigrationExecutionGuard('migration_write', 'ensureSchemaMigrationsTable');
  assertClientConnectionBoundary(client, 'migration_write', 'ensureSchemaMigrationsTable');
  await ensureSchemaMigrationsTableInternal(client);
}

async function acquireMigrationAdvisoryLockInternal(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<boolean> {
  const result = await client.query(
    'SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired',
    [MIGRATION_ADVISORY_LOCK_KEY1, MIGRATION_ADVISORY_LOCK_KEY2]
  );
  return result?.rows?.[0]?.acquired === true;
}

/**
 * Tries to acquire the migration runner's session-level advisory lock.
 * Returns false when another session already holds it.
 */
export async function acquireMigrationAdvisoryLock(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<boolean> {
  assertMigrationExecutionGuard('migration_write', 'acquireMigrationAdvisoryLock');
  assertClientConnectionBoundary(client, 'migration_write', 'acquireMigrationAdvisoryLock');
  return acquireMigrationAdvisoryLockInternal(client);
}

async function releaseMigrationAdvisoryLockInternal(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<boolean> {
  const result = await client.query('SELECT pg_advisory_unlock($1::int4, $2::int4) AS pg_advisory_unlock', [
    MIGRATION_ADVISORY_LOCK_KEY1,
    MIGRATION_ADVISORY_LOCK_KEY2,
  ]);
  const unlocked = result?.rows?.[0]?.pg_advisory_unlock;
  return unlocked === undefined ? true : unlocked === true;
}

/**
 * Releases the migration runner's session-level advisory lock.
 * Must run on the same connection that acquired it.
 */
export async function releaseMigrationAdvisoryLock(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<void> {
  assertMigrationExecutionGuard('migration_write', 'releaseMigrationAdvisoryLock');
  assertClientConnectionBoundary(client, 'migration_write', 'releaseMigrationAdvisoryLock');
  const released = await releaseMigrationAdvisoryLockInternal(client);
  if (!released) {
    console.warn(
      `[MIGRATION LOCK] pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY1}, ${MIGRATION_ADVISORY_LOCK_KEY2}) returned false (lock was not held by this session).`
    );
  }
}

async function getAppliedMigrationRowsInternal(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<AppliedMigration[]> {
  const result = await client.query(
    'SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC'
  );
  return (result.rows || []).map((row: any) => ({
    version: row.version === undefined || row.version === null ? '' : String(row.version),
    name: row.name === undefined || row.name === null ? '' : String(row.name),
    checksum: row.checksum === undefined || row.checksum === null ? '' : String(row.checksum),
    applied_at: row.applied_at === undefined || row.applied_at === null ? '' : String(row.applied_at),
  }));
}

/**
 * Retrieves map of already applied migration versions (guarded read-only query).
 */
export async function getAppliedMigrationVersions(
  client: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<Map<string, AppliedMigration>> {
  assertMigrationExecutionGuard('read_only_audit', 'getAppliedMigrationVersions');
  assertClientConnectionBoundary(client, 'read_only_audit', 'getAppliedMigrationVersions');
  const rows = await getAppliedMigrationRowsInternal(client);
  const map = new Map<string, AppliedMigration>();
  for (const row of rows) {
    map.set(row.version, row);
  }
  return map;
}

/**
 * Applies unapplied migrations sequentially in deterministic order.
 * Tracks applied migrations in public.schema_migrations with SHA-256 checksums.
 * Guarded at the function boundary: callers cannot bypass environment, authorization,
 * production-target, execution-mode, or session-affinity checks.
 */
export async function runMigrations(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  migrationsDir: string = path.resolve(__dirname, '../../migrations')
): Promise<MigrationSummary> {
  assertMigrationExecutionGuard('migration_write', 'runMigrations');
  assertClientConnectionBoundary(client, 'migration_write', 'runMigrations');

  const lockAcquired = await acquireMigrationAdvisoryLockInternal(client);
  if (!lockAcquired) {
    throw new Error(
      `[MIGRATION LOCK BUSY] Another migration or baseline-repair runner holds the MediTrack advisory lock ` +
        `(${MIGRATION_ADVISORY_LOCK_KEY1}, ${MIGRATION_ADVISORY_LOCK_KEY2}). No migration was applied. Retry after the other runner finishes.`
    );
  }

  try {
    return await runMigrationsWithLockHeld(client, migrationsDir);
  } finally {
    try {
      const released = await releaseMigrationAdvisoryLockInternal(client);
      if (!released) {
        console.warn(
          `[MIGRATION LOCK] pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY1}, ${MIGRATION_ADVISORY_LOCK_KEY2}) returned false during cleanup.`
        );
      }
    } catch (releaseErr: any) {
      // The lock is also released when the connection closes. Never mask the real error.
      console.warn(
        `[MIGRATION LOCK] Explicit advisory lock release failed; the lock will be released when the connection closes: ${sanitizeErrorMessage(
          releaseErr?.message || String(releaseErr)
        )}`
      );
    }
  }
}

async function runMigrationsWithLockHeld(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  migrationsDir: string
): Promise<MigrationSummary> {
  await ensureSchemaMigrationsTableInternal(client);
  const remoteRows = await getAppliedMigrationRowsInternal(client);
  const localEntries = readLocalMigrationEntries(migrationsDir);

  const verification = verifyMigrationLedgerState(localEntries, remoteRows, {
    schemaMigrationsExists: true,
  });

  if (verification.blockingErrors.length > 0) {
    throw new Error(formatMigrationLedgerBlockingError(verification));
  }

  const summary: MigrationSummary = {
    total: localEntries.length,
    applied: 0,
    skipped: 0,
    appliedVersions: [],
    skippedVersions: [],
  };

  for (const version of verification.matchedVersions) {
    const entry = localEntries.find(e => e.version === version);
    const remote = remoteRows.find(r => canonicalizeNumericVersion(r.version) === canonicalizeNumericVersion(version));
    console.log(
      `[Migration] Version ${version} (${entry?.file || ''}) already applied at ${remote?.applied_at || ''} with matching checksum (${(entry?.checksum || '').substring(0, 12)}...). Skipping.`
    );
    summary.skipped++;
    summary.skippedVersions.push(version);
  }

  for (const entry of verification.pendingLocalFiles) {
    const { version, file, checksum, content } = entry;

    if (version === '005') {
      await assertMigration005PreflightCleanPgInternal(client);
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
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr: any) {
        console.warn(
          `[Migration] ROLLBACK failed after migration error for ${file} (original error preserved): ${sanitizeErrorMessage(
            rollbackErr?.message || String(rollbackErr)
          )}`
        );
      }
      const sanitized = sanitizeErrorMessage(err?.message || String(err));
      throw new Error(`Failed applying migration ${file}: ${sanitized}`);
    }
  }

  return summary;
}

/**
 * Main migration entry point.
 */
export async function run(): Promise<void> {
  assertMigrationExecutionGuard('migration_write', 'Database Migration');

  console.log('--- MediTrack Database Migration Runner ---');

  let config: ValidatedDatabaseConfig;
  try {
    config = deriveAndValidateDatabaseTarget({ requireSessionAffinity: true });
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
      console.log('8. Run backend/migrations/006_enable_overdue_dispatches_rls.sql');
      console.log('9. Run backend/migrations/007_security_definer_hardening.sql');
      console.log('10. Run backend/migrations/008_profile_privilege_and_caretaker_rls.sql');
      console.log('11. Run backend/migrations/009_schema_integrity_and_workflows.sql');
      console.log('12. Run backend/migrations/010_transactional_workflows_and_hardening.sql');
      console.log('13. Run backend/migrations/011_caretaker_rpcs_and_hardening.sql');
      console.log('Run the files in this exact numeric order. Do not skip 007 or 008-011: they enforce');
      console.log('SECURITY DEFINER hardening, profile privilege boundaries, active-account RLS, and atomic RPCs.');
      console.log('======================================================\n');
      throw new Error(`[CONFIGURATION ERROR] Migration aborted: ${err.message}`);
    }
    throw err;
  }

  console.log(`Target: ${config.sanitizedTarget}`);
  const client = createPostgresClient(config);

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
  assertMigrationExecutionGuard('read_only_audit', 'Migration 005 Read-Only Duplicate Preflight');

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

export interface RemoteSchemaComparisonEntry {
  version: string;
  file: string;
  localSha256: string;
  remoteChecksum: string | null;
  appliedAt: string | null;
  status:
    | 'MATCH'
    | 'MISMATCH'
    | 'MISSING_REMOTE_RECORD'
    | 'SCHEMA_MIGRATIONS_ABSENT'
    | 'FILENAME_MISMATCH'
    | 'INVALID_CHECKSUM'
    | 'ORPHANED_REMOTE_ENTRY'
    | 'INVALID_REMOTE_ENTRY'
    | 'DUPLICATE_ENTRY';
}

export interface RemoteMigrationAuditReport {
  schemaMigrationsExists: boolean;
  schemaMigrationsColumns: Array<{ columnName: string; dataType: string }>;
  comparisons: RemoteSchemaComparisonEntry[];
  ledgerIssues: MigrationLedgerIssue[];
  blockingErrors: MigrationLedgerIssue[];
  warnings: MigrationLedgerIssue[];
  ddlChecks: Array<{ name: string; present: boolean; details: string }>;
  forwardSecurityChecks: Array<{ name: string; passed: boolean; details: string }>;
  duplicatePreflight: Migration005PreflightReport;
}

/**
 * Pure read-only direct PostgreSQL audit comparing public.schema_migrations,
 * live DDL objects for migrations 001-005, and duplicate (notification_id, channel) preflight.
 * Guarded at the function boundary in read_only_audit mode; executes zero mutating SQL statements.
 */
export async function auditRemoteMigrationsPg(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  migrationsDir: string = path.resolve(__dirname, '../../migrations')
): Promise<RemoteMigrationAuditReport> {
  assertMigrationExecutionGuard('read_only_audit', 'auditRemoteMigrationsPg');
  assertClientConnectionBoundary(client, 'read_only_audit', 'auditRemoteMigrationsPg');

  const regRes = await client.query(
    `SELECT to_regclass('public.schema_migrations')::text AS table_name`
  );
  const schemaMigrationsExists = Boolean(regRes?.rows?.[0]?.table_name);

  let schemaMigrationsColumns: Array<{ columnName: string; dataType: string }> = [];
  let remoteRows: AppliedMigration[] = [];

  if (schemaMigrationsExists) {
    const colRes = await client.query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'schema_migrations'
      ORDER BY ordinal_position ASC
    `);
    schemaMigrationsColumns = (colRes?.rows || []).map((r: any) => ({
      columnName: String(r.column_name),
      dataType: String(r.data_type),
    }));

    remoteRows = await getAppliedMigrationRowsInternal(client);
  }

  const localEntries = fs.existsSync(migrationsDir)
    ? fs
        .readdirSync(migrationsDir)
        .filter(f => f.endsWith('.sql'))
        .sort()
        .map(file => {
          const versionMatch = file.match(/^([0-9]+)/);
          const version = versionMatch ? versionMatch[1] : '';
          const content = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
          const checksum = crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
          return { version, file, checksum, content };
        })
    : [];

  const verification = verifyMigrationLedgerState(localEntries, remoteRows, {
    schemaMigrationsExists,
  });
  const comparisons = verification.comparisons;

  const ddlChecks: Array<{ name: string; present: boolean; details: string }> = [];

  const tblRes = await client.query(`
    SELECT c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname IN (
        'profiles', 'medicines', 'medication_schedules', 'scheduled_doses',
        'notifications', 'notification_preferences', 'notification_delivery_logs',
        'overdue_alert_dispatches'
      )
  `);
  const tblSet = new Set<string>((tblRes?.rows || []).map((r: any) => String(r.table_name)));
  for (const [label, tbl] of [
    ['001 table scheduled_doses', 'scheduled_doses'],
    ['001 table notifications', 'notifications'],
    ['001 table notification_delivery_logs', 'notification_delivery_logs'],
    ['003 table overdue_alert_dispatches', 'overdue_alert_dispatches'],
  ]) {
    ddlChecks.push({
      name: label,
      present: tblSet.has(tbl),
      details: tblSet.has(tbl) ? 'table present' : 'missing',
    });
  }

  const colResDdl = await client.query(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'notification_delivery_logs' AND column_name = 'idempotency_key')
        OR (table_name = 'notifications' AND column_name = 'idempotency_key')
        OR (table_name = 'scheduled_doses' AND column_name IN (
          'overdue_alert_state', 'patient_overdue_alert_sent',
          'overdue_processing_started_at', 'overdue_worker_id',
          'overdue_claim_token', 'overdue_last_error'
        ))
      )
  `);
  const colSetDdl = new Set<string>((colResDdl?.rows || []).map((r: any) => `${r.table_name}.${r.column_name}`));
  for (const colKey of [
    'notification_delivery_logs.idempotency_key',
    'notifications.idempotency_key',
    'scheduled_doses.overdue_alert_state',
    'scheduled_doses.patient_overdue_alert_sent',
    'scheduled_doses.overdue_processing_started_at',
    'scheduled_doses.overdue_worker_id',
    'scheduled_doses.overdue_claim_token',
    'scheduled_doses.overdue_last_error',
  ]) {
    ddlChecks.push({
      name: `column ${colKey}`,
      present: colSetDdl.has(colKey),
      details: colSetDdl.has(colKey) ? 'column present' : 'missing',
    });
  }

  const idxRes = await client.query(`
    SELECT
      c.relname AS index_name,
      i.indisunique,
      pg_get_indexdef(c.oid) AS index_def
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_index i ON i.indexrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relname IN ('idx_deliv_logs_idempotency', 'uq_deliv_logs_notif_channel')
  `);
  const idxMap = new Map<string, any>((idxRes?.rows || []).map((r: any) => [String(r.index_name), r]));
  ddlChecks.push({
    name: '002 idx_deliv_logs_idempotency',
    present: Boolean(idxMap.get('idx_deliv_logs_idempotency')?.indisunique),
    details: String(idxMap.get('idx_deliv_logs_idempotency')?.index_def || 'missing'),
  });
  ddlChecks.push({
    name: '005 uq_deliv_logs_notif_channel',
    present: Boolean(idxMap.get('uq_deliv_logs_notif_channel')?.indisunique),
    details: String(idxMap.get('uq_deliv_logs_notif_channel')?.index_def || 'missing'),
  });

  const conRes = await client.query(`
    SELECT c.conname, c.contype
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public'
      AND c.conname IN ('uq_overdue_dose_recipient_role', 'uq_notifications_idempotency_key')
  `);
  const conSet = new Set<string>((conRes?.rows || []).map((r: any) => String(r.conname)));
  ddlChecks.push({
    name: '003 uq_overdue_dose_recipient_role',
    present: conSet.has('uq_overdue_dose_recipient_role'),
    details: conSet.has('uq_overdue_dose_recipient_role') ? 'unique constraint present' : 'missing',
  });
  ddlChecks.push({
    name: '005 uq_notifications_idempotency_key',
    present: conSet.has('uq_notifications_idempotency_key'),
    details: conSet.has('uq_notifications_idempotency_key') ? 'unique constraint present' : 'missing',
  });

  const fnRes = await client.query(`
    SELECT p.proname, p.prosecdef, p.proconfig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'fenced_update_overdue_dispatch',
        'create_or_get_idempotent_notification',
        'claim_or_create_in_app_delivery'
      )
  `);
  const fnMap = new Map<string, any>((fnRes?.rows || []).map((r: any) => [String(r.proname), r]));
  for (const [label, fnName] of [
    ['004 fenced_update_overdue_dispatch', 'fenced_update_overdue_dispatch'],
    ['005 create_or_get_idempotent_notification', 'create_or_get_idempotent_notification'],
    ['005 claim_or_create_in_app_delivery', 'claim_or_create_in_app_delivery'],
  ]) {
    const fnRow = fnMap.get(fnName);
    const hasSearchPath = Array.isArray(fnRow?.proconfig) && fnRow.proconfig.some((c: string) => c.startsWith('search_path='));
    ddlChecks.push({
      name: label,
      present: Boolean(fnRow && fnRow.prosecdef === true && hasSearchPath),
      details: fnRow
        ? `prosecdef=${fnRow.prosecdef}, proconfig=${JSON.stringify(fnRow.proconfig || [])}`
        : 'missing',
    });
  }

  const duplicatePreflight = await inspectMigration005DuplicatePreflightPgInternal(client);

  // Read-only forward security invariant checks for migrations 008-011
  const forwardSecurityChecks: Array<{ name: string; passed: boolean; details: string }> = [];

  const fwdColRes = await client.query(`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'medicines' AND column_name = 'prescription_id')
        OR (table_name = 'prescriptions' AND column_name IN ('revoked_at', 'revoked_reason'))
      )
  `);
  const fwdColSet = new Set<string>(
    (fwdColRes?.rows || []).map((r: any) => `${r.table_name}.${r.column_name}`)
  );
  for (const spec of EXPECTED_FORWARD_COLUMNS_009) {
    const key = `${spec.table}.${spec.column}`;
    forwardSecurityChecks.push({
      name: `009 column ${key}`,
      passed: fwdColSet.has(key),
      details: fwdColSet.has(key) ? 'present' : 'missing (apply migration 009)',
    });
  }

  const fwdTblRes = await client.query(`
    SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled,
           (SELECT COUNT(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policy_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = ANY($1::text[])
  `, [EXPECTED_FORWARD_DEFAULT_DENY_TABLES]);
  const fwdTblMap = new Map<string, any>(
    (fwdTblRes?.rows || []).map((r: any) => [String(r.table_name), r])
  );
  for (const tbl of EXPECTED_FORWARD_DEFAULT_DENY_TABLES) {
    const row = fwdTblMap.get(tbl);
    const ok = Boolean(row && row.rls_enabled === true && Number(row.policy_count) === 0);
    forwardSecurityChecks.push({
      name: `010 default-deny table ${tbl}`,
      passed: ok,
      details: row
        ? `rls_enabled=${row.rls_enabled}, policy_count=${row.policy_count}`
        : 'missing (apply migration 010)',
    });
  }

  const fwdFnRes = await client.query(`
    SELECT
      p.proname AS function_name,
      p.prosecdef AS security_definer,
      p.proconfig AS proconfig,
      has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_execute
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY($1::text[])
  `, [[...EXPECTED_FORWARD_SECURITY_HELPERS, ...EXPECTED_FORWARD_SERVICE_ROLE_RPCS]]);
  const fwdFnMap = new Map<string, any>(
    (fwdFnRes?.rows || []).map((r: any) => [String(r.function_name), r])
  );

  for (const helper of EXPECTED_FORWARD_SECURITY_HELPERS) {
    const row = fwdFnMap.get(helper);
    const hasSearchPath =
      Array.isArray(row?.proconfig) &&
      row.proconfig.some((c: string) => c.replace(/\s+/g, '') === 'search_path=public,pg_temp');
    forwardSecurityChecks.push({
      name: `008-011 helper ${helper}`,
      passed: Boolean(row && hasSearchPath),
      details: row
        ? `prosecdef=${row.security_definer}, proconfig=${JSON.stringify(row.proconfig || [])}`
        : 'missing',
    });
  }

  for (const rpc of EXPECTED_FORWARD_SERVICE_ROLE_RPCS) {
    const row = fwdFnMap.get(rpc);
    const hasSearchPath =
      Array.isArray(row?.proconfig) &&
      row.proconfig.some((c: string) => c.replace(/\s+/g, '') === 'search_path=public,pg_temp');
    const grantsOk =
      row &&
      row.public_execute === false &&
      row.anon_execute === false &&
      row.authenticated_execute === false &&
      row.service_role_execute === true;
    forwardSecurityChecks.push({
      name: `009-011 service_role RPC ${rpc}`,
      passed: Boolean(row && row.security_definer === true && hasSearchPath && grantsOk),
      details: row
        ? `secdef=${row.security_definer}, searchPath=${hasSearchPath}, public=${row.public_execute}, anon=${row.anon_execute}, auth=${row.authenticated_execute}, service=${row.service_role_execute}`
        : 'missing',
    });
  }

  return {
    schemaMigrationsExists,
    schemaMigrationsColumns,
    comparisons,
    ledgerIssues: verification.issues,
    blockingErrors: verification.blockingErrors,
    warnings: verification.warnings,
    ddlChecks,
    forwardSecurityChecks,
    duplicatePreflight,
  };
}

/**
 * CLI entry point (`--audit-remote`) for Task 2 direct read-only PostgreSQL migration inspection.
 * Fails closed with `[BLOCKED]` when direct database credentials (`DB_PASSWORD` / `DATABASE_URL`) are unavailable.
 */
export async function runRemoteMigrationAudit(): Promise<RemoteMigrationAuditReport> {
  assertMigrationExecutionGuard('read_only_audit', 'Read-Only Direct PostgreSQL Migration Audit');

  console.log('--- MediTrack Direct PostgreSQL Read-Only Migration Audit ---');
  let config: ValidatedDatabaseConfig;
  try {
    config = deriveAndValidateDatabaseTarget();
  } catch (err: any) {
    if (err.message && err.message.includes('[CONFIGURATION REQUIRED]')) {
      console.error(`⚠️  [BLOCKED] Direct PostgreSQL migration audit requires DB_PASSWORD or DATABASE_URL: ${err.message}`);
    }
    throw err;
  }

  console.log(`Target (read-only): ${config.sanitizedTarget}`);
  console.log(
    `Configuration source: ${config.source}; TLS certificate verification: enabled` +
      `${config.caPath ? ' (Supabase CA certificate loaded)' : ' (system trust store)'}.`
  );
  const client = createPostgresClient(config);

  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    let report: RemoteMigrationAuditReport;
    try {
      report = await auditRemoteMigrationsPg(client);
      await client.query('COMMIT');
    } catch (auditErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw auditErr;
    }
    console.log(`public.schema_migrations exists (to_regclass): ${report.schemaMigrationsExists}`);
    if (report.schemaMigrationsExists) {
      console.log('schema_migrations columns:', JSON.stringify(report.schemaMigrationsColumns));
    }
    console.log('Migration checksum comparisons:', JSON.stringify(report.comparisons, null, 2));
    console.log('Ledger blocking errors:', JSON.stringify(report.blockingErrors, null, 2));
    console.log('Ledger warnings:', JSON.stringify(report.warnings, null, 2));
    console.log('DDL checks:', JSON.stringify(report.ddlChecks, null, 2));
    console.log('Forward security checks (008-011):', JSON.stringify(report.forwardSecurityChecks, null, 2));
    console.log('005 duplicate preflight:', JSON.stringify(report.duplicatePreflight, null, 2));
    return report;
  } finally {
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  const runner =
    process.argv.includes('--repair-baseline') || process.argv.includes('--plan-baseline-repair')
      ? () => import('./baselineRepair').then(m => m.runBaselineRepairCli())
      : process.argv.includes('--audit-remote')
      ? runRemoteMigrationAudit
      : process.argv.includes('--preflight-005')
      ? runReadOnlyPreflight005
      : run;
  runner().catch((err) => {
    console.error('Migration aborted:', sanitizeErrorMessage(err.message || String(err)));
    process.exit(1);
  });
}
