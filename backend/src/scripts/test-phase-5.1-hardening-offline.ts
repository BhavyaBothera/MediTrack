/**
 * MediTrack Phase 5.1 — Migration Runner Security Hardening offline suite.
 *
 * Verifies, without any database connection:
 *   1. The migration ledger is created and protected in ONE atomic statement.
 *   2. anon / authenticated / PUBLIC lose ledger privileges; RLS is enabled
 *      with zero policies; the owner can still use the ledger.
 *   3. The runner takes a SESSION-level advisory lock before the ledger DDL,
 *      releases it after the run, and fails closed when another runner holds it.
 *   4. The lock cannot be released by the per-migration COMMIT calls.
 *   5. Migration 007 pins search_path on public.is_caretaker_for_patient and
 *      restricts EXECUTE without changing the function body.
 *   6. Migrations 001-006 are byte-for-byte unchanged, 007 is recorded, and the
 *      duplicate idempotency index was NOT dropped.
 *
 * LIMITATION: offline assertions prove SQL text and runner logic only. They do
 * NOT prove live PostgreSQL grants, RLS enforcement, or BYPASSRLS behavior.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import {
  MIGRATION_ADVISORY_LOCK_KEY1,
  MIGRATION_ADVISORY_LOCK_KEY2,
  SCHEMA_MIGRATIONS_LEDGER_DDL,
  ensureSchemaMigrationsTable,
  runMigrations,
} from './migrate';
import { EXPECTED_MIGRATION_006 } from './baselineSchemaManifest';
import { HISTORICAL_BASELINE_MIGRATIONS } from './baselineRepair';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const MIGRATION_007_FILE = '007_security_definer_hardening.sql';
const MIGRATION_007_SHA256 = '6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d';

let passed = 0;
let failed = 0;

function pass(label: string): void {
  console.log(`[PASS] ${label}`);
  passed++;
}

function fail(label: string, detail: string): void {
  console.error(`[FAIL] ${label} -> ${detail}`);
  failed++;
}

function assert(condition: boolean, label: string, detail = ''): void {
  if (condition) pass(label);
  else fail(label, detail || 'assertion failed');
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '').trim();
}

function extractFunctionBody(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+(?:public\\.)?${fnName}\\b[\\s\\S]*?\\$\\$([\\s\\S]*?)\\$\\$`,
    'i'
  );
  const m = sql.match(re);
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim();
}

/** In-memory stand-in for the migration runner's PostgreSQL client. */
class MockPgClient {
  public queries: Array<{ sql: string; params?: any[] }> = [];
  public ledger = new Map<string, Record<string, string>>();
  public anotherRunnerHoldsLock = false;

  async query(sql: string, params?: any[]): Promise<any> {
    this.queries.push({ sql, params });
    const upper = sql.trim().toUpperCase();

    if (upper.startsWith('SELECT PG_TRY_ADVISORY_LOCK')) {
      return { rowCount: 1, rows: [{ acquired: !this.anotherRunnerHoldsLock }] };
    }
    if (upper.startsWith('SELECT PG_ADVISORY_UNLOCK')) {
      return { rowCount: 1, rows: [{ pg_advisory_unlock: true }] };
    }
    if (upper.startsWith('BEGIN') || upper.startsWith('COMMIT') || upper.startsWith('ROLLBACK')) {
      return { rowCount: 0, rows: [] };
    }
    if (upper.includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')) {
      return { rowCount: 0, rows: [] };
    }
    if (upper.startsWith('SELECT VERSION, NAME, CHECKSUM, APPLIED_AT FROM PUBLIC.SCHEMA_MIGRATIONS')) {
      return { rowCount: this.ledger.size, rows: Array.from(this.ledger.values()) };
    }
    if (upper.startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')) {
      const [version, name, checksum] = params || [];
      this.ledger.set(String(version), {
        version: String(version),
        name: String(name),
        checksum: String(checksum),
        applied_at: new Date().toISOString(),
      });
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes('FAIL_ME')) {
      throw new Error('simulated migration failure');
    }
    return { rowCount: 0, rows: [] };
  }
}

