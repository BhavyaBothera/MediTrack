import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BASELINE_ADVISORY_LOCK_KEY1,
  BASELINE_ADVISORY_LOCK_KEY2,
  EXPECTED_ALL_TABLES,
  EXPECTED_FUNCTION_SIGNATURES,
  assertBaselineRepairAuthorization,
  assertBaselineRepairProjectIdentity,
  buildBaselineRepairSqlPlan,
  executeBaselineRepair,
  verifyBaselineRepairInvariantsPg,
  validateLocalBaselineMigrations,
} from './baselineRepair';
import {
  EXPECTED_COLUMN_COMMENTS,
  EXPECTED_CONSTRAINTS,
  EXPECTED_INDEXES,
  EXPECTED_RLS_POLICIES,
  EXPECTED_TRIGGERS,
  extractExpectedColumnsFromMigrations,
} from './baselineSchemaManifest';
import { runMigrations } from './migrate';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

// Synthetic non-production staging identity used by this offline suite.
// It must NEVER be a real Supabase project reference.
const STAGING_TEST_PROJECT_REF = 'offline-staging-project-ref';
const PRODUCTION_PROJECT_REF = 'zadepztpubocvhjivlvj';

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  TEST_EXECUTION_AUTHORIZED: 'true',
  BASELINE_REPAIR_AUTHORIZED: 'true',
  BASELINE_REPAIR_PROJECT_REF: STAGING_TEST_PROJECT_REF,
  APPROVED_TEST_PROJECT_REF: STAGING_TEST_PROJECT_REF,
  SUPABASE_URL: `https://${STAGING_TEST_PROJECT_REF}.supabase.co`,
  DATABASE_URL: `postgresql://postgres.${STAGING_TEST_PROJECT_REF}:offline-test-pass@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
};

const MANAGED_KEYS = [
  'NODE_ENV',
  'TEST_EXECUTION_AUTHORIZED',
  'BASELINE_REPAIR_AUTHORIZED',
  'BASELINE_REPAIR_PROJECT_REF',
  'APPROVED_TEST_PROJECT_REF',
  'PRODUCTION_PROJECT_REF',
  'SUPABASE_URL',
  'SUPABASE_PROJECT_REF',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'DATABASE_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_NAME',
  'DB_PASSWORD',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGDATABASE',
  'PGPASSWORD',
];

function makeFakeJwt(payload: Record<string, any>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.offline_sig`;
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const k of MANAGED_KEYS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  const merged = { ...BASE_ENV, ...overrides };
  for (const [k, v] of Object.entries(merged)) {
    if (v !== undefined) process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of MANAGED_KEYS) {
      const oldVal = saved.get(k);
      if (oldVal === undefined) delete process.env[k];
      else process.env[k] = oldVal;
    }
  }
}

interface MockSchemaState {
  currentDatabase: string;
  transactionReadOnly: 'on' | 'off';
  defaultTransactionReadOnly: 'on' | 'off';
  pgIsInRecovery: boolean;
  ledgerExists: boolean;
  ledgerColumns: Array<{ column_name: string; data_type: string }>;
  ledgerRows: Map<string, { version: string; name: string; checksum: string; applied_at: string }>;
  extensions: Set<string>;
  tables: Map<string, { rls_enabled: boolean; rls_forced: boolean }>;
  columns: Array<{
    table_name: string;
    column_name: string;
    data_type: string;
    not_null: boolean;
    default_expr: string | null;
    comment: string | null;
  }>;
  constraints: Array<{
    table_name: string;
    constraint_name: string;
    constraint_type: string;
    definition: string;
  }>;
  indexes: Array<{
    table_name: string;
    index_name: string;
    is_unique: boolean;
    is_primary: boolean;
    predicate: string | null;
    index_def: string;
  }>;
  triggers: Array<{
    table_name: string;
    trigger_name: string;
    trigger_def: string;
  }>;
  functions: Array<{
    function_name: string;
    signature: string;
    security_definer: boolean;
    proconfig: string[] | null;
    definition: string;
    public_execute: boolean;
    anon_execute: boolean;
    authenticated_execute: boolean;
    service_role_execute: boolean;
  }>;
  policies: Array<{
    schemaname: string;
    tablename: string;
    policyname: string;
    permissive: string;
    roles: string;
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>;
  prescriptionsBucket: { id: string; name: string; public: boolean } | null;
  duplicateGroups: Array<{ notification_id: string; channel: string; row_count: number; row_ids: string[] }>;
  failOnInsertVersion?: string;
  failOnCommit?: boolean;
}

function buildHealthyRemoteState(): MockSchemaState {
  const { files, expectedFunctionBodies } = validateLocalBaselineMigrations(MIGRATIONS_DIR);
  const byVer = new Map(files.map(f => [f.version, f.content]));
  const parsedCols = extractExpectedColumnsFromMigrations({
    sql001: byVer.get('001') || '',
    sql002: byVer.get('002') || '',
    sql003: byVer.get('003') || '',
    sql005: byVer.get('005') || '',
  });
  const commentMap = new Map(EXPECTED_COLUMN_COMMENTS.map(c => [`${c.table}.${c.column}`, c.expectedComment]));

  const tables = new Map<string, { rls_enabled: boolean; rls_forced: boolean }>();
  for (const t of EXPECTED_ALL_TABLES) {
    tables.set(t, { rls_enabled: true, rls_forced: false });
  }

  const columns = parsedCols.map(c => ({
    table_name: c.table,
    column_name: c.column,
    data_type: c.dataType,
    not_null: c.notNull,
    default_expr: c.hasDefault ? 'default_expr' : null,
    comment: commentMap.get(`${c.table}.${c.column}`) || null,
  }));

  const constraints = EXPECTED_CONSTRAINTS.map(c => ({
    table_name: c.table,
    constraint_name: c.name,
    constraint_type: c.type,
    definition: c.definition,
  }));

  const indexes = EXPECTED_INDEXES.map(i => ({
    table_name: i.table,
    index_name: i.name,
    is_unique: i.isUnique,
    is_primary: i.isPrimary,
    predicate: null,
    index_def: i.indexDef,
  }));

  const triggers = EXPECTED_TRIGGERS.map(t => ({
    table_name: t.table,
    trigger_name: t.name,
    trigger_def: t.triggerDef,
  }));

  const fnDefs = Array.from(expectedFunctionBodies.entries()).map(([fnName, body]) => {
    const isRestricted = [
      'fenced_update_overdue_dispatch',
      'create_or_get_idempotent_notification',
      'claim_or_create_in_app_delivery',
    ].includes(fnName);
    const secDef = fnName !== 'update_updated_at_column';
    return {
      function_name: fnName,
      signature: EXPECTED_FUNCTION_SIGNATURES[fnName],
      security_definer: secDef,
      proconfig: isRestricted ? ['search_path=public, pg_temp'] : null,
      definition: `CREATE OR REPLACE FUNCTION public.${EXPECTED_FUNCTION_SIGNATURES[fnName]}\n AS $function$\r\n${body.replace(/\n/g, '\r\n')}\r\n$function$\n`,
      public_execute: !isRestricted,
      anon_execute: !isRestricted,
      authenticated_execute: !isRestricted,
      service_role_execute: true,
    };
  });

  const policies = EXPECTED_RLS_POLICIES.map(p => ({
    schemaname: p.schema,
    tablename: p.table,
    policyname: p.name,
    permissive: p.permissive,
    roles: p.roles,
    cmd: p.cmd,
    qual: p.qual,
    with_check: p.withCheck,
  }));

  return {
    currentDatabase: 'postgres',
    transactionReadOnly: 'off',
    defaultTransactionReadOnly: 'off',
    pgIsInRecovery: false,
    ledgerExists: false,
    ledgerColumns: [
      { column_name: 'version', data_type: 'character varying' },
      { column_name: 'name', data_type: 'character varying' },
      { column_name: 'checksum', data_type: 'character varying' },
      { column_name: 'applied_at', data_type: 'timestamp with time zone' },
    ],
    ledgerRows: new Map(),
    extensions: new Set(['uuid-ossp', 'pgcrypto']),
    tables,
    columns,
    constraints,
    indexes,
    triggers,
    functions: fnDefs,
    policies,
    prescriptionsBucket: { id: 'prescriptions', name: 'prescriptions', public: false },
    duplicateGroups: [],
  };
}

class MockAdvisoryLockCoordinator {
  private holder: object | null = null;
  private waiters: Array<() => void> = [];
  public contentionCount = 0;

