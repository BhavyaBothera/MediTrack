import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  extractProjectRef,
  getProductionProjectRefs,
  isKnownProductionProjectRef,
} from '../utils/environmentGuard';
import {
  MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1,
  MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2,
  resolveDatabaseConfig,
  createPostgresClient,
  DatabaseTargetOptions,
  ValidatedDatabaseConfig,
} from '../config/database';
import {
  assertNonDestructiveSql,
  assertClientConnectionBoundary,
  inspectMigration005DuplicatePreflightPg,
  formatMigration005PreflightError,
  Migration005PreflightReport,
  sanitizeErrorMessage,
  protectSchemaMigrationsTable,
  SCHEMA_MIGRATIONS_PROTECTION_DDL,
} from './migrate';
import {
  EXPECTED_COLUMN_COMMENTS,
  EXPECTED_CONSTRAINTS,
  EXPECTED_FORWARD_COLUMNS_009,
  EXPECTED_FORWARD_DEFAULT_DENY_TABLES,
  EXPECTED_FORWARD_SECURITY_HELPERS,
  EXPECTED_FORWARD_SERVICE_ROLE_RPCS,
  EXPECTED_INDEXES,
  EXPECTED_RLS_POLICIES,
  EXPECTED_TRIGGERS,
  FORWARD_HARDENING_MIGRATIONS,
  extractExpectedColumnsFromMigrations,
  normalizeSqlExpr,
  normalizeTriggerDef,
} from './baselineSchemaManifest';

export { FORWARD_HARDENING_MIGRATIONS };

/**
 * Resolves the ONLY project baseline ledger repair may target.
 *
 * Phase 4.7C: the previously hardcoded target (zadepztpubocvhjivlvj) was
 * confirmed by the Supabase dashboard to be MAIN PRODUCTION, so it is now a
 * hard-rejected production identity. The operator must explicitly configure a
 * separate staging project reference; there is no default and no fallback.
 */
export function resolveBaselineRepairProjectRef(): string {
  const ref = (process.env.BASELINE_REPAIR_PROJECT_REF || '').trim().toLowerCase();

  if (!ref) {
    throw new Error(
      '[BASELINE PROJECT IDENTITY REJECTION] BASELINE_REPAIR_PROJECT_REF is required. ' +
        'Baseline repair is only permitted against an explicitly configured, non-production staging project.'
    );
  }

  if (!/^[a-z0-9_-]+$/.test(ref)) {
    throw new Error(
      `[BASELINE PROJECT IDENTITY REJECTION] Malformed BASELINE_REPAIR_PROJECT_REF ("${ref}"). ` +
        'It must contain only letters, digits, "_" or "-".'
    );
  }

  if (isKnownProductionProjectRef(ref) || getProductionProjectRefs().includes(ref)) {
    throw new Error(
      `[CRITICAL DATABASE GUARD REJECTION] BASELINE_REPAIR_PROJECT_REF "${ref}" is a confirmed PRODUCTION project. ` +
        'Baseline ledger repair against production is unconditionally prohibited.'
    );
  }

  return ref;
}
// Re-exported alias to the single canonical lock key pair in config/database.ts.
// Baseline repair and migration runner MUST share this pair for mutual exclusion.
export const BASELINE_ADVISORY_LOCK_KEY1 = MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1;
export const BASELINE_ADVISORY_LOCK_KEY2 = MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2;

export interface HistoricalBaselineSpec {
  version: string;
  file: string;
  expectedSha256: string;
}

/**
 * Forward hardening migration that redefines public.is_caretaker_for_patient.
 * Baseline parity must compare the live function against THIS definition, not
 * the historical 001 definition, otherwise a hardened database looks modified.
 * 001-006 stay byte-for-byte immutable; this file is pinned by its own checksum.
 */
export const OVERDUE_RLS_HARDENING_MIGRATION = {
  version: '006',
  file: '006_enable_overdue_dispatches_rls.sql',
  expectedSha256: 'f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb',
} as const;

export const SECURITY_DEFINER_HARDENING_MIGRATION = {
  version: '007',
  file: '007_security_definer_hardening.sql',
  expectedSha256: '6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d',
} as const;

export const HISTORICAL_BASELINE_MIGRATIONS: readonly HistoricalBaselineSpec[] = [
  {
    version: '001',
    file: '001_initial_schema.sql',
    expectedSha256: 'eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd',
  },
  {
    version: '002',
    file: '002_outbox_idempotency.sql',
    expectedSha256: '1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a',
  },
  {
    version: '003',
    file: '003_overdue_alert_reliability.sql',
    expectedSha256: '8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1',
  },
  {
    version: '004',
    file: '004_overdue_dispatch_atomic_fencing.sql',
    expectedSha256: '239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323',
  },
  {
    version: '005',
    file: '005_notification_creation_idempotency.sql',
    expectedSha256: 'ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0',
  },
] as const;

export const EXPECTED_001_TABLES = [
  'profiles',
  'doctors',
  'medicines',
  'medication_schedules',
  'scheduled_doses',
  'medication_logs',
  'patient_caretaker_relationships',
  'caretaker_permissions',
  'prescriptions',
  'prescription_revisions',
  'medicine_inventory',
  'inventory_transactions',
  'notifications',
  'notification_preferences',
  'notification_delivery_logs',
  'audit_logs',
] as const;

export const EXPECTED_ALL_TABLES = [
  ...EXPECTED_001_TABLES,
  'overdue_alert_dispatches',
] as const;

export const EXPECTED_FUNCTION_SIGNATURES: Readonly<Record<string, string>> = {
  update_updated_at_column: 'update_updated_at_column()',
  is_caretaker_for_patient: 'is_caretaker_for_patient(uuid,uuid)',
  fenced_update_overdue_dispatch:
    'fenced_update_overdue_dispatch(uuid,text,uuid,text,uuid,integer,text,timestamp with time zone)',
  create_or_get_idempotent_notification:
    'create_or_get_idempotent_notification(uuid,uuid,uuid,uuid,text,text,text,text,text,text)',
  claim_or_create_in_app_delivery: 'claim_or_create_in_app_delivery(uuid,text,text,text,jsonb,integer,integer)',
};

export interface LocalBaselineFile {
  version: string;
  file: string;
  sha256: string;
  content: string;
}

export interface TransactionReadOnlyReport {
  currentDatabase: string;
  currentUser: string;
  transactionReadOnly: string;
  defaultTransactionReadOnly: string;
  pgIsInRecovery: boolean;
  isReadOnly: boolean;
}

export interface LedgerConflict {
  version: string;
  reason: string;
  remoteName: string | null;
  remoteChecksum: string | null;
}

export interface BaselineLedgerState {
  exists: boolean;
  columns: Array<{ columnName: string; dataType: string }>;
  existingRows: Array<{ version: string; name: string; checksum: string; appliedAt: string }>;
  conflicts: LedgerConflict[];
  versionsToInsert: LocalBaselineFile[];
  alreadyRecordedVersions: string[];
}

export interface OverdueRlsAuditState {
  rlsEnabled: boolean;
  rlsForced: boolean;
  policyCount: number;
  classification:
    | 'preserved_default_deny_zero_policies'
    | 'disabled_rls_rejected'
    | 'unexpected_policies_rejected';
  details: string;
}

