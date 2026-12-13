/**
 * MediTrack Phase 4.9 — Migration 006 RLS gap-correction offline suite.
 *
 * Verifies, without any database connection:
 *   - Migration 006 contains exactly one idempotent RLS-enable statement and
 *     adds no policies, grants or role access.
 *   - Migration 001-005 remain byte-for-byte immutable.
 *   - The 006 SHA-256 checksum is stable and recorded by the migration runner.
 *   - The runner orders 006 last and safely skips it on rerun.
 *   - The schema manifest expects RLS enabled on all 17 tables with default-deny
 *     (zero policies) on overdue_alert_dispatches.
 *   - Baseline ledger repair never treats 006 as applied.
 *   - The backend access path remains service_role-only and production identity
 *     guards still reject the production project.
 *
 * LIMITATION: offline assertions prove SQL text and manifest intent only. They
 * do NOT prove live PostgreSQL RLS behavior, live grants, or BYPASSRLS.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  EXPECTED_DEFAULT_DENY_TABLES,
  EXPECTED_MIGRATION_006,
  EXPECTED_RLS_ENABLED_TABLES,
  EXPECTED_RLS_POLICIES,
} from './baselineSchemaManifest';
import {
  EXPECTED_ALL_TABLES,
  HISTORICAL_BASELINE_MIGRATIONS,
  buildBaselineRepairSqlPlan,
} from './baselineRepair';
import { assertNonDestructiveSql, runMigrations } from './migrate';
import {
  KNOWN_PRODUCTION_PROJECT_REFS,
  assertSafeExecutionEnvironment,
} from '../utils/environmentGuard';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');
const STAGING_REF = 'offline-staging-project-ref';
const PRODUCTION_REF = 'zadepztpubocvhjivlvj';

const MANAGED_KEYS = [
  'NODE_ENV',
  'TEST_EXECUTION_AUTHORIZED',
  'APPROVED_TEST_PROJECT_REF',
  'BASELINE_REPAIR_PROJECT_REF',
  'PRODUCTION_PROJECT_REF',
  'SUPABASE_URL',
  'SUPABASE_PROJECT_REF',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
];

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  TEST_EXECUTION_AUTHORIZED: 'true',
  APPROVED_TEST_PROJECT_REF: STAGING_REF,
  SUPABASE_URL: `https://${STAGING_REF}.supabase.co`,
  SUPABASE_PROJECT_REF: STAGING_REF,
};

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

async function runCase(label: string, fn: () => Promise<void> | void): Promise<void> {
  const before = failed;
  try {
    await fn();
  } catch (err: any) {
    fail(label, `unexpected error: ${err?.message || String(err)}`);
  }
  if (failed === before) pass(label);
}

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of MANAGED_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  const merged = { ...BASE_ENV, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of MANAGED_KEYS) {
      const oldValue = saved.get(key);
      if (oldValue === undefined) delete process.env[key];
      else process.env[key] = oldValue;
    }
  }
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '').trim();
}

function readSource(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf-8');
}

/**
 * Minimal in-memory PostgreSQL stand-in for the migration runner. It records
 * ledger rows and query order; it executes no SQL.
 */
class MigrationRunnerMockPgClient {
  public queries: Array<{ sql: string; params?: any[] }> = [];
  public ledger = new Map<
    string,
    { version: string; name: string; checksum: string; applied_at: string }
  >();