  async acquire(owner: object): Promise<void> {
    if (this.holder && this.holder !== owner) {
      this.contentionCount++;
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    this.holder = owner;
  }

  release(owner: object): void {
    if (this.holder === owner) {
      this.holder = null;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

class TransactionalMockPgClient {
  public queries: Array<{ sql: string; params?: any[] }> = [];
  public inTransaction = false;
  private snapshot: {
    ledgerExists: boolean;
    ledgerRows: Map<string, { version: string; name: string; checksum: string; applied_at: string }>;
  } | null = null;

  constructor(
    public state: MockSchemaState,
    private lockCoordinator?: MockAdvisoryLockCoordinator,
    private onBeforeCommitHook?: () => Promise<void>
  ) {}

  async query(sql: string, params?: any[]): Promise<any> {
    this.queries.push({ sql, params });
    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();

    if (upper.startsWith('SELECT PG_TRY_ADVISORY_LOCK')) {
      return { rowCount: 1, rows: [{ acquired: true }] };
    }

    if (upper.startsWith('SELECT PG_ADVISORY_UNLOCK')) {
      return { rowCount: 1, rows: [{ pg_advisory_unlock: true }] };
    }

    if (upper === 'BEGIN') {
      this.inTransaction = true;
      this.snapshot = {
        ledgerExists: this.state.ledgerExists,
        ledgerRows: new Map(
          Array.from(this.state.ledgerRows.entries()).map(([k, v]) => [k, { ...v }])
        ),
      };
      return { rowCount: 0, rows: [] };
    }

    if (upper === 'COMMIT') {
      if (this.onBeforeCommitHook) {
        await this.onBeforeCommitHook();
      }
      if (this.state.failOnCommit) {
        throw new Error('Simulated commit transport failure');
      }
      this.inTransaction = false;
      this.snapshot = null;
      this.lockCoordinator?.release(this);
      return { rowCount: 0, rows: [] };
    }

    if (upper === 'ROLLBACK') {
      if (this.snapshot) {
        this.state.ledgerExists = this.snapshot.ledgerExists;
        this.state.ledgerRows = this.snapshot.ledgerRows;
      }
      this.inTransaction = false;
      this.snapshot = null;
      this.lockCoordinator?.release(this);
      return { rowCount: 0, rows: [] };
    }

    if (trimmed.includes('pg_advisory_xact_lock')) {
      if (!this.inTransaction) throw new Error('pg_advisory_xact_lock expected inside BEGIN');
      if (
        params &&
        (Number(params[0]) !== BASELINE_ADVISORY_LOCK_KEY1 || Number(params[1]) !== BASELINE_ADVISORY_LOCK_KEY2)
      ) {
        throw new Error(`Unexpected advisory lock keys: ${JSON.stringify(params)}`);
      }
      if (this.lockCoordinator) {
        await this.lockCoordinator.acquire(this);
        // Refresh pre-tx snapshot after waiting for lock holder so committed changes are visible
        this.snapshot = {
          ledgerExists: this.state.ledgerExists,
          ledgerRows: new Map(
            Array.from(this.state.ledgerRows.entries()).map(([k, v]) => [k, { ...v }])
          ),
        };
      }
      return { rowCount: 1, rows: [{ pg_advisory_xact_lock: '' }] };
    }

    if (trimmed.includes("current_setting('transaction_read_only')")) {
      return {
        rowCount: 1,
        rows: [
          {
            current_database: this.state.currentDatabase,
            current_user: 'postgres',
            transaction_read_only: this.state.transactionReadOnly,
            default_transaction_read_only: this.state.defaultTransactionReadOnly,
            pg_is_in_recovery: this.state.pgIsInRecovery,
          },
        ],
      };
    }

    if (trimmed.includes("to_regclass('public.schema_migrations')")) {
      return {
        rowCount: 1,
        rows: [{ table_name: this.state.ledgerExists ? 'public.schema_migrations' : null }],
      };
    }

    if (trimmed.includes("table_name = 'schema_migrations'")) {
      return { rowCount: this.state.ledgerColumns.length, rows: this.state.ledgerColumns };
    }

    if (trimmed.includes('FROM public.schema_migrations ORDER BY version ASC')) {
      const rows = Array.from(this.state.ledgerRows.values()).sort((a, b) =>
        a.version.localeCompare(b.version)
      );
      return { rowCount: rows.length, rows };
    }

    if (upper.startsWith('CREATE TABLE PUBLIC.SCHEMA_MIGRATIONS') || upper.includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')) {
      if (this.state.transactionReadOnly === 'on') {
        throw new Error('cannot execute CREATE TABLE in a read-only transaction');
      }
      this.state.ledgerExists = true;
      return { rowCount: 0, rows: [] };
    }

    if (upper.startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')) {
      if (this.state.transactionReadOnly === 'on') {
        throw new Error('cannot execute INSERT in a read-only transaction');
      }
      const [version, name, checksum] = params || [];
      const ver = String(version);
      if (this.state.failOnInsertVersion === ver) {
        throw new Error(`Simulated database failure inserting version ${ver}`);
      }
      if (this.state.ledgerRows.has(ver)) {
        return { rowCount: 0, rows: [] };
      }
      this.state.ledgerRows.set(ver, {
        version: ver,
        name: String(name),
        checksum: String(checksum),
        applied_at: new Date().toISOString(),
      });
      return { rowCount: 1, rows: [{ version: ver }] };
    }

    if (trimmed.includes('FROM pg_extension')) {
      return {
        rowCount: this.state.extensions.size,
        rows: Array.from(this.state.extensions).map(extname => ({ extname })),
      };
    }

    if (trimmed.includes('FROM pg_class c') && trimmed.includes('relrowsecurity')) {
      const rows = Array.from(this.state.tables.entries()).map(([table_name, meta]) => ({
        table_name,
        rls_enabled: meta.rls_enabled,
        rls_forced: meta.rls_forced,
      }));
      return { rowCount: rows.length, rows };
    }

    if (trimmed.includes('FROM pg_attribute a')) {
      return { rowCount: this.state.columns.length, rows: this.state.columns };
    }

    if (trimmed.includes('FROM pg_constraint con')) {
      return { rowCount: this.state.constraints.length, rows: this.state.constraints };
    }

    if (trimmed.includes('FROM pg_index idx')) {
      return { rowCount: this.state.indexes.length, rows: this.state.indexes };
    }

    if (trimmed.includes('FROM pg_trigger tg')) {
      return { rowCount: this.state.triggers.length, rows: this.state.triggers };
    }

    if (trimmed.includes('FROM pg_proc p')) {
      return { rowCount: this.state.functions.length, rows: this.state.functions };
    }

    if (trimmed.includes('FROM pg_policies')) {
      return { rowCount: this.state.policies.length, rows: this.state.policies };
    }

    if (trimmed.includes('FROM storage.buckets')) {
      return {
        rowCount: this.state.prescriptionsBucket ? 1 : 0,
        rows: this.state.prescriptionsBucket ? [this.state.prescriptionsBucket] : [],
      };
    }

    if (trimmed.includes("to_regclass('public.notification_delivery_logs')")) {
      const exists = this.state.tables.has('notification_delivery_logs');
      return { rowCount: 1, rows: [{ table_name: exists ? 'public.notification_delivery_logs' : null }] };
    }

    if (trimmed.includes('FROM public.notification_delivery_logs d') && trimmed.includes('HAVING COUNT(*) > 1')) {
      return { rowCount: this.state.duplicateGroups.length, rows: this.state.duplicateGroups };
    }

    // Ledger protection (Phase 5.1.1). Baseline repair and the runner send this
    // inside their own transaction, so the mock only records that it ran.
    if (
      trimmed.includes('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC') &&
      trimmed.includes('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY')
    ) {
      return { rowCount: 0, rows: [] };
    }

    // Migration 006 (applied by runMigrations, never by baseline ledger repair).
    // ENABLE ROW LEVEL SECURITY is idempotent on the real backend.
    const executableSql = trimmed
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/--.*$/gm, '')
      .trim();
    if (executableSql === 'ALTER TABLE public.overdue_alert_dispatches ENABLE ROW LEVEL SECURITY;') {
      const table = this.state.tables.get('overdue_alert_dispatches');
      if (!table) {
        throw new Error('relation "public.overdue_alert_dispatches" does not exist');
      }
      table.rls_enabled = true;
      return { rowCount: 0, rows: [] };
    }

    // Migration 007 (applied by runMigrations): SECURITY DEFINER hardening of
    // public.is_caretaker_for_patient. Treat the replace + grant statements as
    // idempotent no-ops; the live function body is verified elsewhere.
    if (
      /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.is_caretaker_for_patient/i.test(executableSql)
    ) {
      return { rowCount: 0, rows: [] };
    }

    throw new Error(`Unexpected mock SQL query: ${trimmed}`);
  }
}

let passed = 0;
let failed = 0;

function assert(cond: any, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function runCase(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`[FAIL] ${name} -> ${err?.message || String(err)}`);
  }
}

async function expectReject(
  fn: () => Promise<any> | any,
  expectedFragment: string,
  label: string
): Promise<Error> {
  try {
    await fn();
  } catch (err: any) {
    const msg = String(err?.message || err);
    assert(msg.includes(expectedFragment), `${label}: expected "${expectedFragment}" in "${msg}"`);
    return err;
  }
  throw new Error(`${label}: expected error containing "${expectedFragment}", but succeeded`);
}

async function main() {
  console.log('========================================================================');
  console.log(' MEDITRACK – PHASE 4.7B OFFLINE BASELINE REPAIR REGRESSION SUITE');
  console.log(' [OFFLINE MODE: Full Catalog Parity (17T/223C/85K/51I/12Tr/5Fn/12Pol)]');
  console.log('========================================================================\n');

  const tmpDirs: string[] = [];
  const createTempMigrationsCopy = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meditrack-baseline-'));
    tmpDirs.push(dir);
    for (const f of fs.readdirSync(MIGRATIONS_DIR).filter(x => x.endsWith('.sql'))) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
    }
    return dir;
  };

