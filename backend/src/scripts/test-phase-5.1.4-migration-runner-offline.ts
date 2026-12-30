/**
 * MediTrack Phase 5.1.4 — Migration Runner Hardening (OFFLINE suite).
 *
 * Test classification:
 *   - Pure functional / unit tests: ledger verification classifier, guard checks,
 *     connection/pooler session-affinity checks, staging preflight checks.
 *   - Mock-based tests: in-memory PostgreSQL client stand-ins verifying runner
 *     call sequencing, abort-before-DDL behavior, error preservation, and
 *     simulated cross-runner advisory lock contention.
 *
 * LIMITATION: ZERO real database connections and ZERO SQL executions occur.
 * Mock-based tests do NOT verify PostgreSQL advisory-lock internals, DDL
 * semantics, RLS enforcement, or Supabase pooler networking behavior.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import {
  MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1,
  MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2,
  assertSessionAffinityConnection,
  resolveDatabaseConfig,
} from '../config/database';
import { env } from '../config/env';
import {
  MIGRATION_ADVISORY_LOCK_KEY1,
  MIGRATION_ADVISORY_LOCK_KEY2,
  acquireMigrationAdvisoryLock,
  assertMigrationExecutionGuard,
  assertMigration005PreflightCleanPg,
  auditRemoteMigrationsPg,
  ensureSchemaMigrationsTable,
  getAppliedMigrationVersions,
  inspectMigration005DuplicatePreflightPg,
  protectSchemaMigrationsTable,
  releaseMigrationAdvisoryLock,
  runMigrations,
  verifyMigrationLedgerState,
  AppliedMigration,
  LocalMigrationFileEntry,
} from './migrate';
import {
  BASELINE_ADVISORY_LOCK_KEY1,
  BASELINE_ADVISORY_LOCK_KEY2,
  executeBaselineRepair,
} from './baselineRepair';
import { verifyStagingIdentity } from './staging-preflight';

const STAGING_REF = 'offline-staging-project-ref';
const PRODUCTION_REF = 'zadepztpubocvhjivlvj';
const POOLER_HOST = 'aws-1-ap-southeast-2.pooler.supabase.com';
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

const MANAGED_ENV_KEYS = [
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
  'SUPABASE_SECRET_KEY',
  'MEDITRACK_READ_ONLY_AUDIT',
  'DATABASE_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_NAME',
  'DB_PASSWORD',
  'DB_POOL_MODE',
  'PGPOOLMODE',
  'DB_PGBOUNCER',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGDATABASE',
  'PGPASSWORD',
];

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  TEST_EXECUTION_AUTHORIZED: 'true',
  BASELINE_REPAIR_AUTHORIZED: 'true',
  BASELINE_REPAIR_PROJECT_REF: STAGING_REF,
  APPROVED_TEST_PROJECT_REF: STAGING_REF,
  SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
  DATABASE_URL: `postgresql://postgres.${STAGING_REF}:offline-test-pass@${POOLER_HOST}:5432/postgres`,
};

let passed = 0;
let failed = 0;

function pass(label: string): void {
  passed++;
  console.log(`[PASS] ${label}`);
}

function fail(label: string, detail: string): void {
  failed++;
  console.error(`[FAIL] ${label} -> ${detail}`);
}

function assert(condition: boolean, label: string, detail = ''): void {
  if (condition) pass(label);
  else fail(label, detail || 'assertion failed');
}

async function expectReject(
  label: string,
  fn: () => Promise<unknown> | unknown,
  expectedSubstring: string
): Promise<Error | null> {
  try {
    await fn();
    fail(label, `expected rejection containing "${expectedSubstring}", but succeeded`);
    return null;
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (msg.includes(expectedSubstring)) {
      pass(label);
    } else {
      fail(label, `expected "${expectedSubstring}", got "${msg}"`);
    }
    return err;
  }
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T
): Promise<T> {
  const savedProc = new Map<string, string | undefined>();
  const savedSnap = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    savedProc.set(key, process.env[key]);
    delete process.env[key];
    savedSnap.set(key, (env as any)[key]);
    (env as any)[key] = '';
  }
  const merged = { ...BASE_ENV, ...overrides };
  for (const [k, v] of Object.entries(merged)) {
    if (v !== undefined) {
      process.env[k] = v;
      (env as any)[k] = v;
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      const oldProc = savedProc.get(key);
      if (oldProc === undefined) delete process.env[key];
      else process.env[key] = oldProc;
      const oldSnap = savedSnap.get(key);
      if (oldSnap === undefined) delete (env as any)[key];
      else (env as any)[key] = oldSnap;
    }
  }
}

function sha256(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

function makeLocal(version: string, file: string, content = `SELECT '${version}';\n`): LocalMigrationFileEntry {
  return { version, file, checksum: sha256(content), content };
}

function makeRemote(version: string, name: string, checksum: string, appliedAt = '2026-12-30T00:00:00Z'): AppliedMigration {
  return { version, name, checksum, applied_at: appliedAt };
}

/** Single-process shared mock advisory lock coordinator (NOT real PostgreSQL). */
class MockSharedAdvisoryLock {
  public heldKey: string | null = null;
  public holder: string | null = null;