export interface BaselinePreflightReport {
  approvedProjectRef: string;
  transactionState: TransactionReadOnlyReport;
  localFiles: LocalBaselineFile[];
  ledgerState: BaselineLedgerState;
  checkedCounts: {
    tablesExpected: number;
    columnsExpected: number;
    constraintsExpected: number;
    indexesExpected: number;
    triggersExpected: number;
    functionsExpected: number;
    policiesExpected: number;
  };
  missingExtensions: string[];
  tableIssues: string[];
  columnIssues: string[];
  constraintIssues: string[];
  indexIssues: string[];
  triggerIssues: string[];
  functionChecks: Array<{ name: string; passed: boolean; reason?: string }>;
  missing001TableRls: string[];
  policyIssues: string[];
  storageBucketOk: boolean;
  overdueRlsAudit: OverdueRlsAuditState;
  duplicatePreflight005: Migration005PreflightReport;
  forwardSecurityIssues: string[];
  failures: string[];
}

export interface BaselineRepairExecutionResult {
  executed: boolean;
  advisoryLockAcquired: boolean;
  createdLedgerTable: boolean;
  protectedLedgerTable: boolean;
  insertedVersions: string[];
  skippedExistingVersions: string[];
  rolledBack: boolean;
  preflight: BaselinePreflightReport;
}

export interface PgQueryable {
  query: (sql: string, params?: any[]) => Promise<any>;
}

/**
 * Extracts normalized PL/pgSQL body text between dollar-quotes (`$$ ... $$` or `$function$ ... $function$`)
 * so CRLF pasted via SQL editors and LF committed in git compare strictly by SQL semantics.
 */
export function normalizeFunctionBody(definitionSql: string): string {
  const match = String(definitionSql || '').match(/\$(?:function)?\$\s*([\s\S]*?)\s*\$(?:function)?\$/);
  if (!match) return '';
  return match[1].replace(/\r\n/g, '\n').trim();
}

function extractLocalFunctionSql(migrationSql: string, functionName: string): string {
  const regex = new RegExp(
    `CREATE OR REPLACE FUNCTION\\s+(?:public\\.)?${functionName}\\b[\\s\\S]*?\\$\\$\\s*(?:LANGUAGE\\s+plpgsql(?:\\s+SECURITY\\s+DEFINER)?\\s*)?;`,
    'i'
  );
  const match = migrationSql.match(regex);
  return match ? match[0] : '';
}

function tryExtractJwtProjectRef(token: string | undefined): string {
  const raw = (token || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3) return '';
  try {
    const jsonStr = Buffer.from(parts[1], 'base64url').toString('utf-8');
    const payload = JSON.parse(jsonStr);
    return typeof payload?.ref === 'string' ? payload.ref.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Validates that local migration files 001-005 exist, pass non-destructive checks,
 * and match their immutable historical SHA-256 checksums.
 */
export function validateLocalBaselineMigrations(
  migrationsDir: string = path.resolve(__dirname, '../../migrations')
): { files: LocalBaselineFile[]; expectedFunctionBodies: Map<string, string> } {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`[BASELINE LOCAL INVALID] Migrations directory does not exist: ${migrationsDir}`);
  }

  const localFiles: LocalBaselineFile[] = [];
  const contentsByVersion = new Map<string, string>();

  for (const spec of HISTORICAL_BASELINE_MIGRATIONS) {
    const fullPath = path.join(migrationsDir, spec.file);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`[BASELINE LOCAL INVALID] Required baseline migration file missing: ${spec.file}`);
    }
    const content = fs.readFileSync(fullPath, 'utf-8');
    assertNonDestructiveSql(content, spec.file);
    const actualSha = crypto.createHash('sha256').update(content, 'utf-8').digest('hex').toLowerCase();
    if (actualSha !== spec.expectedSha256) {
      throw new Error(
        `[BASELINE CHECKSUM MISMATCH] Local migration ${spec.file} SHA-256 (${actualSha}) ` +
          `does not match immutable historical checksum (${spec.expectedSha256}).`
      );
    }
    localFiles.push({
      version: spec.version,
      file: spec.file,
      sha256: actualSha,
      content,
    });
    contentsByVersion.set(spec.version, content);
  }

  // H-03: Both forward hardening migrations (006 default-deny RLS and 007
  // SECURITY DEFINER hardening) are REQUIRED prerequisites. Never fall back
  // silently to migration 001's unhardened is_caretaker_for_patient definition.
  const rlsHardeningPath = path.join(migrationsDir, OVERDUE_RLS_HARDENING_MIGRATION.file);
  if (!fs.existsSync(rlsHardeningPath)) {
    throw new Error(
      `[BASELINE LOCAL INVALID] Required security prerequisite migration missing: ${OVERDUE_RLS_HARDENING_MIGRATION.file}`
    );
  }
  const rlsHardeningSql = fs.readFileSync(rlsHardeningPath, 'utf-8');
  assertNonDestructiveSql(rlsHardeningSql, OVERDUE_RLS_HARDENING_MIGRATION.file);
  const rlsHardeningSha = crypto
    .createHash('sha256')
    .update(rlsHardeningSql, 'utf-8')
    .digest('hex')
    .toLowerCase();
  if (rlsHardeningSha !== OVERDUE_RLS_HARDENING_MIGRATION.expectedSha256) {
    throw new Error(
      `[BASELINE CHECKSUM MISMATCH] Local migration ${OVERDUE_RLS_HARDENING_MIGRATION.file} SHA-256 (${rlsHardeningSha}) ` +
        `does not match the pinned RLS hardening checksum (${OVERDUE_RLS_HARDENING_MIGRATION.expectedSha256}).`
    );
  }

  const hardeningPath = path.join(migrationsDir, SECURITY_DEFINER_HARDENING_MIGRATION.file);
  if (!fs.existsSync(hardeningPath)) {
    throw new Error(
      `[BASELINE LOCAL INVALID] Required security prerequisite migration missing: ${SECURITY_DEFINER_HARDENING_MIGRATION.file} ` +
        '(fallback to unhardened migration 001 is prohibited).'
    );
  }
  const hardeningSql = fs.readFileSync(hardeningPath, 'utf-8');
  assertNonDestructiveSql(hardeningSql, SECURITY_DEFINER_HARDENING_MIGRATION.file);
  const hardeningSha = crypto
    .createHash('sha256')
    .update(hardeningSql, 'utf-8')
    .digest('hex')
    .toLowerCase();
  if (hardeningSha !== SECURITY_DEFINER_HARDENING_MIGRATION.expectedSha256) {
    throw new Error(
      `[BASELINE CHECKSUM MISMATCH] Local migration ${SECURITY_DEFINER_HARDENING_MIGRATION.file} SHA-256 (${hardeningSha}) ` +
        `does not match the pinned SECURITY DEFINER hardening checksum (${SECURITY_DEFINER_HARDENING_MIGRATION.expectedSha256}).`
    );
  }

  // Forward security migrations 008-011 must remain present, non-destructive, and
  // match their pinned SHA-256 hashes (never silently bypassed; never inserted by
  // historical 001-005 baseline repair).
  for (const fwd of FORWARD_HARDENING_MIGRATIONS) {
    const fwdPath = path.join(migrationsDir, fwd.file);
    if (!fs.existsSync(fwdPath)) {
      throw new Error(
        `[BASELINE LOCAL INVALID] Required forward security migration missing: ${fwd.file}`
      );
    }
    const fwdSql = fs.readFileSync(fwdPath, 'utf-8');
    assertNonDestructiveSql(fwdSql, fwd.file);
    const fwdSha = crypto.createHash('sha256').update(fwdSql, 'utf-8').digest('hex').toLowerCase();
    if (fwdSha !== fwd.expectedSha256) {
      throw new Error(
        `[BASELINE CHECKSUM MISMATCH] Local forward migration ${fwd.file} SHA-256 (${fwdSha}) ` +
          `does not match the pinned checksum (${fwd.expectedSha256}).`
      );
    }
  }

  const expectedFunctionBodies = new Map<string, string>();
  const fnSources: Array<[string, string]> = [
    ['update_updated_at_column', contentsByVersion.get('001') || ''],
    ['is_caretaker_for_patient', hardeningSql],
    ['fenced_update_overdue_dispatch', contentsByVersion.get('004') || ''],
    ['create_or_get_idempotent_notification', contentsByVersion.get('005') || ''],
    ['claim_or_create_in_app_delivery', contentsByVersion.get('005') || ''],
  ];

  for (const [fnName, sql] of fnSources) {
    const rawDef = extractLocalFunctionSql(sql, fnName);
    const body = normalizeFunctionBody(rawDef);
    if (!body) {
      throw new Error(`[BASELINE LOCAL INVALID] Unable to parse local function definition for public.${fnName}`);
    }
    expectedFunctionBodies.set(fnName, body);
  }

  return { files: localFiles, expectedFunctionBodies };
}