  try {
    // 1. Healthy atomic repair + advisory lock ordering + full parity counts + runMigrations compatibility
    await runCase('1. Healthy repair verifies 17T/223C/85K/51I/12Tr/5Fn/12Pol inside BEGIN, locks via pg_advisory_xact_lock, preserves RLS, and leaves 006 for the runner', async () => {
      await withEnv({}, async () => {
        const client = new TransactionalMockPgClient(buildHealthyRemoteState());
        const res = await executeBaselineRepair(client, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true });

        assert(res.executed === true && res.advisoryLockAcquired === true && res.rolledBack === false, 'expected clean commit');
        assert(res.createdLedgerTable === true, 'expected schema_migrations creation');
        assert(res.insertedVersions.join(',') === '001,002,003,004,005', `unexpected inserted=${res.insertedVersions}`);
        assert(res.preflight.checkedCounts.tablesExpected === 17, 'expected 17 tables');
        assert(res.preflight.checkedCounts.columnsExpected === 223, `expected 223 columns, got ${res.preflight.checkedCounts.columnsExpected}`);
        assert(res.preflight.checkedCounts.constraintsExpected === 85, 'expected 85 constraints');
        assert(res.preflight.checkedCounts.indexesExpected === 51, 'expected 51 indexes');
        assert(res.preflight.checkedCounts.triggersExpected === 12, 'expected 12 triggers');
        assert(res.preflight.checkedCounts.functionsExpected === 5, 'expected 5 functions');
        assert(res.preflight.checkedCounts.policiesExpected === 12, 'expected 12 policies');
        assert(res.preflight.storageBucketOk === true, 'expected prescriptions bucket checked');
        assert(res.preflight.overdueRlsAudit.classification === 'preserved_default_deny_zero_policies', 'expected default-deny RLS preserved');

        const beginIdx = client.queries.findIndex(q => q.sql.trim() === 'BEGIN');
        const lockIdx = client.queries.findIndex(q => q.sql.includes('pg_advisory_xact_lock'));
        const toRegIdx = client.queries.findIndex(q => q.sql.includes("to_regclass('public.schema_migrations')"));
        const commitIdx = client.queries.findIndex(q => q.sql.trim() === 'COMMIT');
        assert(beginIdx >= 0 && lockIdx > beginIdx && toRegIdx > lockIdx && commitIdx > toRegIdx, 'lock must precede ledger check inside transaction');

        // Phase 5.1.1: the ledger must be protected inside the same transaction.
        assert(res.protectedLedgerTable === true, 'expected ledger protection to run');
        const protectIdx = client.queries.findIndex(
          q =>
            q.sql.includes('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC') &&
            q.sql.includes('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY')
        );
        assert(protectIdx > beginIdx && protectIdx < commitIdx, 'ledger protection must run inside BEGIN ... COMMIT');

        const touchedMigrationDdl = client.queries.some(
          q =>
            q.sql.includes('CREATE TRIGGER') ||
            q.sql.includes('CREATE POLICY') ||
            q.sql.includes('CREATE OR REPLACE FUNCTION') ||
            (q.sql.includes('ALTER TABLE') && q.sql.includes('overdue_alert_dispatches'))
        );
        assert(!touchedMigrationDdl, 'repair must never replay 001-005 DDL or alter RLS');

        // Baseline repair must never mark 006 as applied; the runner applies it afterwards.
        const summary = await runMigrations(client, MIGRATIONS_DIR);
        assert(
          summary.applied === 2 &&
            summary.skipped === 5 &&
            summary.appliedVersions.join(',') === '006,007',
          `expected only 006 and 007 applied after repair, got ${JSON.stringify(summary)}`
        );
        assert(
          client.state.ledgerRows.get('006')?.name === '006_enable_overdue_dispatches_rls.sql',
          'expected runner to record migration 006'
        );
        assert(
          client.state.ledgerRows.get('007')?.name === '007_security_definer_hardening.sql',
          'expected runner to record migration 007'
        );
      });
    });