const STAGING_TEST_REF = 'offline-staging-project-ref';
const MANAGED_ENV_KEYS = [
  'NODE_ENV',
  'TEST_EXECUTION_AUTHORIZED',
  'APPROVED_TEST_PROJECT_REF',
  'PRODUCTION_PROJECT_REF',
  'SUPABASE_URL',
  'SUPABASE_PROJECT_REF',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SECRET_KEY',
  'MEDITRACK_READ_ONLY_AUDIT',
  'DB_POOL_MODE',
  'PGPOOLMODE',
  'DB_PGBOUNCER',
  'DATABASE_URL',
];

async function withStagingEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.NODE_ENV = 'development';
  process.env.TEST_EXECUTION_AUTHORIZED = 'true';
  process.env.APPROVED_TEST_PROJECT_REF = STAGING_TEST_REF;
  process.env.SUPABASE_URL = `https://${STAGING_TEST_REF}.supabase.co`;
  try {
    return await fn();
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      const old = saved.get(key);
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  }
}

async function main(): Promise<void> {
  console.log('========================================================================');
  console.log(' MEDITRACK – PHASE 5.1 MIGRATION RUNNER SECURITY HARDENING (OFFLINE)');
  console.log(' [OFFLINE ONLY: no database connection, no migration execution]');
  console.log('========================================================================\n');

  // 1. Ledger DDL is atomic and protects the ledger.
  {
    const ddl = SCHEMA_MIGRATIONS_LEDGER_DDL;
    assert(/^\s*BEGIN;/m.test(ddl), 'ledger DDL opens an explicit transaction');
    assert(/COMMIT;\s*$/.test(ddl.trim()), 'ledger DDL commits the transaction');
    assert(
      /CREATE TABLE IF NOT EXISTS public\.schema_migrations/.test(ddl),
      'ledger DDL creates the ledger idempotently'
    );
    assert(
      /REVOKE ALL ON TABLE public\.schema_migrations FROM PUBLIC;/.test(ddl),
      'ledger DDL revokes ALL from PUBLIC'
    );
    assert(
      /REVOKE ALL ON TABLE public\.schema_migrations FROM anon/.test(ddl),
      'ledger DDL revokes ALL from anon (role-guarded)'
    );
    assert(
      /REVOKE ALL ON TABLE public\.schema_migrations FROM authenticated/.test(ddl),
      'ledger DDL revokes ALL from authenticated (role-guarded)'
    );
    assert(
      /ALTER TABLE public\.schema_migrations ENABLE ROW LEVEL SECURITY;/.test(ddl),
      'ledger DDL enables RLS with no policies'
    );
    assert(!/CREATE\s+POLICY/i.test(ddl), 'ledger DDL adds no policy (default deny)');
    assert(!/GRANT\s+/i.test(ddl), 'ledger DDL grants no privilege to anon/authenticated');
    assert(
      /pg_catalog\.pg_roles/.test(ddl),
      'role-specific revokes are guarded by pg_catalog.pg_roles (plain PostgreSQL safe)'
    );
  }

  // 2. The runner sends the ledger DDL as exactly one query.
  await withStagingEnv(async () => {
    const client = new MockPgClient();
    await ensureSchemaMigrationsTable(client);
    assert(client.queries.length === 1, 'ledger bootstrap is sent as one query', JSON.stringify(client.queries));
    assert(
      client.queries[0].sql.includes('CREATE TABLE IF NOT EXISTS public.schema_migrations') &&
        client.queries[0].sql.includes('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC') &&
        client.queries[0].sql.includes('ENABLE ROW LEVEL SECURITY'),
      'the single query contains create + revoke + RLS (no exposed interval)'
    );
  });

  // 3. Lock ordering and session-level semantics across a full run.
  await withStagingEnv(async () => {
    const client = new MockPgClient();
    const summary = await runMigrations(client, MIGRATIONS_DIR);
    const lockIdx = client.queries.findIndex(q => /SELECT PG_TRY_ADVISORY_LOCK/.test(q.sql.toUpperCase()));
    const ledgerIdx = client.queries.findIndex(q =>
      q.sql.toUpperCase().includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')
    );
    const firstInsertIdx = client.queries.findIndex(q =>
      q.sql.toUpperCase().startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')
    );
    const unlockIdx = client.queries.findIndex(q => /SELECT PG_ADVISORY_UNLOCK/.test(q.sql.toUpperCase()));

    assert(lockIdx === 0, 'advisory lock is acquired before any other query', `index=${lockIdx}`);
    assert(lockIdx < ledgerIdx, 'advisory lock is acquired before ledger bootstrap');
    assert(ledgerIdx < firstInsertIdx, 'ledger is bootstrapped before the first ledger write');
    assert(unlockIdx > firstInsertIdx, 'advisory lock is released after all ledger writes');
    assert(
      client.queries[lockIdx].params?.[0] === MIGRATION_ADVISORY_LOCK_KEY1 &&
        client.queries[lockIdx].params?.[1] === MIGRATION_ADVISORY_LOCK_KEY2,
      'runner uses the documented lock key pair'
    );
    assert(
      client.queries[unlockIdx].params?.[0] === MIGRATION_ADVISORY_LOCK_KEY1 &&
        client.queries[unlockIdx].params?.[1] === MIGRATION_ADVISORY_LOCK_KEY2,
      'runner releases the same lock key pair'
    );
    assert(
      !client.queries.some(q => q.sql.includes('pg_advisory_xact_lock')),
      'runner never uses pg_advisory_xact_lock (would release on per-migration COMMIT)'
    );
    assert(
      summary.applied === fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).length,
      'all migrations are applied while the lock is held',
      JSON.stringify(summary)
    );
    const commitIdx = client.queries.findIndex(q => q.sql.trim().toUpperCase() === 'COMMIT');
    assert(
      commitIdx > lockIdx && commitIdx < unlockIdx,
      'per-migration COMMIT happens while the session lock is still held'
    );
  });

  // 4. Busy lock fails closed.
  await withStagingEnv(async () => {
    const client = new MockPgClient();
    client.anotherRunnerHoldsLock = true;
    let message = '';
    try {
      await runMigrations(client, MIGRATIONS_DIR);
    } catch (err: any) {
      message = err?.message || String(err);
    }
    assert(message.includes('[MIGRATION LOCK BUSY]'), 'busy lock aborts the run with [MIGRATION LOCK BUSY]', message);
    assert(
      !client.queries.some(q => q.sql.toUpperCase().includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')),
      'busy lock aborts before ledger bootstrap'
    );
    assert(
      !client.queries.some(q => q.sql.toUpperCase().startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')),
      'busy lock aborts before any ledger write'
    );
    assert(client.ledger.size === 0, 'busy lock applies no migration');
  });

  // 5. Lock is released even when a migration fails.
  await withStagingEnv(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meditrack-5.1-'));
    fs.writeFileSync(path.join(tmpDir, '001_fail_me.sql'), 'FAIL_ME;\n');
    const client = new MockPgClient();
    let message = '';
    try {
      await runMigrations(client, tmpDir);
    } catch (err: any) {
      message = err?.message || String(err);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    assert(message.includes('simulated migration failure'), 'failing migration surfaces its error', message);
    assert(
      client.queries.some(q => /SELECT PG_ADVISORY_UNLOCK/.test(q.sql.toUpperCase())),
      'advisory lock is released after a failed migration (finally path)'
    );
    assert(
      client.queries.some(q => q.sql.trim().toUpperCase() === 'ROLLBACK'),
      'failed migration still rolls back its own transaction'
    );
  });

  // 6. Migration 007 search_path and grant hardening.
  {
    const file007 = path.join(MIGRATIONS_DIR, MIGRATION_007_FILE);
    assert(fs.existsSync(file007), '007 migration file exists', file007);
    const raw = fs.readFileSync(file007, 'utf-8');
    const executable = stripSqlComments(raw);

    assert(/SECURITY DEFINER/i.test(executable), '007 keeps SECURITY DEFINER');
    assert(
      /SET\s+search_path\s*=\s*public,\s*pg_temp/i.test(executable),
      '007 pins search_path = public, pg_temp'
    );
    assert(
      /REVOKE ALL ON FUNCTION public\.is_caretaker_for_patient\(UUID, UUID\) FROM PUBLIC;/.test(
        executable
      ),
      '007 revokes PUBLIC EXECUTE'
    );
    assert(
      /GRANT EXECUTE ON FUNCTION public\.is_caretaker_for_patient\(UUID, UUID\) TO authenticated/.test(
        executable
      ),
      '007 keeps EXECUTE for authenticated (RLS policies need it)'
    );
    assert(
      /GRANT EXECUTE ON FUNCTION public\.is_caretaker_for_patient\(UUID, UUID\) TO anon/.test(
        executable
      ),
      '007 keeps EXECUTE for anon so RLS policy evaluation does not error'
    );
    assert(!/DROP\s+/i.test(executable), '007 drops nothing');
    assert(
      !/ALTER\s+TABLE/i.test(executable),
      '007 changes no table, index or RLS policy'
    );

    // Phase 5.1.1: 007 now adds identity guards, so the body intentionally
    // differs from 001. 001 stays immutable; parity uses the 007 definition.
    const sql001 = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf-8');
    assert(
      extractFunctionBody(sql001, 'is_caretaker_for_patient') !==
        extractFunctionBody(raw, 'is_caretaker_for_patient') &&
        extractFunctionBody(raw, 'is_caretaker_for_patient').length > 0,
      '007 redefines the function body (identity guards added, signature unchanged)'
    );
  }

  // 7. Checksum integrity for 001-007.
  {
    for (const spec of HISTORICAL_BASELINE_MIGRATIONS) {
      const actual = sha256File(path.join(MIGRATIONS_DIR, spec.file));
      assert(
        actual === spec.expectedSha256,
        `historical ${spec.version} checksum unchanged`,
        `actual=${actual}, expected=${spec.expectedSha256}`
      );
    }
    const actual006 = sha256File(path.join(MIGRATIONS_DIR, EXPECTED_MIGRATION_006.file));
    assert(actual006 === EXPECTED_MIGRATION_006.sha256, '006 checksum unchanged');

    const actual007 = sha256File(path.join(MIGRATIONS_DIR, MIGRATION_007_FILE));
    assert(/^[0-9a-f]{64}$/.test(actual007), '007 checksum is 64-char hex');
    assert(
      actual007 === MIGRATION_007_SHA256,
      '007 checksum equals the recorded Phase 5.1 baseline',
      `actual=${actual007}, expected=${MIGRATION_007_SHA256}`
    );
  }

  // 8. Redundant idempotency index is NOT dropped silently.
  {
    const sql001 = fs.readFileSync(path.join(MIGRATIONS_DIR, '001_initial_schema.sql'), 'utf-8');
    const sql002 = fs.readFileSync(path.join(MIGRATIONS_DIR, '002_outbox_idempotency.sql'), 'utf-8');
    assert(
      /idempotency_key TEXT UNIQUE/.test(sql001) &&
        /CREATE UNIQUE INDEX IF NOT EXISTS idx_deliv_logs_idempotency/.test(sql001),
      '001 still creates the duplicate unique index pair (unchanged)'
    );
    assert(
      /ADD COLUMN IF NOT EXISTS idempotency_key TEXT UNIQUE/.test(sql002),
      '002 remains an unmodified no-op statement'
    );
    assert(
      !fs
        .readdirSync(MIGRATIONS_DIR)
        .filter(f => f.endsWith('.sql'))
        .some(f => /DROP\s+INDEX/i.test(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf-8'))),
      'no migration drops an index (safe plan only, no silent change)'
    );
  }

  console.log('\n========================================================================');
  console.log(` OFFLINE PHASE 5.1 RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log(' LIMITATION: SQL text, runner ordering and checksums only.');
  console.log(' Live ledger grants, RLS enforcement and advisory-lock contention were NOT verified.');
  console.log('========================================================================');
  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal Phase 5.1 offline test error:', err);
  process.exit(1);
});