/**
 * Separate dual-gate execution authorization check for mutating baseline ledger repair.
 */
export function assertBaselineRepairAuthorization(options?: { confirmExecute?: boolean }): void {
  const currentEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
  if (currentEnv === 'production') {
    throw new Error(
      '[CRITICAL SECURITY REJECTION] Baseline ledger repair is unconditionally prohibited when NODE_ENV=production.'
    );
  }

  if (process.env.TEST_EXECUTION_AUTHORIZED !== 'true') {
    throw new Error(
      '[BASELINE REPAIR AUTHORIZATION REJECTION] Baseline ledger repair requires TEST_EXECUTION_AUTHORIZED=true.'
    );
  }

  if (process.env.BASELINE_REPAIR_AUTHORIZED !== 'true') {
    throw new Error(
      '[BASELINE REPAIR AUTHORIZATION REJECTION] Baseline ledger repair requires separate gate BASELINE_REPAIR_AUTHORIZED=true.'
    );
  }

  if (options?.confirmExecute !== true) {
    throw new Error(
      '[BASELINE REPAIR AUTHORIZATION REJECTION] Write execution requires explicit confirmation flag (--execute / confirmExecute=true).'
    );
  }
}

/**
 * Fail-closed project identity validation for the configured staging project.
 * Requires a consistent non-production identity across BASELINE_REPAIR_PROJECT_REF,
 * SUPABASE_URL, APPROVED_TEST_PROJECT_REF, optional SUPABASE_PROJECT_REF / JWT claim,
 * AND PostgreSQL connection settings (never relying solely on NODE_ENV=development
 * or APPROVED_TEST_PROJECT_REF).
 */
export function assertBaselineRepairProjectIdentity(dbOptions?: DatabaseTargetOptions): void {
  const currentEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
  if (currentEnv === 'production') {
    throw new Error(
      '[CRITICAL SECURITY REJECTION] Baseline ledger repair is unconditionally blocked in NODE_ENV=production.'
    );
  }

  const approvedRef = resolveBaselineRepairProjectRef();
  const prodRefs = getProductionProjectRefs();

  const rawSupabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const urlRef = extractProjectRef(rawSupabaseUrl).toLowerCase();
  if (rawSupabaseUrl && prodRefs.some(p => rawSupabaseUrl.toLowerCase().includes(p) || urlRef === p)) {
    throw new Error(
      `[CRITICAL DATABASE GUARD REJECTION] SUPABASE_URL targets a production project reference regardless of NODE_ENV/APPROVED_TEST_PROJECT_REF.`
    );
  }

  const envApprovedRef = (process.env.APPROVED_TEST_PROJECT_REF || '').trim().toLowerCase();
  if (envApprovedRef && prodRefs.includes(envApprovedRef)) {
    throw new Error(
      `[CRITICAL DATABASE GUARD REJECTION] APPROVED_TEST_PROJECT_REF "${envApprovedRef}" matches a production project reference.`
    );
  }

  const explicitRef = (dbOptions?.approvedProjectRef || '').trim().toLowerCase();
  if (explicitRef && (prodRefs.includes(explicitRef) || explicitRef !== approvedRef)) {
    throw new Error(
      `[BASELINE PROJECT IDENTITY REJECTION] Explicit project "${explicitRef}" does not match required non-production project "${approvedRef}".`
    );
  }

  if (!envApprovedRef || envApprovedRef !== approvedRef) {
    throw new Error(
      `[BASELINE PROJECT IDENTITY REJECTION] APPROVED_TEST_PROJECT_REF ("${envApprovedRef || 'missing'}") must equal "${approvedRef}".`
    );
  }

  if (!rawSupabaseUrl || urlRef !== approvedRef) {
    throw new Error(
      `[BASELINE PROJECT IDENTITY REJECTION] SUPABASE_URL project ref ("${urlRef || 'missing'}") must equal "${approvedRef}".`
    );
  }

  const envSupabaseRef = (process.env.SUPABASE_PROJECT_REF || '').trim().toLowerCase();
  if (envSupabaseRef && (prodRefs.includes(envSupabaseRef) || envSupabaseRef !== approvedRef)) {
    throw new Error(
      `[BASELINE PROJECT IDENTITY REJECTION] SUPABASE_PROJECT_REF ("${envSupabaseRef}") does not match "${approvedRef}".`
    );
  }

  for (const keyName of ['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY'] as const) {
    const jwtRef = tryExtractJwtProjectRef(process.env[keyName]);
    if (jwtRef && prodRefs.includes(jwtRef)) {
      throw new Error(
        `[CRITICAL DATABASE GUARD REJECTION] ${keyName} JWT claim identifies production project "${jwtRef}".`
      );
    }
    if (jwtRef && jwtRef !== approvedRef) {
      throw new Error(
        `[BASELINE PROJECT IDENTITY REJECTION] ${keyName} JWT claim targets project "${jwtRef}", expected "${approvedRef}".`
      );
    }
  }

  const connStr = (dbOptions?.connectionString || process.env.DATABASE_URL || '').trim();
  const hostOpt = (dbOptions?.host || process.env.DB_HOST || process.env.PGHOST || '').trim();
  const userOpt = (dbOptions?.user || process.env.DB_USER || process.env.PGUSER || '').trim();

  for (const prodRef of prodRefs) {
    if (
      (connStr && connStr.toLowerCase().includes(prodRef)) ||
      (hostOpt && hostOpt.toLowerCase().includes(prodRef)) ||
      (userOpt && userOpt.toLowerCase().includes(prodRef))
    ) {
      throw new Error(
        `[CRITICAL DATABASE GUARD REJECTION] PostgreSQL connection settings target production reference "${prodRef}" regardless of NODE_ENV/APPROVED_TEST_PROJECT_REF.`
      );
    }
  }

  if (!connStr && !hostOpt) {
    throw new Error(
      `[BASELINE PROJECT IDENTITY REJECTION] Remote PostgreSQL target cannot be established: set DATABASE_URL or DB_HOST for "${approvedRef}".`
    );
  }

  // Validate active target (DATABASE_URL or discrete DB_HOST/DB_USER) with session affinity required
  resolveDatabaseConfig({
    ...dbOptions,
    password:
      dbOptions?.password ||
      (connStr ? undefined : process.env.DB_PASSWORD || process.env.SUPABASE_DB_PASSWORD || process.env.PGPASSWORD || 'offline-identity-check-placeholder'),
    approvedProjectRef: approvedRef,
    requireSessionAffinity: true,
  });

  // Also reject conflicting discrete DB_HOST/DB_USER leftover alongside DATABASE_URL
  if (connStr && (hostOpt || userOpt)) {
    const staleHost = (process.env.DB_HOST || process.env.PGHOST || '').trim();
    const staleUser = (process.env.DB_USER || process.env.PGUSER || '').trim();
    if (staleHost || staleUser) {
      resolveDatabaseConfig({
        host: staleHost || 'aws-0-placeholder.pooler.supabase.com',
        user: staleUser || `postgres.${approvedRef}`,
        password: 'offline-conflict-check-placeholder',
        approvedProjectRef: approvedRef,
        requireSessionAffinity: true,
      });
    }
  }
}