  tryAcquire(owner: string, k1: number, k2: number): boolean {
    const key = `${k1}:${k2}`;
    if (this.heldKey && this.heldKey !== key) return false;
    if (this.holder && this.holder !== owner) return false;
    this.heldKey = key;
    this.holder = owner;
    return true;
  }

  release(owner: string, k1: number, k2: number): boolean {
    const key = `${k1}:${k2}`;
    if (this.heldKey === key && this.holder === owner) {
      this.heldKey = null;
      this.holder = null;
      return true;
    }
    return false;
  }
}

/** Mock pg client recording queries and simulating ledger/locks in memory (NOT real PostgreSQL). */
class MockRunnerPgClient {
  public queries: Array<{ sql: string; params?: any[] }> = [];
  public ledgerRows: AppliedMigration[] = [];
  public failSqlContains?: string;
  public failOnRollback = false;
  public failOnUnlock = false;
  public returnFalseOnUnlock = false;
  public revokeAuthMidRun = false;
  public host?: string;
  public port?: number;
  public user?: string;
  public connectionParameters?: Record<string, any>;
  public connectionString?: string;

  constructor(
    private owner: string = 'runner-mock',
    private sharedLock?: MockSharedAdvisoryLock
  ) {}

  async query(sql: string, params?: any[]): Promise<any> {
    this.queries.push({ sql, params });
    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();

    if (upper.startsWith('SELECT PG_TRY_ADVISORY_LOCK')) {
      const k1 = Number(params?.[0]);
      const k2 = Number(params?.[1]);
      const acquired = this.sharedLock ? this.sharedLock.tryAcquire(this.owner, k1, k2) : true;
      return { rowCount: 1, rows: [{ acquired }] };
    }

    if (trimmed.includes('pg_advisory_xact_lock')) {
      const k1 = Number(params?.[0]);
      const k2 = Number(params?.[1]);
      const acquired = this.sharedLock ? this.sharedLock.tryAcquire(this.owner, k1, k2) : true;
      if (!acquired) {
        throw new Error(`MOCK_WAIT_ON_SHARED_LOCK:${k1}:${k2}`);
      }
      return { rowCount: 1, rows: [{ pg_advisory_xact_lock: '' }] };
    }

    if (upper.startsWith('SELECT PG_ADVISORY_UNLOCK')) {
      if (this.failOnUnlock) {
        throw new Error('simulated unlock disconnect failure');
      }
      if (this.returnFalseOnUnlock) {
        return { rowCount: 1, rows: [{ pg_advisory_unlock: false }] };
      }
      const k1 = Number(params?.[0]);
      const k2 = Number(params?.[1]);
      const released = this.sharedLock ? this.sharedLock.release(this.owner, k1, k2) : true;
      return { rowCount: 1, rows: [{ pg_advisory_unlock: released }] };
    }

    if (upper === 'ROLLBACK') {
      if (this.failOnRollback) {
        throw new Error('simulated rollback connection reset');
      }
      return { rowCount: 0, rows: [] };
    }

    if (upper === 'BEGIN' || upper === 'COMMIT') {
      return { rowCount: 0, rows: [] };
    }

    if (trimmed.includes("current_setting('transaction_read_only')")) {
      return {
        rowCount: 1,
        rows: [
          {
            current_database: 'postgres',
            current_user: 'postgres',
            transaction_read_only: 'off',
            default_transaction_read_only: 'off',
            pg_is_in_recovery: false,
          },
        ],
      };
    }

    if (trimmed.includes("to_regclass('public.schema_migrations')")) {
      return { rowCount: 1, rows: [{ table_name: 'public.schema_migrations' }] };
    }

    if (trimmed.includes("table_name = 'schema_migrations'")) {
      return {
        rowCount: 4,
        rows: [
          { column_name: 'version', data_type: 'character varying' },
          { column_name: 'name', data_type: 'character varying' },
          { column_name: 'checksum', data_type: 'character varying' },
          { column_name: 'applied_at', data_type: 'timestamp with time zone' },
        ],
      };
    }

    if (upper.includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')) {
      return { rowCount: 0, rows: [] };
    }

    if (upper.startsWith('SELECT VERSION, NAME, CHECKSUM, APPLIED_AT FROM PUBLIC.SCHEMA_MIGRATIONS')) {
      return { rowCount: this.ledgerRows.length, rows: [...this.ledgerRows] };
    }

    if (upper.startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')) {
      const [version, name, checksum] = params || [];
      this.ledgerRows.push(makeRemote(String(version), String(name), String(checksum)));
      return { rowCount: 1, rows: [] };
    }

    if (trimmed.includes("to_regclass('public.notification_delivery_logs')")) {
      return { rowCount: 1, rows: [{ table_name: null }] };
    }

    if (this.failSqlContains && sql.includes(this.failSqlContains)) {
      if (this.revokeAuthMidRun) {
        process.env.TEST_EXECUTION_AUTHORIZED = 'false';
      }
      throw new Error('simulated primary migration DDL failure');
    }

    return { rowCount: 0, rows: [] };
  }
}