  async query(sql: string, params?: any[]): Promise<any> {
    this.queries.push({ sql, params });
    const upper = sql.trim().toUpperCase();

    if (upper.startsWith('SELECT PG_TRY_ADVISORY_LOCK')) {
      return { rowCount: 1, rows: [{ acquired: true }] };
    }

    if (upper.startsWith('SELECT PG_ADVISORY_UNLOCK')) {
      return { rowCount: 1, rows: [{ pg_advisory_unlock: true }] };
    }

    if (
      upper.startsWith('BEGIN') ||
      upper.startsWith('COMMIT') ||
      upper.startsWith('ROLLBACK')
    ) {
      return { rowCount: 0, rows: [] };
    }

    if (upper.includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')) {
      return { rowCount: 0, rows: [] };
    }

    if (
      upper.startsWith('SELECT VERSION, NAME, CHECKSUM, APPLIED_AT FROM PUBLIC.SCHEMA_MIGRATIONS')
    ) {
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

    // Migration 005 duplicate preflight: report the table absent so the
    // read-only check is clean and never issues a mutation.
    if (sql.includes("to_regclass('public.notification_delivery_logs')")) {
      return { rowCount: 1, rows: [{ table_name: null }] };
    }

    return { rowCount: 0, rows: [] };
  }
}

async function main(): Promise<void> {
  console.log('========================================================================');
  console.log(' MEDITRACK – PHASE 4.9 MIGRATION 006 RLS OFFLINE SUITE');
  console.log(' [OFFLINE ONLY: no database connection, no migration execution]');
  console.log('========================================================================\n');

  const file006Path = path.join(MIGRATIONS_DIR, EXPECTED_MIGRATION_006.file);

  await runCase('1. Migration 006 exists and executes exactly one idempotent RLS-enable statement', () => {
    assert(fs.existsSync(file006Path), '006 file exists on disk', file006Path);
    const raw = fs.readFileSync(file006Path, 'utf-8');
    assertNonDestructiveSql(raw, EXPECTED_MIGRATION_006.file);

    const executable = stripSqlComments(raw);
    assert(
      executable === 'ALTER TABLE public.overdue_alert_dispatches ENABLE ROW LEVEL SECURITY;',
      '006 executable SQL is exactly one ENABLE RLS statement',
      executable
    );
    assert(
      !/\bIF\s+NOT\s+EXISTS\b/i.test(executable),
      '006 relies on PostgreSQL idempotent ENABLE semantics (no invalid IF NOT EXISTS clause)'
    );
  });

  await runCase('2. Migration 006 adds no policies, grants, or role access', () => {
    const executable = stripSqlComments(fs.readFileSync(file006Path, 'utf-8'));
    for (const forbidden of [
      /CREATE\s+POLICY/i,
      /DROP\s+POLICY/i,
      /ALTER\s+POLICY/i,
      /GRANT\b/i,
      /REVOKE\b/i,
      /DISABLE\s+ROW\s+LEVEL\s+SECURITY/i,
      /FORCE\s+ROW\s+LEVEL\s+SECURITY/i,
      /\banon\b/i,
      /\bauthenticated\b/i,
      /\b(TO|FROM)\s+PUBLIC\b/i,
    ]) {
      assert(!forbidden.test(executable), `006 contains no ${forbidden}`, executable);
    }
  });

  await runCase('3. Migration 006 checksum matches the schema manifest', () => {
    const actual = sha256File(file006Path);
    assert(
      EXPECTED_MIGRATION_006.version === '006' &&
        EXPECTED_MIGRATION_006.file === '006_enable_overdue_dispatches_rls.sql',
      'manifest 006 version and filename are correct'
    );
    assert(/^[0-9a-f]{64}$/.test(EXPECTED_MIGRATION_006.sha256), 'manifest checksum is 64-char hex');
    assert(
      actual === EXPECTED_MIGRATION_006.sha256,
      '006 file SHA-256 equals manifest checksum',
      `actual=${actual}, manifest=${EXPECTED_MIGRATION_006.sha256}`
    );
  });

  await runCase('4. Historical migrations 001-005 remain byte-for-byte immutable', () => {
    assert(
      HISTORICAL_BASELINE_MIGRATIONS.length === 5,
      'baseline ledger still declares exactly 001-005'
    );
    assert(
      !HISTORICAL_BASELINE_MIGRATIONS.some(spec => spec.version === '006'),
      'baseline ledger does NOT declare 006 as already applied'
    );
    for (const spec of HISTORICAL_BASELINE_MIGRATIONS) {
      const actual = sha256File(path.join(MIGRATIONS_DIR, spec.file));
      assert(
        actual === spec.expectedSha256,
        `historical ${spec.version} checksum unchanged`,
        `actual=${actual}, expected=${spec.expectedSha256}`
      );
    }
  });

  await runCase('5. Baseline repair plan excludes 006 and preserves historical checksums', () =>
    withEnv({ BASELINE_REPAIR_PROJECT_REF: STAGING_REF }, () => {
    const plan = buildBaselineRepairSqlPlan(MIGRATIONS_DIR);
    for (const spec of HISTORICAL_BASELINE_MIGRATIONS) {
      assert(plan.includes(spec.expectedSha256), `plan includes ${spec.version} checksum`);
    }
    assert(!plan.includes("('006'"), 'plan does not insert a 006 ledger row');
    assert(!plan.includes(EXPECTED_MIGRATION_006.file), 'plan does not reference 006');
    assert(!plan.includes('ON CONFLICT (version) DO UPDATE'), 'plan never overwrites ledger rows');
    })
  );

  await runCase('6. Baseline repair still fails closed on disabled RLS or unexpected overdue policies', () => {
    const source = readSource('./baselineRepair.ts');
    assert(
      source.includes("'overdue_alert_dispatches RLS is disabled"),
      'baseline repair rejects disabled RLS on overdue_alert_dispatches'
    );
    assert(
      source.includes('overdue_alert_dispatches must retain 0 policies'),
      'baseline repair rejects unexpected policies on overdue_alert_dispatches'
    );
    assert(
      source.includes('rls_enabled === true'),
      'baseline repair requires RLS enabled'
    );
  });

  await runCase('7. Schema manifest expects RLS on all 17 tables and default-deny on overdue dispatches', () => {
    assert(
      EXPECTED_RLS_ENABLED_TABLES.length === 17,
      'manifest lists exactly 17 RLS-enabled tables',
      `got ${EXPECTED_RLS_ENABLED_TABLES.length}`
    );
    const expectedSet = [...EXPECTED_ALL_TABLES].sort();
    const manifestSet = [...EXPECTED_RLS_ENABLED_TABLES].sort();
    assert(
      expectedSet.join(',') === manifestSet.join(','),
      'manifest RLS table list matches the 17 application tables'
    );
    assert(
      EXPECTED_RLS_ENABLED_TABLES.includes('overdue_alert_dispatches'),
      'manifest requires RLS on overdue_alert_dispatches'
    );
    assert(
      EXPECTED_DEFAULT_DENY_TABLES.length === 1 &&
        EXPECTED_DEFAULT_DENY_TABLES[0] === 'overdue_alert_dispatches',
      'manifest declares overdue_alert_dispatches as the default-deny table'
    );
    assert(
      EXPECTED_RLS_POLICIES.filter(p => p.table === 'overdue_alert_dispatches').length === 0,
      'manifest expects zero policies on overdue_alert_dispatches'
    );
  });

  await runCase('8. No migration creates a policy or grant for overdue_alert_dispatches', () => {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter(name => name.endsWith('.sql'))
      .sort();
    let policyFound = false;
    let grantFound = false;
    for (const file of files) {
      const executable = stripSqlComments(
        fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8')
      );
      if (/CREATE\s+POLICY[\s\S]*?ON\s+public\.overdue_alert_dispatches/i.test(executable)) {
        policyFound = true;
      }
      if (
        /GRANT\s+(?!EXECUTE)[\s\S]*?\bTO\b[\s\S]*?\b(anon|authenticated|PUBLIC)\b/i.test(
          executable
        )
      ) {
        grantFound = true;
      }
    }
    assert(!policyFound, 'no migration grants a policy on overdue_alert_dispatches');
    assert(!grantFound, 'no migration grants table privileges to anon/authenticated/PUBLIC');
  });

  await runCase('9. Backend access path remains service_role only', () => {
    const scheduler = readSource('../schedulers/medicationScheduler.ts');
    assert(
      scheduler.includes('deps?.client || supabaseAdmin'),
      'scheduler defaults to supabaseAdmin (service_role)'
    );
    assert(
      !scheduler.includes('supabasePublic'),
      'scheduler never uses the anon/public Supabase client'
    );
    assert(
      scheduler.includes(".from('overdue_alert_dispatches')"),
      'scheduler reads/writes overdue_alert_dispatches through the admin client'
    );

    const supabaseConfig = readSource('../config/supabase.ts');
    assert(
      supabaseConfig.includes('SUPABASE_SERVICE_ROLE_KEY') &&
        supabaseConfig.includes('supabaseAdmin = createClient('),
      'supabaseAdmin is constructed with the service-role key'
    );

    const migration004 = fs.readFileSync(
      path.join(MIGRATIONS_DIR, '004_overdue_dispatch_atomic_fencing.sql'),
      'utf-8'
    );
    assert(
      /REVOKE\s+ALL\s+ON\s+FUNCTION[\s\S]*?FROM\s+PUBLIC,\s*anon,\s*authenticated/i.test(
        migration004
      ),
      'migration 004 revokes the fencing RPC from PUBLIC/anon/authenticated'
    );
    assert(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION[\s\S]*?TO\s+service_role/i.test(migration004),
      'migration 004 grants the fencing RPC to service_role only'
    );
  });

  await runCase('10. Production project is rejected by the execution guard', async () => {
    assert(
      KNOWN_PRODUCTION_PROJECT_REFS.includes(PRODUCTION_REF),
      'production ref is hard-coded as a production identity'
    );

    await withEnv({ NODE_ENV: 'production' }, () => {
      let message = '';
      try {
        assertSafeExecutionEnvironment('Phase 4.9 offline test');
      } catch (err: any) {
        message = err?.message || '';
      }
      assert(
        message.includes('[CRITICAL SECURITY REJECTION]'),
        'NODE_ENV=production is rejected',
        message
      );
    });

    await withEnv(
      {
        NODE_ENV: 'development',
        SUPABASE_URL: `https://${PRODUCTION_REF}.supabase.co`,
      },
      () => {
        let message = '';
        try {
          assertSafeExecutionEnvironment('Phase 4.9 offline test');
        } catch (err: any) {
          message = err?.message || '';
        }
        assert(
          message.includes('PRODUCTION'),
          'production SUPABASE_URL is rejected even in development',
          message
        );
      }
    );
  });

  await runCase('11. Runner applies 006 last with the manifest checksum, then rerun skips it safely', async () => {
    await withEnv({}, async () => {
      const client = new MigrationRunnerMockPgClient();
      const first = await runMigrations(client, MIGRATIONS_DIR);

      const onDisk = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).length;
      assert(
        first.appliedVersions[0] === '001' &&
          first.appliedVersions.includes('006') &&
          first.appliedVersions.length === onDisk,
        'runner applies versions in deterministic 001+ order (006 precedes 007)',
        first.appliedVersions.join(',')
      );
      assert(
        first.appliedVersions.indexOf('007') === first.appliedVersions.indexOf('006') + 1,
        'runner applies 007 immediately after 006',
        first.appliedVersions.join(',')
      );
      assert(
        client.ledger.get('006')?.checksum === EXPECTED_MIGRATION_006.sha256,
        'runner records the manifest 006 checksum',
        client.ledger.get('006')?.checksum || 'missing'
      );

      for (const spec of HISTORICAL_BASELINE_MIGRATIONS) {
        assert(
          client.ledger.get(spec.version)?.checksum === spec.expectedSha256,
          `runner records unchanged historical checksum for ${spec.version}`
        );
      }

      const isRlsEnableStatement = (sql: string) =>
        stripSqlComments(sql) ===
        'ALTER TABLE public.overdue_alert_dispatches ENABLE ROW LEVEL SECURITY;';
      const rlsExecutionsAfterFirst = client.queries.filter(q =>
        isRlsEnableStatement(q.sql)
      ).length;
      assert(rlsExecutionsAfterFirst === 1, '006 DDL executed exactly once on first run');

      const second = await runMigrations(client, MIGRATIONS_DIR);
      assert(
        second.applied === 0 &&
          second.skipped === onDisk &&
          second.skippedVersions.includes('006'),
        `rerun applies nothing and skips all ${onDisk} versions`,
        JSON.stringify(second)
      );
      assert(
        client.queries.filter(q => isRlsEnableStatement(q.sql)).length ===
          rlsExecutionsAfterFirst,
        'rerun does not re-execute the 006 DDL'
      );
    });
  });

  await runCase('12. 006 is additive only: no ALTER of migrations 001-005 or unrelated objects', () => {
    const executable = stripSqlComments(fs.readFileSync(file006Path, 'utf-8'));
    const alteredTables = Array.from(
      executable.matchAll(/ALTER\s+TABLE\s+([a-z_]+\.[a-z0-9_]+)/gi)
    ).map(m => m[1].toLowerCase());
    assert(
      alteredTables.length === 1 &&
        alteredTables[0] === 'public.overdue_alert_dispatches',
      '006 alters only public.overdue_alert_dispatches',
      alteredTables.join(',')
    );
    assert(!/\bALTER\s+(TABLE\s+)?public\.(?!overdue_alert_dispatches)/i.test(executable), '006 does not touch unrelated tables');
    assert(!/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(executable), '006 performs no data changes');
  });

  console.log('\n========================================================================');
  console.log(` OFFLINE MIGRATION 006 RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log(' LIMITATION: SQL text, manifest and runner logic only.');
  console.log(' Live PostgreSQL RLS, grants and BYPASSRLS were NOT verified.');
  console.log('========================================================================');
  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal migration 006 offline test error:', err);
  process.exit(1);
});