export function resolveBaselineRepairDbConfig(dbOptions?: DatabaseTargetOptions): ValidatedDatabaseConfig {
  assertBaselineRepairProjectIdentity(dbOptions);
  return resolveDatabaseConfig({
    ...dbOptions,
    approvedProjectRef: resolveBaselineRepairProjectRef(),
    requireSessionAffinity: true,
  });
}

/**
 * Queries PostgreSQL transaction & recovery read-only flags inside the active session/transaction.
 */
export async function inspectTransactionStatePg(client: PgQueryable): Promise<TransactionReadOnlyReport> {
  const res = await client.query(`
    SELECT
      current_database() AS current_database,
      current_user AS current_user,
      current_setting('transaction_read_only') AS transaction_read_only,
      current_setting('default_transaction_read_only', true) AS default_transaction_read_only,
      pg_is_in_recovery() AS pg_is_in_recovery
  `);
  const row = res?.rows?.[0] || {};
  const txRo = String(row.transaction_read_only || 'off').toLowerCase();
  const defRo = String(row.default_transaction_read_only || 'off').toLowerCase();
  const inRecovery = row.pg_is_in_recovery === true;

  return {
    currentDatabase: String(row.current_database || ''),
    currentUser: String(row.current_user || ''),
    transactionReadOnly: txRo,
    defaultTransactionReadOnly: defRo,
    pgIsInRecovery: inRecovery,
    isReadOnly: txRo === 'on' || defRo === 'on' || inRecovery,
  };
}

function checkLedgerConflictsAndTargets(
  exists: boolean,
  columns: Array<{ columnName: string; dataType: string }>,
  existingRows: Array<{ version: string; name: string; checksum: string; appliedAt: string }>,
  localFiles: LocalBaselineFile[]
): BaselineLedgerState {
  const conflicts: LedgerConflict[] = [];

  if (exists) {
    const colNames = new Set(columns.map(c => c.columnName));
    for (const reqCol of ['version', 'name', 'checksum', 'applied_at']) {
      if (!colNames.has(reqCol)) {
        conflicts.push({
          version: '*',
          reason: `public.schema_migrations is missing required column "${reqCol}"`,
          remoteName: null,
          remoteChecksum: null,
        });
      }
    }
  }

  const byVersion = new Map(existingRows.map(r => [r.version, r]));
  const versionsToInsert: LocalBaselineFile[] = [];
  const alreadyRecordedVersions: string[] = [];

  for (const local of localFiles) {
    const existing = byVersion.get(local.version);
    if (!existing) {
      versionsToInsert.push(local);
      continue;
    }

    const remoteSum = (existing.checksum || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(remoteSum)) {
      conflicts.push({
        version: local.version,
        reason: `Malformed or empty checksum "${existing.checksum}"`,
        remoteName: existing.name,
        remoteChecksum: existing.checksum,
      });
    } else if (remoteSum !== local.sha256) {
      conflicts.push({
        version: local.version,
        reason: `Checksum mismatch (stored=${remoteSum}, expected=${local.sha256})`,
        remoteName: existing.name,
        remoteChecksum: existing.checksum,
      });
    } else if (existing.name !== local.file) {
      conflicts.push({
        version: local.version,
        reason: `Migration name mismatch (stored="${existing.name}", expected="${local.file}")`,
        remoteName: existing.name,
        remoteChecksum: existing.checksum,
      });
    } else {
      alreadyRecordedVersions.push(local.version);
    }
  }

  return {
    exists,
    columns,
    existingRows,
    conflicts,
    versionsToInsert,
    alreadyRecordedVersions,
  };
}

/**
 * Full catalog parity preflight checking all 17 tables, 223 columns + types/nullability/defaults,
 * 85 constraints, 51 indexes, 12 triggers, 5 functions/grants/bodies, 17 table RLS flags,
 * 12 RLS policies, storage bucket, and 005 duplicate preflight.
 */