async function main(): Promise<void> {
  console.log('========================================================================');
  console.log(' MEDITRACK – PHASE 5.1.4 MIGRATION RUNNER HARDENING (OFFLINE SUITE)');
  console.log(' [OFFLINE: Pure Functional + Mock-Based Only — ZERO DB Connections]');
  console.log('========================================================================\n');

  // -------------------------------------------------------------------------
  // 1. Function-boundary guard enforcement (H-01)
  // -------------------------------------------------------------------------
  console.log('--- Section 1: Function-Boundary Guard Enforcement (Mock + Unit) ---');
  const guardedExports: Array<{ name: string; call: (c: any) => Promise<unknown> }> = [
    { name: 'runMigrations', call: c => runMigrations(c, MIGRATIONS_DIR) },
    { name: 'ensureSchemaMigrationsTable', call: c => ensureSchemaMigrationsTable(c) },
    { name: 'protectSchemaMigrationsTable', call: c => protectSchemaMigrationsTable(c) },
    { name: 'acquireMigrationAdvisoryLock', call: c => acquireMigrationAdvisoryLock(c) },
    { name: 'releaseMigrationAdvisoryLock', call: c => releaseMigrationAdvisoryLock(c) },
    { name: 'auditRemoteMigrationsPg', call: c => auditRemoteMigrationsPg(c, MIGRATIONS_DIR) },
    { name: 'getAppliedMigrationVersions', call: c => getAppliedMigrationVersions(c) },
    { name: 'inspectMigration005DuplicatePreflightPg', call: c => inspectMigration005DuplicatePreflightPg(c) },
    { name: 'assertMigration005PreflightCleanPg', call: c => assertMigration005PreflightCleanPg(c) },
  ];

  // Unauthorized calls must fail before ANY query executes on the client
  await withEnv({ TEST_EXECUTION_AUTHORIZED: undefined }, async () => {
    for (const exp of guardedExports) {
      const spy = new MockRunnerPgClient();
      await expectReject(
        `1.1 ${exp.name}() rejects when TEST_EXECUTION_AUTHORIZED is absent`,
        () => exp.call(spy),
        '[AUTHORIZATION REJECTION]'
      );
      if (spy.queries.length !== 0) {
        fail(`1.1b ${exp.name}() executed zero queries when unauthorized`, `queries=${spy.queries.length}`);
      }
    }
    pass('1.1b Zero SQL queries executed across all 9 unauthorized export calls');
  });

  // Production target is unconditionally rejected across write & read-only exports
  await withEnv(
    {
      NODE_ENV: 'development',
      PRODUCTION_PROJECT_REF: undefined,
      APPROVED_TEST_PROJECT_REF: PRODUCTION_REF,
      SUPABASE_URL: `https://${PRODUCTION_REF}.supabase.co`,
    },
    async () => {
      for (const exp of guardedExports) {
        const spy = new MockRunnerPgClient();
        await expectReject(
          `1.2 ${exp.name}() rejects production URL even with PRODUCTION_PROJECT_REF unset`,
          () => exp.call(spy),
          'PRODUCTION'
        );
        if (spy.queries.length !== 0) {
          fail(`1.2b ${exp.name}() issued query against production env`, `queries=${spy.queries.length}`);
        }
      }
    }
  );

  // NODE_ENV=production rejected across all exports
  await withEnv({ NODE_ENV: 'production' }, async () => {
    const spy = new MockRunnerPgClient();
    await expectReject('1.3a runMigrations() rejects NODE_ENV=production', () => runMigrations(spy, MIGRATIONS_DIR), '[CRITICAL SECURITY REJECTION]');
    await expectReject('1.3b auditRemoteMigrationsPg() rejects NODE_ENV=production', () => auditRemoteMigrationsPg(spy, MIGRATIONS_DIR), '[CRITICAL SECURITY REJECTION]');
    assert(spy.queries.length === 0, '1.3c Zero queries issued when NODE_ENV=production');
  });

  // Caller-supplied fake boolean/flag object cannot authorize or bypass guards
  await withEnv({ TEST_EXECUTION_AUTHORIZED: 'false' }, async () => {
    const spy = new MockRunnerPgClient();
    await expectReject(
      '1.4a Caller-supplied fake authorization arg cannot bypass runMigrations guard',
      () => (runMigrations as any)(spy, MIGRATIONS_DIR, { authorized: true, skipGuard: true }),
      '[AUTHORIZATION REJECTION]'
    );
    await expectReject(
      '1.4b Caller-supplied fake mode arg cannot bypass ensureSchemaMigrationsTable guard',
      () => (ensureSchemaMigrationsTable as any)(spy, { authorized: true, skipGuard: true, mode: 'read_only_audit' }),
      '[AUTHORIZATION REJECTION]'
    );
    assert(spy.queries.length === 0, '1.4c Zero queries issued with forged caller flags');
  });

  // Execution mode separation: read-only restriction blocks write exports but allows read-only audit
  await withEnv({ MEDITRACK_READ_ONLY_AUDIT: 'true' }, async () => {
    const spy = new MockRunnerPgClient();
    await expectReject('1.5a runMigrations() blocked when MEDITRACK_READ_ONLY_AUDIT=true', () => runMigrations(spy, MIGRATIONS_DIR), '[MODE REJECTION]');
    await expectReject('1.5b ensureSchemaMigrationsTable() blocked when MEDITRACK_READ_ONLY_AUDIT=true', () => ensureSchemaMigrationsTable(spy), '[MODE REJECTION]');
    await expectReject('1.5c protectSchemaMigrationsTable() blocked when MEDITRACK_READ_ONLY_AUDIT=true', () => protectSchemaMigrationsTable(spy), '[MODE REJECTION]');
    await expectReject('1.5d acquireMigrationAdvisoryLock() blocked when MEDITRACK_READ_ONLY_AUDIT=true', () => acquireMigrationAdvisoryLock(spy), '[MODE REJECTION]');
    await expectReject('1.5e assertMigrationExecutionGuard(migration_write) blocked in read-only mode', () => assertMigrationExecutionGuard('migration_write', 'test'), '[MODE REJECTION]');
    assert(spy.queries.length === 0, '1.5f Zero write queries issued in read-only mode');

    const auditRes = await auditRemoteMigrationsPg(spy, MIGRATIONS_DIR);
    assert(auditRes.schemaMigrationsExists === true, '1.5g auditRemoteMigrationsPg() remains allowed in MEDITRACK_READ_ONLY_AUDIT=true mode');
  });

  // Client connection metadata guard catches production / mismatch / localhost even if env looks clean
  await withEnv({}, async () => {
    const prodClient = new MockRunnerPgClient();
    prodClient.connectionParameters = {
      host: `db.${PRODUCTION_REF}.supabase.co`,
      port: 5432,
      user: 'postgres',
    };
    await expectReject(
      '1.6a runMigrations() rejects client targeting production host even under staging env',
      () => runMigrations(prodClient, MIGRATIONS_DIR),
      '[CRITICAL DATABASE GUARD REJECTION]'
    );

    const prodPoolerClient = new MockRunnerPgClient();
    prodPoolerClient.host = POOLER_HOST;
    prodPoolerClient.port = 5432;
    prodPoolerClient.user = `postgres.${PRODUCTION_REF}`;
    await expectReject(
      '1.6b auditRemoteMigrationsPg() rejects shared-pooler client with production username',
      () => auditRemoteMigrationsPg(prodPoolerClient, MIGRATIONS_DIR),
      '[CRITICAL DATABASE GUARD REJECTION]'
    );

    const mismatchedClient = new MockRunnerPgClient();
    mismatchedClient.host = POOLER_HOST;
    mismatchedClient.port = 5432;
    mismatchedClient.user = 'postgres.other-staging-project';
    await expectReject(
      '1.6c ensureSchemaMigrationsTable() rejects client targeting mismatched project ref',
      () => ensureSchemaMigrationsTable(mismatchedClient),
      '[DATABASE TARGET MISMATCH]'
    );

    const localhostClient = new MockRunnerPgClient();
    localhostClient.host = '127.0.0.1';
    localhostClient.port = 5432;
    localhostClient.user = 'postgres';
    await expectReject(
      '1.6d runMigrations() rejects localhost/loopback client host',
      () => runMigrations(localhostClient, MIGRATIONS_DIR),
      '[DATABASE TARGET REJECTION]'
    );

    assert(
      prodClient.queries.length === 0 &&
        prodPoolerClient.queries.length === 0 &&
        mismatchedClient.queries.length === 0 &&
        localhostClient.queries.length === 0,
      '1.6e Zero queries issued to rejected client targets'
    );
  });

  // -------------------------------------------------------------------------
  // 2. Complete migration ledger verification (H-01)
  // -------------------------------------------------------------------------
  console.log('\n--- Section 2: Migration Ledger Verification (Pure Functional + Mock DB) ---');

  const l1 = makeLocal('001', '001_initial.sql');
  const l2 = makeLocal('002', '002_outbox.sql');
  const l3 = makeLocal('003', '003_overdue.sql');

  // 2.1 Clean match
  {
    const res = verifyMigrationLedgerState(
      [l1, l2, l3],
      [
        makeRemote('001', l1.file, l1.checksum),
        makeRemote('002', l2.file, l2.checksum),
        makeRemote('003', l3.file, l3.checksum),
      ],
      { schemaMigrationsExists: true }
    );
    assert(
      res.blockingErrors.length === 0 && res.warnings.length === 0 && res.matchedVersions.join(',') === '001,002,003',
      '2.1 Clean ledger matches all versions with 0 errors and 0 warnings'
    );
  }

  // 2.2 Normal unapplied tail (warning in audit, pending in write)
  {
    const res = verifyMigrationLedgerState(
      [l1, l2, l3],
      [makeRemote('001', l1.file, l1.checksum)],
      { schemaMigrationsExists: true }
    );
    assert(
      res.blockingErrors.length === 0 &&
        res.warnings.length === 2 &&
        res.warnings.every(w => w.code === 'MISSING_REMOTE_RECORD' && w.severity === 'warning') &&
        res.pendingLocalFiles.map(f => f.version).join(',') === '002,003',
      '2.2 Normal unapplied tail produces warnings (not errors) and queues pending files in order'
    );
  }

  // 2.3 Out-of-order missing historical migration (blocking error)
  {
    const res = verifyMigrationLedgerState(
      [l1, l2, l3],
      [
        makeRemote('001', l1.file, l1.checksum),
        makeRemote('003', l3.file, l3.checksum),
      ],
      { schemaMigrationsExists: true }
    );
    assert(
      res.blockingErrors.length === 1 &&
        res.blockingErrors[0].code === 'MISSING_REMOTE_RECORD' &&
        res.blockingErrors[0].version === '002' &&
        res.pendingLocalFiles.length === 0,
      '2.3 Out-of-order missing historical migration (002 absent while 003 applied) is a blocking error'
    );
  }

  // 2.4 Filename mismatch for same version
  {
    const res = verifyMigrationLedgerState(
      [l1, l2],
      [
        makeRemote('001', '001_renamed_schema.sql', l1.checksum),
        makeRemote('002', l2.file, l2.checksum),
      ],
      { schemaMigrationsExists: true }
    );
    assert(
      res.blockingErrors.length === 1 &&
        res.blockingErrors[0].code === 'FILENAME_MISMATCH' &&
        res.comparisons.find(c => c.version === '001')?.status === 'FILENAME_MISMATCH',
      '2.4 Filename mismatch for same version classified as blocking FILENAME_MISMATCH'
    );
  }

  // 2.5 Orphaned / unexpected remote ledger entry
  {
    const res = verifyMigrationLedgerState(
      [l1],
      [
        makeRemote('001', l1.file, l1.checksum),
        makeRemote('099', '099_mystery_hotfix.sql', 'a'.repeat(64)),
      ],
      { schemaMigrationsExists: true }
    );
    assert(
      res.blockingErrors.some(e => e.code === 'ORPHANED_REMOTE_LEDGER_ENTRY' && e.version === '099') &&
        res.comparisons.some(c => c.version === '099' && c.status === 'ORPHANED_REMOTE_ENTRY'),
      '2.5 Orphaned remote ledger entry (099) detected as blocking ORPHANED_REMOTE_LEDGER_ENTRY'
    );
  }

  // 2.6 Duplicate local versions (both exact 001/001 and canonical 001/1)
  {
    const dupExact = verifyMigrationLedgerState(
      [makeLocal('001', '001_a.sql'), makeLocal('001', '001_b.sql')],
      [],
      { schemaMigrationsExists: false }
    );
    const dupCanonical = verifyMigrationLedgerState(
      [makeLocal('001', '001_a.sql'), makeLocal('1', '1_b.sql')],
      [],
      { schemaMigrationsExists: false }
    );
    assert(
      dupExact.blockingErrors.some(e => e.code === 'DUPLICATE_LOCAL_VERSION') &&
        dupCanonical.blockingErrors.some(e => e.code === 'DUPLICATE_LOCAL_VERSION'),
      '2.6 Duplicate local versions (001/001 and 001/1) detected as DUPLICATE_LOCAL_VERSION'
    );
  }

  // 2.7 Duplicate local filename
  {
    const dupFile = verifyMigrationLedgerState(
      [makeLocal('001', '001_same.sql'), makeLocal('001', '001_SAME.sql')],
      [],
      { schemaMigrationsExists: false }
    );
    assert(
      dupFile.blockingErrors.some(e => e.code === 'DUPLICATE_LOCAL_FILENAME'),
      '2.7 Duplicate local filename (case-insensitive) detected as DUPLICATE_LOCAL_FILENAME'
    );
  }

  // 2.8 Duplicate remote version and duplicate remote filename
  {
    const dupRemoteVer = verifyMigrationLedgerState(
      [l1],
      [makeRemote('001', '001_initial.sql', l1.checksum), makeRemote('1', '1_initial_dup.sql', l1.checksum)],
      { schemaMigrationsExists: true }
    );
    const dupRemoteFile = verifyMigrationLedgerState(
      [l1],
      [makeRemote('001', '001_initial.sql', l1.checksum), makeRemote('001', '001_INITIAL.sql', l1.checksum)],
      { schemaMigrationsExists: true }
    );
    assert(
      dupRemoteVer.blockingErrors.some(e => e.code === 'DUPLICATE_REMOTE_VERSION') &&
        dupRemoteFile.blockingErrors.some(e => e.code === 'DUPLICATE_REMOTE_FILENAME'),
      '2.8 Duplicate remote version and duplicate remote filename both detected'
    );
  }

  // 2.9 Invalid / malformed local and remote versions & filenames
  {
    const badLocal = verifyMigrationLedgerState(
      [
        { version: '', file: 'unversioned.sql', checksum: sha256('x'), content: 'x' },
        { version: '001', file: '001.sql', checksum: sha256('y'), content: 'y' },
        { version: '002', file: '001_mismatch.sql', checksum: sha256('z'), content: 'z' },
      ],
      [],
      { schemaMigrationsExists: false }
    );
    const badRemote = verifyMigrationLedgerState(
      [l1],
      [
        makeRemote('abc', 'abc_bad.sql', l1.checksum),
        makeRemote('002', '../evil.sql', l1.checksum),
        makeRemote('003', '004_prefix_mismatch.sql', l1.checksum),
      ],
      { schemaMigrationsExists: true }
    );
    assert(
      badLocal.blockingErrors.filter(e => e.code === 'INVALID_LOCAL_FILENAME').length === 2 &&
        badLocal.blockingErrors.some(e => e.code === 'INVALID_LOCAL_VERSION') &&
        badRemote.blockingErrors.some(e => e.code === 'INVALID_REMOTE_VERSION') &&
        badRemote.blockingErrors.filter(e => e.code === 'INVALID_REMOTE_NAME').length === 2,
      '2.9 Invalid local/remote versions, malformed filenames, traversal, and prefix mismatches rejected'
    );
  }

  // 2.10 Checksum invalid / mismatch classification
  {
    const res = verifyMigrationLedgerState(
      [l1, l2, l3],
      [
        makeRemote('001', l1.file, ''),
        makeRemote('002', l2.file, 'not-a-sha256'),
        makeRemote('003', l3.file, 'b'.repeat(64)),
      ],
      { schemaMigrationsExists: true }
    );
    assert(
      res.blockingErrors.filter(e => e.code === 'CHECKSUM_INVALID').length === 2 &&
        res.blockingErrors.filter(e => e.code === 'CHECKSUM_MISMATCH').length === 1,
      '2.10 Missing, malformed, and mismatched checksums classified accurately'
    );
  }

  // 2.11 Mock DB end-to-end: runMigrations aborts before ANY DDL on filename mismatch, orphan row, or invalid local filename; never deletes remote rows
  const tmpDirs: string[] = [];
  const mkTmpDir = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meditrack-514-'));
    tmpDirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, 'utf-8');
    }
    return dir;
  };

  try {
    await withEnv({}, async () => {
      const dir = mkTmpDir({ '001_init.sql': 'SELECT 1;\n', '002_next.sql': 'SELECT 2;\n' });
      const sum1 = sha256('SELECT 1;\n');

      // Orphan remote row aborts write mode without DELETE/UPDATE or BEGIN
      const orphanClient = new MockRunnerPgClient();
      orphanClient.ledgerRows = [
        makeRemote('001', '001_init.sql', sum1),
        makeRemote('099', '099_unknown.sql', 'c'.repeat(64)),
      ];
      await expectReject('2.11a runMigrations aborts on orphaned remote ledger row', () => runMigrations(orphanClient, dir), 'Orphaned remote ledger entry');
      const didMutateOrphan = orphanClient.queries.some(q => /\b(BEGIN|DELETE|UPDATE|INSERT)\b/i.test(q.sql.replace(/BEGIN;[\s\S]*COMMIT;/i, '')));
      assert(!didMutateOrphan && orphanClient.ledgerRows.length === 2, '2.11b Orphaned ledger row was NOT deleted or altered and no migration BEGIN ran');

      // Filename mismatch aborts write mode before BEGIN
      const renameClient = new MockRunnerPgClient();
      renameClient.ledgerRows = [makeRemote('001', '001_other_name.sql', sum1)];
      await expectReject('2.11c runMigrations aborts on ledger filename mismatch', () => runMigrations(renameClient, dir), 'Filename mismatch');
      assert(!renameClient.queries.some(q => q.sql.trim() === 'BEGIN'), '2.11d Filename mismatch issued zero migration transactions');

      // Duplicate local version on disk aborts write mode before BEGIN
      const dupLocalDir = mkTmpDir({ '001_a.sql': 'SELECT 1;\n', '001_b.sql': 'SELECT 2;\n' });
      const dupClient = new MockRunnerPgClient();
      await expectReject('2.11e runMigrations aborts on duplicate local version files', () => runMigrations(dupClient, dupLocalDir), 'Duplicate local migration version');
      assert(!dupClient.queries.some(q => q.sql.trim() === 'BEGIN'), '2.11f Duplicate local version issued zero migration transactions');

      // Invalid local filename on disk aborts write mode before BEGIN
      const badNameDir = mkTmpDir({ 'bad_filename.sql': 'SELECT 1;\n' });
      const badNameClient = new MockRunnerPgClient();
      await expectReject('2.11g runMigrations aborts on invalid local migration filename', () => runMigrations(badNameClient, badNameDir), 'Invalid local migration filename');

      // Audit reports blockingErrors vs warnings separately and executes zero mutating SQL
      const auditClient = new MockRunnerPgClient();
      auditClient.ledgerRows = [
        makeRemote('001', '001_init.sql', sum1),
        makeRemote('099', '099_extra.sql', 'd'.repeat(64)),
      ];
      const auditReport = await auditRemoteMigrationsPg(auditClient, dir);
      assert(
        auditReport.blockingErrors.some(e => e.code === 'ORPHANED_REMOTE_LEDGER_ENTRY') &&
          auditReport.blockingErrors.some(e => e.code === 'MISSING_REMOTE_RECORD' && e.version === '002') &&
          !auditClient.queries.some(q => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(q.sql)),
        '2.11h auditRemoteMigrationsPg reports orphaned row + gap as blockingErrors with zero mutations'
      );
    });

    // -----------------------------------------------------------------------
    // 3. Advisory lock consistency, mutual exclusion & pooler safety (H-02)
    // -----------------------------------------------------------------------
    console.log('\n--- Section 3: Advisory Lock Consistency & Pooler Session-Affinity (Mock + Unit) ---');

    assert(
      MIGRATION_ADVISORY_LOCK_KEY1 === MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1 &&
        BASELINE_ADVISORY_LOCK_KEY1 === MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1 &&
        MIGRATION_ADVISORY_LOCK_KEY2 === MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2 &&
        BASELINE_ADVISORY_LOCK_KEY2 === MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2,
      '3.1 migrate.ts and baselineRepair.ts share the exact canonical advisory lock key pair from config/database.ts'
    );

    await withEnv({}, async () => {
      const sharedLock = new MockSharedAdvisoryLock();
      const dir = mkTmpDir({ '001_ok.sql': 'SELECT 1;\n' });

      // Simulate migrate holding the lock -> baselineRepair contends on SAME key
      const migClient = new MockRunnerPgClient('migrate-holder', sharedLock);
      const acquired = await acquireMigrationAdvisoryLock(migClient);
      assert(acquired === true, '3.2a Migration runner acquired shared advisory lock');

      const brClient = new MockRunnerPgClient('baseline-contender', sharedLock);
      await expectReject(
        '3.2b Baseline repair contends on the exact same advisory lock key while migration runner holds it',
        () => executeBaselineRepair(brClient, { migrationsDir: MIGRATIONS_DIR, confirmExecute: true }),
        `MOCK_WAIT_ON_SHARED_LOCK:${MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1}:${MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2}`
      );
      await releaseMigrationAdvisoryLock(migClient);

      // Simulate baselineRepair holding the lock -> migrate fails closed with [MIGRATION LOCK BUSY]
      assert(
        sharedLock.tryAcquire('baseline-holder', BASELINE_ADVISORY_LOCK_KEY1, BASELINE_ADVISORY_LOCK_KEY2),
        '3.2c Simulated baseline repair acquired shared advisory lock'
      );
      const busyMigClient = new MockRunnerPgClient('migrate-contender', sharedLock);
      await expectReject(
        '3.2d Migration runner fails closed with [MIGRATION LOCK BUSY] while baseline repair holds shared lock',
        () => runMigrations(busyMigClient, dir),
        '[MIGRATION LOCK BUSY]'
      );
      sharedLock.release('baseline-holder', BASELINE_ADVISORY_LOCK_KEY1, BASELINE_ADVISORY_LOCK_KEY2);

      // Lock release on failure (even when auth env flips mid-run) & original error preserved when rollback/unlock fail
      const failClient = new MockRunnerPgClient('fail-unlock-test', sharedLock);
      failClient.failSqlContains = 'BOOM';
      failClient.failOnRollback = true;
      failClient.failOnUnlock = true;
      failClient.revokeAuthMidRun = true;
      const failDir = mkTmpDir({ '001_boom.sql': 'SELECT BOOM;\n' });
      const err = await expectReject(
        '3.3a Primary migration error is preserved when both ROLLBACK and pg_advisory_unlock fail',
        () => runMigrations(failClient, failDir),
        'simulated primary migration DDL failure'
      );
      assert(
        Boolean(
          err &&
            !err.message.includes('simulated rollback') &&
            !err.message.includes('simulated unlock') &&
            failClient.queries.some(q => q.sql.includes('pg_advisory_unlock')) &&
            failClient.queries.some(q => q.sql.trim() === 'ROLLBACK')
        ),
        '3.3b Both ROLLBACK and pg_advisory_unlock were attempted without masking the original error'
      );
      // Restore env for next check
      process.env.TEST_EXECUTION_AUTHORIZED = 'true';

      // pg_advisory_unlock returning false logs warning without throwing/masking
      const falseUnlockClient = new MockRunnerPgClient();
      falseUnlockClient.returnFalseOnUnlock = true;
      const okSummary = await runMigrations(falseUnlockClient, dir);
      assert(okSummary.applied === 1, '3.3c False pg_advisory_unlock return logs warning without hiding completed summary');
    });

    // Session affinity / transaction pooler rejections (no fallback to direct host)
    await withEnv({}, async () => {
      const rejectUrls = [
        [`3.4a Port 6543 on shared pooler rejected`, `postgresql://postgres.${STAGING_REF}:pass@${POOLER_HOST}:6543/postgres`],
        [`3.4b Port 6543 on dedicated pooler rejected`, `postgresql://postgres:pass@${STAGING_REF}.pooler.supabase.com:6543/postgres`],
        [`3.4c Non-5432 port (6544) on pooler host rejected`, `postgresql://postgres.${STAGING_REF}:pass@${POOLER_HOST}:6544/postgres`],
        [`3.4d pgbouncer=true query parameter rejected`, `postgresql://postgres.${STAGING_REF}:pass@${POOLER_HOST}:5432/postgres?pgbouncer=true`],
        [`3.4e pool_mode=transaction query parameter rejected`, `postgresql://postgres.${STAGING_REF}:pass@${POOLER_HOST}:5432/postgres?pool_mode=transaction`],
      ];
      for (const [label, url] of rejectUrls) {
        const err = await expectReject(
          label,
          () => resolveDatabaseConfig({ connectionString: url, approvedProjectRef: STAGING_REF, requireSessionAffinity: true }),
          '[SESSION AFFINITY REJECTION]'
        );
        if (err && err.message.includes(`db.${STAGING_REF}.supabase.co`)) {
          fail(`${label} (no fallback check)`, 'error implied direct connection fallback');
        }
      }

      // DB_POOL_MODE=transaction rejected
      await withEnv({ DB_POOL_MODE: 'transaction' }, async () => {
        await expectReject(
          '3.4f DB_POOL_MODE=transaction rejected for session-affinity operations',
          () => assertSessionAffinityConnection({ host: POOLER_HOST, port: 5432 }, 'test lock'),
          '[SESSION AFFINITY REJECTION]'
        );
      });

      // Valid Session Pooler port 5432 passes
      const validCfg = resolveDatabaseConfig({
        connectionString: `postgresql://postgres.${STAGING_REF}:pass@${POOLER_HOST}:5432/postgres`,
        approvedProjectRef: STAGING_REF,
        requireSessionAffinity: true,
      });
      assert(validCfg.port === 5432 && validCfg.host === POOLER_HOST, '3.4g Session Pooler port 5432 passes session-affinity validation');

      // Direct client mock on port 6543 passed to runMigrations / acquireMigrationAdvisoryLock / ensureSchemaMigrationsTable rejected
      const pooler6543Client = new MockRunnerPgClient();
      pooler6543Client.host = POOLER_HOST;
      pooler6543Client.port = 6543;
      pooler6543Client.user = `postgres.${STAGING_REF}`;
      await expectReject('3.5a runMigrations() rejects transaction-pooler client (port 6543)', () => runMigrations(pooler6543Client, MIGRATIONS_DIR), '[SESSION AFFINITY REJECTION]');
      await expectReject('3.5b acquireMigrationAdvisoryLock() rejects transaction-pooler client (port 6543)', () => acquireMigrationAdvisoryLock(pooler6543Client), '[SESSION AFFINITY REJECTION]');
      await expectReject('3.5c ensureSchemaMigrationsTable() rejects transaction-pooler client (port 6543)', () => ensureSchemaMigrationsTable(pooler6543Client), '[SESSION AFFINITY REJECTION]');
      assert(pooler6543Client.queries.length === 0, '3.5d Zero SQL queries sent over rejected port 6543 client');

      // staging-preflight rejects transaction pooler URL (S8)
      const pfReport = verifyStagingIdentity({
        nodeEnv: 'development',
        supabaseUrl: `https://${STAGING_REF}.supabase.co`,
        approvedTestProjectRef: STAGING_REF,
        productionProjectRef: PRODUCTION_REF,
        databaseUrl: `postgresql://postgres.${STAGING_REF}:offline-pass@${POOLER_HOST}:6543/postgres`,
      });
      const s8 = pfReport.checks.find(c => c.id === 'S8');
      assert(
        !pfReport.ok && Boolean(s8 && !s8.ok && s8.detail.includes('[SESSION AFFINITY REJECTION]')),
        '3.6 staging-preflight blocks Transaction Pooler port 6543 in check S8'
      );
    });
  } finally {
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }

  console.log('\n========================================================================');
  console.log(` OFFLINE PHASE 5.1.4 RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log(' CLASSIFICATION: Pure functional + mock-based offline checks only.');
  console.log(' LIMITATION: Zero database connections; real PostgreSQL locking, DDL,');
  console.log(' RLS, and Supabase pooler routing were NOT verified.');
  console.log('========================================================================');
  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal Phase 5.1.4 offline test error:', err);
  process.exit(1);
});