    // 2. Full parity checks on missing or altered schema objects (223 cols, 85 constraints, 51 indexes, 12 triggers, bucket, tables)
    await runCase('2a. Missing expected table or unexpected extra table fails preflight and rolls back', async () => {
      await withEnv({}, async () => {
        const s1 = buildHealthyRemoteState();
        s1.tables.delete('audit_logs');
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s1), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Missing table: audit_logs',
          'missing 001 table'
        );

        const s2 = buildHealthyRemoteState();
        s2.tables.set('rogue_table', { rls_enabled: false, rls_forced: false });
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s2), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Unexpected public table: rogue_table',
          'extra table'
        );
      });
    });

    await runCase('2b. Missing column, wrong type, wrong NOT NULL, missing comment, or extra column among 223 columns fails preflight', async () => {
      await withEnv({}, async () => {
        const s1 = buildHealthyRemoteState();
        s1.columns = s1.columns.filter(c => !(c.table_name === 'prescriptions' && c.column_name === 'ocr_data'));
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s1), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Missing column: prescriptions.ocr_data',
          'missing 001 column'
        );

        const s2 = buildHealthyRemoteState();
        s2.columns.find(c => c.table_name === 'scheduled_doses' && c.column_name === 'dose_quantity')!.data_type = 'integer';
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s2), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Type mismatch on scheduled_doses.dose_quantity',
          'column type mismatch'
        );

        const s3 = buildHealthyRemoteState();
        s3.columns.find(c => c.table_name === 'overdue_alert_dispatches' && c.column_name === 'recipient_role')!.not_null = false;
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s3), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Nullability mismatch on overdue_alert_dispatches.recipient_role',
          'not_null mismatch'
        );

        const s4 = buildHealthyRemoteState();
        s4.columns.find(c => c.table_name === 'notification_delivery_logs' && c.column_name === 'idempotency_key')!.comment = null;
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s4), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'comment on notification_delivery_logs.idempotency_key',
          'missing 002 column comment'
        );
      });
    });

    await runCase('2c. Missing or altered constraint among 85 constraints fails preflight closed', async () => {
      await withEnv({}, async () => {
        const s1 = buildHealthyRemoteState();
        s1.constraints = s1.constraints.filter(c => c.constraint_name !== 'uq_overdue_dose_recipient_role');
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s1), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Missing constraint: overdue_alert_dispatches.uq_overdue_dose_recipient_role',
          'missing unique constraint'
        );

        const s2 = buildHealthyRemoteState();
        const fk = s2.constraints.find(c => c.constraint_name === 'medicines_patient_id_fkey')!;
        fk.definition = 'FOREIGN KEY (patient_id) REFERENCES profiles(id)';
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s2), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Constraint definition mismatch on medicines.medicines_patient_id_fkey',
          'changed FK delete rule'
        );
      });
    });

    await runCase('2d. Missing index, partial WHERE predicate on uq_deliv_logs_notif_channel, missing trigger, missing extension, or public bucket fails preflight', async () => {
      await withEnv({}, async () => {
        const s1 = buildHealthyRemoteState();
        const idx = s1.indexes.find(i => i.index_name === 'uq_deliv_logs_notif_channel')!;
        idx.predicate = '(status IS NOT NULL)';
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s1), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Unexpected partial predicate on notification_delivery_logs.uq_deliv_logs_notif_channel',
          'partial index predicate'
        );

        const s2 = buildHealthyRemoteState();
        s2.triggers = s2.triggers.filter(t => t.trigger_name !== 'update_overdue_dispatches_modtime');
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s2), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Missing trigger: overdue_alert_dispatches.update_overdue_dispatches_modtime',
          'missing trigger'
        );

        const s3 = buildHealthyRemoteState();
        s3.extensions.delete('pgcrypto');
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s3), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Missing extensions: pgcrypto',
          'missing extension'
        );

        const s4 = buildHealthyRemoteState();
        s4.prescriptionsBucket = { id: 'prescriptions', name: 'prescriptions', public: true };
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(s4), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'storage.buckets row "prescriptions"',
          'public prescriptions bucket'
        );
      });
    });

    // 3. Modified function bodies, security properties, grants & overloads
    await runCase('3a. Modified 004/005 function bodies, missing search_path, leaked grants, and shadow overloads are rejected', async () => {
      await withEnv({}, async () => {
        const sBody004 = buildHealthyRemoteState();
        const fn004 = sBody004.functions.find(f => f.function_name === 'fenced_update_overdue_dispatch')!;
        fn004.definition = fn004.definition.replace('FOR UPDATE;', '-- tamper;');
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(sBody004), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Modified function body detected for public.fenced_update_overdue_dispatch',
          'modified 004 body'
        );

        const sBody005 = buildHealthyRemoteState();
        const fn005 = sBody005.functions.find(f => f.function_name === 'create_or_get_idempotent_notification')!;
        fn005.definition = fn005.definition.replace('DO NOTHING', 'DO UPDATE SET title = EXCLUDED.title');
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(sBody005), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Modified function body detected for public.create_or_get_idempotent_notification',
          'modified 005 body'
        );

        const sSec = buildHealthyRemoteState();
        sSec.functions.find(f => f.function_name === 'claim_or_create_in_app_delivery')!.proconfig = null;
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(sSec), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Security property mismatch on public.claim_or_create_in_app_delivery',
          'missing search_path'
        );

        const sGrant = buildHealthyRemoteState();
        sGrant.functions.find(f => f.function_name === 'fenced_update_overdue_dispatch')!.authenticated_execute = true;
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(sGrant), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Grant mismatch on public.fenced_update_overdue_dispatch',
          'leaked grant'
        );

        const sOverload = buildHealthyRemoteState();
        sOverload.functions.push({ ...fn004, signature: 'fenced_update_overdue_dispatch(text)' });
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(sOverload), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Unexpected function overloads detected',
          'overload shadow'
        );
      });
    });

    // 4. Incorrect local checksums
    await runCase('4. Modified local migration SQL failing historical SHA-256 aborts before DB transaction', async () => {
      await withEnv({}, async () => {
        const tmpDir = createTempMigrationsCopy();
        fs.appendFileSync(path.join(tmpDir, '005_notification_creation_idempotency.sql'), '\n-- altered\n', 'utf-8');
        const client = new TransactionalMockPgClient(buildHealthyRemoteState());
        await expectReject(
          () => executeBaselineRepair(client, { migrationsDir: tmpDir, confirmExecute: true }),
          '[BASELINE CHECKSUM MISMATCH]',
          'tampered local SQL'
        );
        assert(client.queries.length === 0, 'no DB query may run on checksum failure');
      });
    });

    // 5. Existing conflicting ledger entries & non-overwriting partial merge
    await runCase('5. Existing conflicting ledger entries abort cleanly without overwriting; partial matching ledger inserts only missing', async () => {
      await withEnv({}, async () => {
        const sConflict = buildHealthyRemoteState();
        sConflict.ledgerExists = true;
        sConflict.ledgerRows.set('005', {
          version: '005',
          name: '005_notification_creation_idempotency.sql',
          checksum: 'f'.repeat(64),
          applied_at: '2026-12-01T00:00:00Z',
        });
        const conflictClient = new TransactionalMockPgClient(sConflict);
        await expectReject(
          () => executeBaselineRepair(conflictClient, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          '[BASELINE LEDGER CONFLICT]',
          'conflicting checksum'
        );
        assert(conflictClient.state.ledgerRows.get('005')?.checksum === 'f'.repeat(64), 'original ledger row untouched');

        const sPartial = buildHealthyRemoteState();
        sPartial.ledgerExists = true;
        const { files } = validateLocalBaselineMigrations(MIGRATIONS_DIR);
        for (const f of files.slice(0, 4)) {
          sPartial.ledgerRows.set(f.version, {
            version: f.version,
            name: f.file,
            checksum: f.sha256,
            applied_at: '2026-11-25T10:00:00Z',
          });
        }
        const partialClient = new TransactionalMockPgClient(sPartial);
        const res = await executeBaselineRepair(partialClient, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true });
        assert(res.createdLedgerTable === false && res.insertedVersions.join(',') === '005', 'inserts missing 005 only');
        assert(partialClient.state.ledgerRows.get('001')?.applied_at === '2026-11-25T10:00:00Z', 'preserves existing timestamp');
      });
    });

    // 6. Duplicate data
    await runCase('6. Duplicate (notification_id, channel) rows block repair and preserve all logs', async () => {
      await withEnv({}, async () => {
        const sDup = buildHealthyRemoteState();
        sDup.duplicateGroups.push({
          notification_id: 'notif-dup-47b',
          channel: 'email',
          row_count: 2,
          row_ids: ['log-1', 'log-2'],
        });
        const client = new TransactionalMockPgClient(sDup);
        await expectReject(
          () => executeBaselineRepair(client, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          '[MIGRATION 005 PREFLIGHT BLOCKED]',
          'duplicate logs'
        );
        assert(!client.state.ledgerExists, 'ledger must not be created');
      });
    });

    // 7. Strict fail-closed project identity & unconditional production rejection
    await runCase('7. Project identity fails closed if unestablished, mismatched, or marked production regardless of NODE_ENV/APPROVED_TEST_PROJECT_REF', async () => {
      // Missing DATABASE_URL / DB_HOST fails closed even with a valid staging identity
      await withEnv({ DATABASE_URL: undefined, DB_HOST: undefined }, () =>
        expectReject(
          () => assertBaselineRepairProjectIdentity(),
          'Remote PostgreSQL target cannot be established',
          'missing DB target'
        )
      );

      // Mismatched JWT service-role ref rejected
      await withEnv({ SUPABASE_SERVICE_ROLE_KEY: makeFakeJwt({ ref: 'wrongprojectref', role: 'service_role' }) }, () =>
        expectReject(
          () => assertBaselineRepairProjectIdentity(),
          'SUPABASE_SERVICE_ROLE_KEY JWT claim',
          'JWT ref mismatch'
        )
      );

      // Conflicting stale DB_HOST alongside DATABASE_URL rejected
      await withEnv({ DB_HOST: 'db.otherproj.supabase.co', DB_USER: 'postgres' }, () =>
        expectReject(
          () => assertBaselineRepairProjectIdentity(),
          '[DATABASE TARGET MISMATCH]',
          'stale DB_HOST conflict'
        )
      );

      await withEnv({ APPROVED_TEST_PROJECT_REF: 'wrong-project-ref' }, () =>
        expectReject(() => assertBaselineRepairProjectIdentity(), '[BASELINE PROJECT IDENTITY REJECTION]', 'wrong approved ref')
      );
      await withEnv({ SUPABASE_URL: 'https://other-proj.supabase.co' }, () =>
        expectReject(() => assertBaselineRepairProjectIdentity(), '[BASELINE PROJECT IDENTITY REJECTION]', 'wrong URL')
      );
      await withEnv(
        {
          NODE_ENV: 'development',
          APPROVED_TEST_PROJECT_REF: STAGING_TEST_PROJECT_REF,
          PRODUCTION_PROJECT_REF: 'prod-target-ref',
          SUPABASE_URL: 'https://prod-target-ref.supabase.co',
        },
        () => expectReject(() => assertBaselineRepairProjectIdentity(), '[CRITICAL DATABASE GUARD REJECTION]', 'prod in dev')
      );
      await withEnv(
        {
          NODE_ENV: 'development',
          APPROVED_TEST_PROJECT_REF: STAGING_TEST_PROJECT_REF,
          PRODUCTION_PROJECT_REF: STAGING_TEST_PROJECT_REF,
        },
        () => expectReject(() => assertBaselineRepairProjectIdentity(), '[CRITICAL DATABASE GUARD REJECTION]', 'staging listed in prod')
      );

      // Dashboard-confirmed production identity is rejected even when
      // PRODUCTION_PROJECT_REF is unset and every non-production flag says allowed.
      await withEnv(
        {
          NODE_ENV: 'development',
          BASELINE_REPAIR_PROJECT_REF: PRODUCTION_PROJECT_REF,
          APPROVED_TEST_PROJECT_REF: PRODUCTION_PROJECT_REF,
          SUPABASE_URL: `https://${PRODUCTION_PROJECT_REF}.supabase.co`,
          DATABASE_URL: `postgresql://postgres.${PRODUCTION_PROJECT_REF}:offline-test-pass@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
          PRODUCTION_PROJECT_REF: undefined,
        },
        () => expectReject(() => assertBaselineRepairProjectIdentity(), '[CRITICAL DATABASE GUARD REJECTION]', 'known production identity')
      );

      // Missing explicit staging baseline target fails closed (no default/fallback).
      await withEnv({ BASELINE_REPAIR_PROJECT_REF: undefined }, () =>
        expectReject(() => assertBaselineRepairProjectIdentity(), 'BASELINE_REPAIR_PROJECT_REF is required', 'missing baseline target')
      );
      await withEnv({ NODE_ENV: 'production' }, () =>
        expectReject(() => assertBaselineRepairProjectIdentity(), '[CRITICAL SECURITY REJECTION]', 'NODE_ENV=production')
      );
    });

    // 8. Dual execution authorization gate
    await runCase('8. Separate execution gate requires TEST_EXECUTION_AUTHORIZED, BASELINE_REPAIR_AUTHORIZED, and confirmExecute', async () => {
      await withEnv({ BASELINE_REPAIR_AUTHORIZED: undefined }, () =>
        expectReject(() => assertBaselineRepairAuthorization({ confirmExecute: true }), 'BASELINE_REPAIR_AUTHORIZED=true', 'missing baseline auth')
      );
      await withEnv({ TEST_EXECUTION_AUTHORIZED: 'false' }, () =>
        expectReject(() => assertBaselineRepairAuthorization({ confirmExecute: true }), 'TEST_EXECUTION_AUTHORIZED=true', 'missing test auth')
      );
      await withEnv({}, () =>
        expectReject(() => assertBaselineRepairAuthorization({ confirmExecute: false }), 'explicit confirmation flag', 'missing confirm')
      );
    });

    // 9. Read-only transactions & recovery standby
    await runCase('9. Read-only transaction and standby recovery states are reported and rejected with ROLLBACK before lock/write', async () => {
      await withEnv({}, async () => {
        const roState = buildHealthyRemoteState();
        roState.transactionReadOnly = 'on';
        const roClient = new TransactionalMockPgClient(roState);
        const preflight = await verifyBaselineRepairInvariantsPg(roClient, MIGRATIONS_DIR);
        assert(preflight.transactionState.isReadOnly === true && preflight.transactionState.transactionReadOnly === 'on', 'read-only state reported');

        await expectReject(
          () => executeBaselineRepair(roClient, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          '[BASELINE REPAIR BLOCKED]',
          'read-only transaction rejection'
        );
        assert(roClient.queries.some(q => q.sql.trim() === 'ROLLBACK'), 'expected ROLLBACK');
        assert(!roClient.queries.some(q => q.sql.includes('pg_advisory_xact_lock')), 'must abort read-only before advisory lock/write');
        assert(!roClient.state.ledgerExists, 'read-only session must never create ledger');

        const recState = buildHealthyRemoteState();
        recState.pgIsInRecovery = true;
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(recState), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'pg_is_in_recovery=true',
          'standby rejection'
        );
      });
    });

    // 10. Advisory-lock concurrency serialization & full rollback on mid-transaction / commit errors
    await runCase('10a. Concurrent baseline-repair attempts serialize on pg_advisory_xact_lock cleanly without CREATE TABLE race', async () => {
      await withEnv({}, async () => {
        const sharedState = buildHealthyRemoteState();
        const lockCoordinator = new MockAdvisoryLockCoordinator();
        let releaseWorkerA!: () => void;
        const workerAHoldingLock = new Promise<void>(resolve => {
          releaseWorkerA = resolve;
        });
        let notifyWorkerAAtCommit!: () => void;
        const workerAReachedCommit = new Promise<void>(resolve => {
          notifyWorkerAAtCommit = resolve;
        });

        const clientA = new TransactionalMockPgClient(sharedState, lockCoordinator, async () => {
          notifyWorkerAAtCommit();
          await workerAHoldingLock;
        });
        const clientB = new TransactionalMockPgClient(sharedState, lockCoordinator);

        const promiseA = executeBaselineRepair(clientA, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true });
        await workerAReachedCommit;

        const promiseB = executeBaselineRepair(clientB, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true });
        await new Promise(r => setTimeout(r, 15));
        releaseWorkerA();

        const [resA, resB] = await Promise.all([promiseA, promiseB]);
        assert(lockCoordinator.contentionCount >= 1, 'expected Worker B to block on pg_advisory_xact_lock');
        assert(resA.createdLedgerTable === true && resA.insertedVersions.length === 5, 'Worker A initializes ledger once');
        assert(
          resB.createdLedgerTable === false &&
            resB.insertedVersions.length === 0 &&
            resB.skippedExistingVersions.length === 5,
          'Worker B sees committed ledger after lock release and performs 0 duplicate DDL/inserts'
        );
      });
    });

    await runCase('10b. Mid-transaction INSERT failure and COMMIT failure roll back schema_migrations and rows completely', async () => {
      await withEnv({}, async () => {
        const sInsertFail = buildHealthyRemoteState();
        sInsertFail.failOnInsertVersion = '003';
        const c1 = new TransactionalMockPgClient(sInsertFail);
        const err1 = await expectReject(
          () => executeBaselineRepair(c1, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Simulated database failure inserting version 003',
          'insert failure'
        );
        assert(err1.message.includes('rolledBack=true') && !c1.state.ledgerExists && c1.state.ledgerRows.size === 0, 'full rollback required');

        const sCommitFail = buildHealthyRemoteState();
        sCommitFail.failOnCommit = true;
        const c2 = new TransactionalMockPgClient(sCommitFail);
        const err2 = await expectReject(
          () => executeBaselineRepair(c2, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Simulated commit transport failure',
          'commit failure'
        );
        assert(err2.message.includes('rolledBack=true') && !c2.state.ledgerExists && c2.state.ledgerRows.size === 0, 'commit error must trigger ROLLBACK');
      });
    });

    // 11. Strict RLS verification (overdue_alert_dispatches MUST keep rls=true & 0 policies; 12 original policies verified)
    await runCase('11. Strict RLS verification preserves overdue_alert_dispatches default-deny RLS while rejecting disabled RLS, added policies, or altered 001 policies', async () => {
      await withEnv({}, async () => {
        // 11a: overdue_alert_dispatches with rls_enabled=true & 0 policies passes
        const okClient = new TransactionalMockPgClient(buildHealthyRemoteState());
        const okPreflight = await verifyBaselineRepairInvariantsPg(okClient, MIGRATIONS_DIR);
        assert(
          okPreflight.overdueRlsAudit.classification === 'preserved_default_deny_zero_policies' &&
            okPreflight.failures.length === 0,
          'default-deny RLS must pass'
        );

        // 11b: overdue_alert_dispatches with rls_enabled=false FAILS CLOSED
        const disabledOverdueRls = buildHealthyRemoteState();
        disabledOverdueRls.tables.set('overdue_alert_dispatches', { rls_enabled: false, rls_forced: false });
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(disabledOverdueRls), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'overdue_alert_dispatches RLS is disabled',
          'disabled overdue RLS rejection'
        );

        // 11c: Adding ANY policy to overdue_alert_dispatches FAILS CLOSED (must stay 0 policies)
        const extraOverduePolicy = buildHealthyRemoteState();
        extraOverduePolicy.policies.push({
          schemaname: 'public',
          tablename: 'overdue_alert_dispatches',
          policyname: 'allow_anon',
          permissive: 'PERMISSIVE',
          roles: '{anon}',
          cmd: 'SELECT',
          qual: 'true',
          with_check: null,
        });
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(extraOverduePolicy), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'overdue_alert_dispatches must retain 0 policies',
          'extra overdue policy rejection'
        );

        // 11d: Missing RLS on 001 table or altered original migration policy FAILS CLOSED
        const missing001Rls = buildHealthyRemoteState();
        missing001Rls.tables.set('profiles', { rls_enabled: false, rls_forced: false });
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(missing001Rls), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Migration 001 RLS disabled on tables: profiles',
          '001 RLS disabled'
        );

        const alteredStoragePolicy = buildHealthyRemoteState();
        const stPol = alteredStoragePolicy.policies.find(p => p.schemaname === 'storage')!;
        stPol.qual = 'true';
        await expectReject(
          () => executeBaselineRepair(new TransactionalMockPgClient(alteredStoragePolicy), { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
          'Policy USING expression mismatch',
          'tampered storage RLS policy'
        );
      });
    });

    // 12. SQL plan includes pg_advisory_xact_lock, read-only guard, and non-overwriting inserts
    await runCase('12. buildBaselineRepairSqlPlan() outputs advisory lock, read-only guard, 001-005 SHA-256 hashes, and ON CONFLICT DO NOTHING', () =>
      withEnv({}, () => {
        const sql = buildBaselineRepairSqlPlan(MIGRATIONS_DIR);
        assert(sql.includes('BEGIN;') && sql.includes('COMMIT;'), 'missing transaction block');
        assert(sql.includes(`SELECT pg_advisory_xact_lock(${BASELINE_ADVISORY_LOCK_KEY1}, ${BASELINE_ADVISORY_LOCK_KEY2});`), 'missing advisory lock');
        assert(sql.includes("current_setting('transaction_read_only') = 'on'"), 'missing read-only SQL check');
        assert(sql.includes('CREATE TABLE IF NOT EXISTS public.schema_migrations'), 'missing ledger DDL');
        assert(sql.includes('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC'), 'missing ledger PUBLIC revoke');
        assert(sql.includes('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY'), 'missing ledger RLS enable');
        assert(sql.includes('ON CONFLICT (version) DO NOTHING'), 'missing DO NOTHING conflict guard');
        assert(sql.includes('ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0'), 'missing 005 SHA-256');
        assert(!sql.includes('ON CONFLICT (version) DO UPDATE'), 'must never overwrite ledger rows');
      })
    );
  } finally {
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('\n========================================================================');
  console.log(` OFFLINE BASELINE REPAIR TEST RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log('========================================================================');
  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal baseline repair offline test error:', err);
  process.exit(1);
});