export async function verifyBaselineRepairInvariantsPg(
  client: PgQueryable,
  migrationsDir: string = path.resolve(__dirname, '../../migrations'),
  options?: { lockLedgerRows?: boolean }
): Promise<BaselinePreflightReport> {
  const failures: string[] = [];
  const { files: localFiles, expectedFunctionBodies } = validateLocalBaselineMigrations(migrationsDir);
  const transactionState = await inspectTransactionStatePg(client);

  if (transactionState.currentDatabase && transactionState.currentDatabase !== 'postgres') {
    failures.push(`Unexpected PostgreSQL database name "${transactionState.currentDatabase}", expected "postgres"`);
  }

  const byVer = new Map(localFiles.map(f => [f.version, f.content]));
  const expectedColumns = extractExpectedColumnsFromMigrations({
    sql001: byVer.get('001') || '',
    sql002: byVer.get('002') || '',
    sql003: byVer.get('003') || '',
    sql005: byVer.get('005') || '',
  });

  // 1. Existing ledger inspection
  const regRes = await client.query(`SELECT to_regclass('public.schema_migrations')::text AS table_name`);
  const ledgerExists = Boolean(regRes?.rows?.[0]?.table_name);
  let ledgerCols: Array<{ columnName: string; dataType: string }> = [];
  let existingRows: Array<{ version: string; name: string; checksum: string; appliedAt: string }> = [];

  if (ledgerExists) {
    const colRes = await client.query(`
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'schema_migrations'
      ORDER BY ordinal_position ASC
    `);
    ledgerCols = (colRes?.rows || []).map((r: any) => ({
      columnName: String(r.column_name),
      dataType: String(r.data_type),
    }));

    const selectSql = options?.lockLedgerRows
      ? 'SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC FOR UPDATE'
      : 'SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version ASC';
    const rowRes = await client.query(selectSql);
    existingRows = (rowRes?.rows || []).map((r: any) => ({
      version: String(r.version),
      name: String(r.name),
      checksum: String(r.checksum || ''),
      appliedAt: String(r.applied_at || ''),
    }));
  }

  const ledgerState = checkLedgerConflictsAndTargets(ledgerExists, ledgerCols, existingRows, localFiles);
  for (const c of ledgerState.conflicts) {
    failures.push(`[BASELINE LEDGER CONFLICT] version=${c.version}: ${c.reason}`);
  }

  // 2. Extensions parity
  const extRes = await client.query(`SELECT extname FROM pg_extension WHERE extname IN ('uuid-ossp', 'pgcrypto')`);
  const extSet = new Set<string>((extRes?.rows || []).map((r: any) => String(r.extname)));
  const missingExtensions = ['uuid-ossp', 'pgcrypto'].filter(e => !extSet.has(e));
  if (missingExtensions.length > 0) {
    failures.push(`Missing extensions: ${missingExtensions.join(', ')}`);
  }

  // 3. Full tables parity (17 tables) & RLS enabled check across all 17 tables
  const tblRes = await client.query(`
    SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ORDER BY c.relname ASC
  `);
  const tblMap = new Map<string, any>((tblRes?.rows || []).map((r: any) => [String(r.table_name), r]));
  const tableIssues: string[] = [];
  for (const t of EXPECTED_ALL_TABLES) {
    if (!tblMap.has(t)) tableIssues.push(`Missing table: ${t}`);
  }
  for (const tblName of tblMap.keys()) {
    if (tblName === 'schema_migrations') continue;
    if (!(EXPECTED_ALL_TABLES as readonly string[]).includes(tblName)) {
      tableIssues.push(`Unexpected public table: ${tblName}`);
    }
  }
  if (tableIssues.length > 0) {
    failures.push(...tableIssues);
  }

  const missing001TableRls = EXPECTED_001_TABLES.filter(
    t => tblMap.has(t) && tblMap.get(t)?.rls_enabled !== true
  );
  if (missing001TableRls.length > 0) {
    failures.push(`Migration 001 RLS disabled on tables: ${missing001TableRls.join(', ')}`);
  }

  // 4. Full columns parity (all 223 columns: data_type, not_null, default presence, column comments)
  const colResDdl = await client.query(`
    SELECT
      c.relname AS table_name,
      a.attname AS column_name,
      pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
      a.attnotnull AS not_null,
      pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
      pg_catalog.col_description(c.oid, a.attnum) AS comment
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> 'schema_migrations'
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY c.relname ASC, a.attnum ASC
  `);
  const remoteColMap = new Map<string, any>(
    (colResDdl?.rows || []).map((r: any) => [`${r.table_name}.${r.column_name}`, r])
  );
  const expectedColKeys = new Set(expectedColumns.map(c => `${c.table}.${c.column}`));
  const columnIssues: string[] = [];

  for (const exp of expectedColumns) {
    const key = `${exp.table}.${exp.column}`;
    const actual = remoteColMap.get(key);
    if (!actual) {
      columnIssues.push(`Missing column: ${key}`);
      continue;
    }
    if (String(actual.data_type) !== exp.dataType) {
      columnIssues.push(`Type mismatch on ${key}: got ${actual.data_type}, expected ${exp.dataType}`);
    }
    if (Boolean(actual.not_null) !== exp.notNull) {
      columnIssues.push(`Nullability mismatch on ${key}: got not_null=${actual.not_null}, expected ${exp.notNull}`);
    }
    const actualHasDefault = actual.default_expr !== null && actual.default_expr !== undefined && String(actual.default_expr).trim() !== '';
    if (actualHasDefault !== exp.hasDefault) {
      columnIssues.push(`Default mismatch on ${key}: got hasDefault=${actualHasDefault}, expected ${exp.hasDefault}`);
    }
  }

  for (const key of remoteColMap.keys()) {
    if (!expectedColKeys.has(key)) {
      columnIssues.push(`Unexpected extra column: ${key}`);
    }
  }

  for (const cmtSpec of EXPECTED_COLUMN_COMMENTS) {
    const key = `${cmtSpec.table}.${cmtSpec.column}`;
    const actual = remoteColMap.get(key);
    if (actual && String(actual.comment || '') !== cmtSpec.expectedComment) {
      columnIssues.push(`Missing or mismatched column comment on ${key}`);
    }
  }
  if (columnIssues.length > 0) {
    failures.push(...columnIssues);
  }

  // 5. Full constraints parity (all 85 constraints: PK, FK, UNIQUE, CHECK + exact definitions)
  const conRes = await client.query(`
    SELECT
      c.relname AS table_name,
      con.conname AS constraint_name,
      con.contype AS constraint_type,
      pg_get_constraintdef(con.oid, true) AS definition
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = con.connamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> 'schema_migrations'
    ORDER BY c.relname ASC, con.contype ASC, con.conname ASC
  `);
  const remoteConMap = new Map<string, any>(
    (conRes?.rows || []).map((r: any) => [`${r.table_name}.${r.constraint_name}`, r])
  );
  const expectedConKeys = new Set(EXPECTED_CONSTRAINTS.map(c => `${c.table}.${c.name}`));
  const constraintIssues: string[] = [];

  for (const exp of EXPECTED_CONSTRAINTS) {
    const key = `${exp.table}.${exp.name}`;
    const actual = remoteConMap.get(key);
    if (!actual) {
      constraintIssues.push(`Missing constraint: ${key}`);
      continue;
    }
    if (String(actual.constraint_type) !== exp.type) {
      constraintIssues.push(`Constraint type mismatch on ${key}: got ${actual.constraint_type}, expected ${exp.type}`);
    }
    if (normalizeSqlExpr(actual.definition) !== normalizeSqlExpr(exp.definition)) {
      constraintIssues.push(`Constraint definition mismatch on ${key}: got "${actual.definition}"`);
    }
  }
  for (const key of remoteConMap.keys()) {
    if (!expectedConKeys.has(key)) {
      constraintIssues.push(`Unexpected constraint: ${key}`);
    }
  }
  if (constraintIssues.length > 0) {
    failures.push(...constraintIssues);
  }

  // 6. Full indexes parity (all 51 indexes + predicates)
  const idxRes = await client.query(`
    SELECT
      t.relname AS table_name,
      i.relname AS index_name,
      idx.indisunique AS is_unique,
      idx.indisprimary AS is_primary,
      pg_get_expr(idx.indpred, idx.indrelid, true) AS predicate,
      pg_get_indexdef(idx.indexrelid) AS index_def
    FROM pg_index idx
    JOIN pg_class t ON t.oid = idx.indrelid
    JOIN pg_class i ON i.oid = idx.indexrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname <> 'schema_migrations'
    ORDER BY t.relname ASC, i.relname ASC
  `);
  const remoteIdxMap = new Map<string, any>(
    (idxRes?.rows || []).map((r: any) => [`${r.table_name}.${r.index_name}`, r])
  );
  const expectedIdxKeys = new Set(EXPECTED_INDEXES.map(i => `${i.table}.${i.name}`));
  const indexIssues: string[] = [];

  for (const exp of EXPECTED_INDEXES) {
    const key = `${exp.table}.${exp.name}`;
    const actual = remoteIdxMap.get(key);
    if (!actual) {
      indexIssues.push(`Missing index: ${key}`);
      continue;
    }
    if (Boolean(actual.is_unique) !== exp.isUnique || Boolean(actual.is_primary) !== exp.isPrimary) {
      indexIssues.push(`Index uniqueness/PK flag mismatch on ${key}`);
    }
    if (actual.predicate !== null && actual.predicate !== undefined) {
      indexIssues.push(`Unexpected partial predicate on ${key}: ${actual.predicate}`);
    }
    if (normalizeSqlExpr(actual.index_def) !== normalizeSqlExpr(exp.indexDef)) {
      indexIssues.push(`Index definition mismatch on ${key}: got "${actual.index_def}"`);
    }
  }
  for (const key of remoteIdxMap.keys()) {
    if (!expectedIdxKeys.has(key)) {
      indexIssues.push(`Unexpected index: ${key}`);
    }
  }
  if (indexIssues.length > 0) {
    failures.push(...indexIssues);
  }

  // 7. Full triggers parity (all 12 triggers)
  const trigRes = await client.query(`
    SELECT
      c.relname AS table_name,
      tg.tgname AS trigger_name,
      pg_get_triggerdef(tg.oid, true) AS trigger_def
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname <> 'schema_migrations'
      AND NOT tg.tgisinternal
    ORDER BY c.relname ASC, tg.tgname ASC
  `);
  const remoteTrigMap = new Map<string, any>(
    (trigRes?.rows || []).map((r: any) => [`${r.table_name}.${r.trigger_name}`, r])
  );
  const expectedTrigKeys = new Set(EXPECTED_TRIGGERS.map(t => `${t.table}.${t.name}`));
  const triggerIssues: string[] = [];

  for (const exp of EXPECTED_TRIGGERS) {
    const key = `${exp.table}.${exp.name}`;
    const actual = remoteTrigMap.get(key);
    if (!actual) {
      triggerIssues.push(`Missing trigger: ${key}`);
      continue;
    }
    if (normalizeTriggerDef(actual.trigger_def, exp.table) !== normalizeTriggerDef(exp.triggerDef, exp.table)) {
      triggerIssues.push(`Trigger definition mismatch on ${key}: got "${actual.trigger_def}"`);
    }
  }
  for (const key of remoteTrigMap.keys()) {
    if (!expectedTrigKeys.has(key)) {
      triggerIssues.push(`Unexpected trigger: ${key}`);
    }
  }
  if (triggerIssues.length > 0) {
    failures.push(...triggerIssues);
  }

  // 8. Functions, exact signatures, overload guard, bodies, security & execute grants
  const fnRes = await client.query(`
    SELECT
      p.proname AS function_name,
      p.oid::regprocedure::text AS signature,
      p.prosecdef AS security_definer,
      p.proconfig AS proconfig,
      pg_get_functiondef(p.oid) AS definition,
      has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_execute
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
    ORDER BY p.proname ASC
  `);
  const fnRowsByName = new Map<string, any[]>();
  const expectedFnNames = new Set(Object.keys(EXPECTED_FUNCTION_SIGNATURES));
  for (const r of fnRes?.rows || []) {
    const name = String(r.function_name);
    if (!expectedFnNames.has(name)) continue;
    const list = fnRowsByName.get(name) || [];
    list.push(r);
    fnRowsByName.set(name, list);
  }

  const functionChecks: Array<{ name: string; passed: boolean; reason?: string }> = [];
  const requiredRestrictedRpcs = new Set([
    'fenced_update_overdue_dispatch',
    'create_or_get_idempotent_notification',
    'claim_or_create_in_app_delivery',
  ]);

  for (const [fnName, expectedBody] of expectedFunctionBodies.entries()) {
    const rows = fnRowsByName.get(fnName) || [];
    if (rows.length === 0) {
      functionChecks.push({ name: fnName, passed: false, reason: 'Function missing in public schema' });
      failures.push(`Missing function public.${fnName}`);
      continue;
    }
    if (rows.length > 1) {
      functionChecks.push({ name: fnName, passed: false, reason: `Unexpected overloaded definitions (${rows.length})` });
      failures.push(`Unexpected function overloads detected for public.${fnName}`);
      continue;
    }

    const row = rows[0];
    const expectedSig = EXPECTED_FUNCTION_SIGNATURES[fnName];
    if (row.signature && String(row.signature) !== expectedSig) {
      const reason = `Signature mismatch (got=${row.signature}, expected=${expectedSig})`;
      functionChecks.push({ name: fnName, passed: false, reason });
      failures.push(`Function signature mismatch on public.${fnName}: ${reason}`);
      continue;
    }

    const actualBody = normalizeFunctionBody(String(row.definition || ''));
    if (actualBody !== expectedBody) {
      functionChecks.push({ name: fnName, passed: false, reason: 'Function body does not match local migration SQL' });
      failures.push(`Modified function body detected for public.${fnName}`);
      continue;
    }

    if (requiredRestrictedRpcs.has(fnName)) {
      const hasPinnedSearchPath =
        Array.isArray(row.proconfig) &&
        row.proconfig.some((cfg: string) => cfg.replace(/\s+/g, '') === 'search_path=public,pg_temp');

      if (row.security_definer !== true || !hasPinnedSearchPath) {
        const reason = `Expected SECURITY DEFINER + search_path=public, pg_temp (got secdef=${row.security_definer}, proconfig=${JSON.stringify(row.proconfig)})`;
        functionChecks.push({ name: fnName, passed: false, reason });
        failures.push(`Security property mismatch on public.${fnName}: ${reason}`);
        continue;
      }

      if (
        row.public_execute !== false ||
        row.anon_execute !== false ||
        row.authenticated_execute !== false ||
        row.service_role_execute !== true
      ) {
        const reason = `Expected service_role-only EXECUTE (got public=${row.public_execute}, anon=${row.anon_execute}, authenticated=${row.authenticated_execute}, service_role=${row.service_role_execute})`;
        functionChecks.push({ name: fnName, passed: false, reason });
        failures.push(`Grant mismatch on public.${fnName}: ${reason}`);
        continue;
      }
    } else if (fnName === 'is_caretaker_for_patient') {
      const hasPinnedSearchPath =
        Array.isArray(row.proconfig) &&
        row.proconfig.some((cfg: string) => cfg.replace(/\s+/g, '') === 'search_path=public,pg_temp');

      if (row.security_definer !== true || !hasPinnedSearchPath) {
        const reason =
          `Expected SECURITY DEFINER + search_path=public, pg_temp (got secdef=${row.security_definer}, proconfig=${JSON.stringify(row.proconfig)})`;
        functionChecks.push({ name: fnName, passed: false, reason });
        failures.push(`Security property mismatch on public.is_caretaker_for_patient: ${reason}`);
        continue;
      }

      if (
        row.public_execute !== false ||
        row.anon_execute !== true ||
        row.authenticated_execute !== true
      ) {
        const reason =
          `Expected PUBLIC revoked and anon/authenticated EXECUTE retained for RLS evaluation ` +
          `(got public=${row.public_execute}, anon=${row.anon_execute}, authenticated=${row.authenticated_execute})`;
        functionChecks.push({ name: fnName, passed: false, reason });
        failures.push(`Grant mismatch on public.is_caretaker_for_patient: ${reason}`);
        continue;
      }
    }

    functionChecks.push({ name: fnName, passed: true });
  }

  // 9. Full RLS policies & mandatory overdue_alert_dispatches default-deny RLS verification
  const polRes = await client.query(`
    SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
    FROM pg_policies
    WHERE schemaname IN ('public', 'storage')
    ORDER BY schemaname ASC, tablename ASC, policyname ASC
  `);
  const allPolicies: any[] = polRes?.rows || [];
  const polMap = new Map<string, any>(
    allPolicies.map((p: any) => [`${p.schemaname}.${p.tablename}::${p.policyname}`, p])
  );
  const policyIssues: string[] = [];

  for (const exp of EXPECTED_RLS_POLICIES) {
    const key = `${exp.schema}.${exp.table}::${exp.name}`;
    const actual = polMap.get(key);
    if (!actual) {
      policyIssues.push(`Missing RLS policy: ${key}`);
      continue;
    }
    if (String(actual.cmd) !== exp.cmd || String(actual.permissive) !== exp.permissive) {
      policyIssues.push(`Policy cmd/permissive mismatch on ${key}`);
    }
    if (String(actual.roles) !== exp.roles) {
      policyIssues.push(`Policy roles mismatch on ${key}: got ${actual.roles}, expected ${exp.roles}`);
    }
    if (normalizeSqlExpr(actual.qual) !== normalizeSqlExpr(exp.qual)) {
      policyIssues.push(`Policy USING expression mismatch on ${key}`);
    }
    if (normalizeSqlExpr(actual.with_check) !== normalizeSqlExpr(exp.withCheck)) {
      policyIssues.push(`Policy WITH CHECK expression mismatch on ${key}`);
    }
  }

  // Check overdue_alert_dispatches specifically: RLS MUST remain enabled and MUST have 0 policies (default-deny)
  const overdueTbl = tblMap.get('overdue_alert_dispatches');
  const overduePolicies = allPolicies.filter(
    p => p.schemaname === 'public' && p.tablename === 'overdue_alert_dispatches'
  );
  const rlsEnabled = overdueTbl?.rls_enabled === true;
  const rlsForced = overdueTbl?.rls_forced === true;

  let overdueRlsAudit: OverdueRlsAuditState;
  if (!rlsEnabled) {
    overdueRlsAudit = {
      rlsEnabled: false,
      rlsForced,
      policyCount: overduePolicies.length,
      classification: 'disabled_rls_rejected',
      details: 'overdue_alert_dispatches RLS is disabled; default-deny protection is required before baseline repair.',
    };
    failures.push(`[BASELINE RLS INVARIANT FAILED] ${overdueRlsAudit.details}`);
  } else if (overduePolicies.length > 0) {
    overdueRlsAudit = {
      rlsEnabled: true,
      rlsForced,
      policyCount: overduePolicies.length,
      classification: 'unexpected_policies_rejected',
      details: `overdue_alert_dispatches must retain 0 policies for default-deny behavior, found ${overduePolicies.length}: ${overduePolicies.map(p => p.policyname).join(', ')}`,
    };
    failures.push(`[BASELINE RLS INVARIANT FAILED] ${overdueRlsAudit.details}`);
  } else {
    overdueRlsAudit = {
      rlsEnabled: true,
      rlsForced,
      policyCount: 0,
      classification: 'preserved_default_deny_zero_policies',
      details: 'overdue_alert_dispatches has RLS enabled with 0 policies (default-deny preserved untouched).',
    };
  }

  if (policyIssues.length > 0) {
    failures.push(...policyIssues);
  }

  // 10. Storage bucket verification (`prescriptions`, private)
  let storageBucketOk = false;
  try {
    const bucketRes = await client.query(
      `SELECT id, name, public FROM storage.buckets WHERE id = 'prescriptions'`
    );
    const b = bucketRes?.rows?.[0];
    storageBucketOk = Boolean(b && b.id === 'prescriptions' && b.public === false);
    if (!storageBucketOk) {
      failures.push('Missing or non-private storage.buckets row "prescriptions"');
    }
  } catch (err: any) {
    failures.push(`Failed verifying storage.buckets "prescriptions": ${err?.message || String(err)}`);
  }

  // 11. Migration 005 duplicate preflight
  const duplicatePreflight005 = await inspectMigration005DuplicatePreflightPg(client);
  if (!duplicatePreflight005.clean) {
    failures.push(formatMigration005PreflightError(duplicatePreflight005));
  }

  // 12. Forward security invariants (008-011): if any forward object already exists
  // remotely, verify it has not been weakened (missing search_path, unsafe grants, or
  // disabled RLS on default-deny tables). Never modifies or inserts 008-011 rows.
  const forwardSecurityIssues: string[] = [];
  for (const tblName of EXPECTED_FORWARD_DEFAULT_DENY_TABLES) {
    const tbl = tblMap.get(tblName);
    if (!tbl) continue;
    const pols = allPolicies.filter(p => p.schemaname === 'public' && p.tablename === tblName);
    if (tbl.rls_enabled !== true) {
      forwardSecurityIssues.push(`Forward table public.${tblName} has RLS disabled.`);
    }
    if (pols.length > 0) {
      forwardSecurityIssues.push(
        `Forward default-deny table public.${tblName} has unexpected policies: ${pols.map(p => p.policyname).join(', ')}`
      );
    }
  }

  const fwdFnRows = fnRes?.rows || [];
  const fwdFnByName = new Map<string, any[]>();
  for (const r of fwdFnRows) {
    const name = String(r.function_name);
    const list = fwdFnByName.get(name) || [];
    list.push(r);
    fwdFnByName.set(name, list);
  }

  for (const helper of EXPECTED_FORWARD_SECURITY_HELPERS) {
    const rows = fwdFnByName.get(helper) || [];
    for (const r of rows) {
      const hasSearchPath =
        Array.isArray(r.proconfig) &&
        r.proconfig.some((cfg: string) => cfg.replace(/\s+/g, '') === 'search_path=public,pg_temp');
      if (!hasSearchPath) {
        forwardSecurityIssues.push(
          `Forward helper public.${helper} is missing pinned search_path=public, pg_temp.`
        );
      }
    }
  }

  for (const rpc of EXPECTED_FORWARD_SERVICE_ROLE_RPCS) {
    const rows = fwdFnByName.get(rpc) || [];
    for (const r of rows) {
      const hasSearchPath =
        Array.isArray(r.proconfig) &&
        r.proconfig.some((cfg: string) => cfg.replace(/\s+/g, '') === 'search_path=public,pg_temp');
      if (r.security_definer !== true || !hasSearchPath) {
        forwardSecurityIssues.push(
          `Forward RPC public.${rpc} must be SECURITY DEFINER with search_path=public, pg_temp.`
        );
      }
      if (
        r.public_execute !== false ||
        r.anon_execute !== false ||
        r.authenticated_execute !== false ||
        r.service_role_execute !== true
      ) {
        forwardSecurityIssues.push(
          `Forward RPC public.${rpc} must grant EXECUTE solely to service_role ` +
            `(public=${r.public_execute}, anon=${r.anon_execute}, authenticated=${r.authenticated_execute}, service_role=${r.service_role_execute}).`
        );
      }
    }
  }

  for (const colSpec of EXPECTED_FORWARD_COLUMNS_009) {
    const key = `${colSpec.table}.${colSpec.column}`;
    if (remoteColMap.has(key)) {
      // Presence is acceptable only when migrations 009+ are intentionally applied.
      continue;
    }
  }

  if (forwardSecurityIssues.length > 0) {
    failures.push(...forwardSecurityIssues);
  }

  return {
    approvedProjectRef: resolveBaselineRepairProjectRef(),
    transactionState,
    localFiles,
    ledgerState,
    checkedCounts: {
      tablesExpected: EXPECTED_ALL_TABLES.length,
      columnsExpected: expectedColumns.length,
      constraintsExpected: EXPECTED_CONSTRAINTS.length,
      indexesExpected: EXPECTED_INDEXES.length,
      triggersExpected: EXPECTED_TRIGGERS.length,
      functionsExpected: Object.keys(EXPECTED_FUNCTION_SIGNATURES).length,
      policiesExpected: EXPECTED_RLS_POLICIES.length,
    },
    missingExtensions,
    tableIssues,
    columnIssues,
    constraintIssues,
    indexIssues,
    triggerIssues,
    functionChecks,
    missing001TableRls,
    policyIssues,
    storageBucketOk,
    overdueRlsAudit,
    duplicatePreflight005,
    forwardSecurityIssues,
    failures,
  };
}

/**
 * Generates the exact auditable atomic baseline-repair SQL script for documentation and dry-run plans.
 */
export function buildBaselineRepairSqlPlan(
  migrationsDir: string = path.resolve(__dirname, '../../migrations')
): string {
  const { files } = validateLocalBaselineMigrations(migrationsDir);
  const valuesSql = files
    .map(f => `  ('${f.version}', '${f.file}', '${f.sha256}', NOW())`)
    .join(',\n');

  return [
    `-- ============================================================================`,
    `-- MediTrack Phase 4.7B Atomic Baseline Ledger Repair (Target: ${resolveBaselineRepairProjectRef()})`,
    `-- Never re-executes 001-005 DDL and never overwrites existing schema_migrations rows.`,
    `-- Application-layer executeBaselineRepair() acquires pg_advisory_xact_lock(${BASELINE_ADVISORY_LOCK_KEY1}, ${BASELINE_ADVISORY_LOCK_KEY2})`,
    `-- and rechecks all 17 tables, 223 columns, 85 constraints, 51 indexes, 12 triggers,`,
    `-- 5 functions/grants, 17 table RLS flags, 12 policies, storage bucket, 005 duplicates,`,
    `-- and ledger conflicts inside this same BEGIN ... COMMIT transaction before writes.`,
    `-- ============================================================================`,
    `BEGIN;`,
    ``,
    `-- 1. Fail closed inside transaction if session/transaction is read-only or replica`,
    `DO $$`,
    `BEGIN`,
    `  IF current_setting('transaction_read_only') = 'on'`,
    `     OR COALESCE(current_setting('default_transaction_read_only', true), 'off') = 'on'`,
    `     OR pg_is_in_recovery() THEN`,
    `    RAISE EXCEPTION '[BASELINE REPAIR BLOCKED] Transaction is read-only or database is in recovery';`,
    `  END IF;`,
    `END $$;`,
    ``,
    `-- 2. Serialize concurrent baseline-repair invocations before ledger existence check`,
    `SELECT pg_advisory_xact_lock(${BASELINE_ADVISORY_LOCK_KEY1}, ${BASELINE_ADVISORY_LOCK_KEY2});`,
    ``,
    `-- 3. Create public.schema_migrations only if absent (application runs CREATE TABLE only when to_regclass is NULL)`,
    `CREATE TABLE IF NOT EXISTS public.schema_migrations (`,
    `  version VARCHAR(50) PRIMARY KEY,`,
    `  name VARCHAR(255) NOT NULL,`,
    `  checksum VARCHAR(64) NOT NULL,`,
    `  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
    `);`,
    ``,
    `-- 3b. Protect the ledger inside the SAME transaction: no PUBLIC / anon / authenticated`,
    `-- table privileges, and RLS enabled with zero policies. The owner still bypasses RLS.`,
    ...SCHEMA_MIGRATIONS_PROTECTION_DDL.trim().split('\n'),
    ``,
    `-- 4. Insert exact historical SHA-256 checksums without overwriting existing rows`,
    `INSERT INTO public.schema_migrations (version, name, checksum, applied_at)`,
    `VALUES`,
    `${valuesSql}`,
    `ON CONFLICT (version) DO NOTHING;`,
    ``,
    `COMMIT;`,
  ].join('\n');
}

/**
 * Executes atomic transactional baseline repair once authorized.
 * Runs all read-only/advisory-lock/catalog-parity/ledger-creation/insert/post-insert-verification
 * inside one transaction and rolls back completely on ANY failure path.
 */
export async function executeBaselineRepair(
  client: PgQueryable,
  options?: {
    migrationsDir?: string;
    confirmExecute?: boolean;
    dbOptions?: DatabaseTargetOptions;
  }
): Promise<BaselineRepairExecutionResult> {
  assertBaselineRepairAuthorization({ confirmExecute: options?.confirmExecute });
  assertBaselineRepairProjectIdentity(options?.dbOptions);
  assertClientConnectionBoundary(client, 'migration_write', 'executeBaselineRepair');
  const migrationsDir = options?.migrationsDir || path.resolve(__dirname, '../../migrations');

  // Pre-validate local baseline files before opening transaction
  validateLocalBaselineMigrations(migrationsDir);

  let rolledBack = false;
  await client.query('BEGIN');
  try {
    // Report and reject read-only/recovery transactions before taking lock or running writes
    const initialTxState = await inspectTransactionStatePg(client);
    if (initialTxState.isReadOnly) {
      throw new Error(
        `[BASELINE REPAIR BLOCKED] PostgreSQL transaction is read-only ` +
          `(transaction_read_only=${initialTxState.transactionReadOnly}, ` +
          `default_transaction_read_only=${initialTxState.defaultTransactionReadOnly}, ` +
          `pg_is_in_recovery=${initialTxState.pgIsInRecovery}).`
      );
    }

    // Serialize concurrent baseline-repair attempts BEFORE ledger inspection/creation
    await client.query(`SELECT pg_advisory_xact_lock($1::int4, $2::int4)`, [
      BASELINE_ADVISORY_LOCK_KEY1,
      BASELINE_ADVISORY_LOCK_KEY2,
    ]);
    const advisoryLockAcquired = true;

    const preflight = await verifyBaselineRepairInvariantsPg(client, migrationsDir, {
      lockLedgerRows: true,
    });

    if (preflight.failures.length > 0) {
      throw new Error(
        `[BASELINE PREFLIGHT FAILED] Aborting ledger repair before any write: ${preflight.failures.join(' | ')}`
      );
    }

    let createdLedgerTable = false;
    if (!preflight.ledgerState.exists) {
      await client.query(`
        CREATE TABLE public.schema_migrations (
          version VARCHAR(50) PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          checksum VARCHAR(64) NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      createdLedgerTable = true;
    }

    // Protect the ledger in the SAME transaction, whether it was just created
    // or already existed. Zero RLS policies block anon / authenticated access; the
    // migration owner (staging postgres) bypasses RLS and keeps using the ledger.
    await protectSchemaMigrationsTable(client);
    const protectedLedgerTable = true;

    const insertedVersions: string[] = [];
    for (const item of preflight.ledgerState.versionsToInsert) {
      const ins = await client.query(
        `INSERT INTO public.schema_migrations (version, name, checksum, applied_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (version) DO NOTHING
         RETURNING version`,
        [item.version, item.file, item.sha256]
      );
      if (ins?.rows?.[0]?.version === item.version) {
        insertedVersions.push(item.version);
      }
    }

    // Post-insert verification inside the same transaction before COMMIT
    const verifyRes = await client.query(
      'SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC'
    );
    const verifiedMap = new Map<string, any>(
      (verifyRes?.rows || []).map((r: any) => [String(r.version), r])
    );

    for (const expected of preflight.localFiles) {
      const row = verifiedMap.get(expected.version);
      if (!row || String(row.checksum).trim().toLowerCase() !== expected.sha256 || row.name !== expected.file) {
        throw new Error(
          `[BASELINE POST-INSERT VERIFICATION FAILED] Version ${expected.version} missing or mismatched before COMMIT`
        );
      }
    }

    await client.query('COMMIT');
    return {
      executed: true,
      advisoryLockAcquired,
      createdLedgerTable,
      protectedLedgerTable,
      insertedVersions,
      skippedExistingVersions: preflight.ledgerState.alreadyRecordedVersions,
      rolledBack: false,
      preflight,
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
      rolledBack = true;
    } catch {
      rolledBack = false;
    }
    const baseMsg = sanitizeErrorMessage((err as any)?.message || String(err));
    throw new Error(`${baseMsg} (transaction rolledBack=${rolledBack})`);
  }
}

export async function runBaselineRepairCli(): Promise<void> {
  const isPlan = process.argv.includes('--plan-baseline-repair');
  if (isPlan) {
    if ((process.env.NODE_ENV || 'development').trim().toLowerCase() === 'production') {
      throw new Error(
        '[CRITICAL SECURITY REJECTION] Baseline repair plan refused in NODE_ENV=production.'
      );
    }
    // Fail closed before printing anything unless an explicit non-production
    // staging target is configured. The plan itself performs no DB connection.
    resolveBaselineRepairProjectRef();
    console.log('--- MediTrack Baseline Repair Plan (--plan-baseline-repair; zero DB connections/writes) ---');
    console.log(buildBaselineRepairSqlPlan());
    return;
  }

  const isExecute = process.argv.includes('--execute');
  assertBaselineRepairAuthorization({ confirmExecute: isExecute });
  const config = resolveBaselineRepairDbConfig();

  console.log('--- MediTrack Atomic Baseline Ledger Repair (--repair-baseline --execute) ---');
  console.log(`Target: ${config.sanitizedTarget} (project=${config.projectRef})`);

  const client = createPostgresClient(config);
  try {
    await client.connect();
    const res = await executeBaselineRepair(client, { confirmExecute: true });
    console.log(
      `✓ Baseline repair committed cleanly (advisoryLock=${res.advisoryLockAcquired}, ` +
        `createdTable=${res.createdLedgerTable}, protectedTable=${res.protectedLedgerTable}, ` +
        `inserted=[${res.insertedVersions.join(',')}], skipped=[${res.skippedExistingVersions.join(',')}], ` +
        `parity=${JSON.stringify(res.preflight.checkedCounts)}, ` +
        `txReadOnly=${res.preflight.transactionState.transactionReadOnly}, ` +
        `overdueRls=${res.preflight.overdueRlsAudit.classification}).`
    );
  } finally {
    await client.end().catch(() => {});
  }
}
