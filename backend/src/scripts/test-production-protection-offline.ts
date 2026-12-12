/**
 * MediTrack Phase 4.7C — Production protection offline suite.
 *
 * Proves that the dashboard-confirmed production project (zadepztpubocvhjivlvj)
 * is rejected by EVERY execution path, including when:
 *   - PRODUCTION_PROJECT_REF is unset (the historical fail-open),
 *   - APPROVED_TEST_PROJECT_REF / SUPABASE_PROJECT_REF name production,
 *   - NODE_ENV=development and all authorization flags are set,
 *   - the target is supplied through DATABASE_URL, DB_HOST or DB_USER.
 *
 * This suite performs ZERO database connections and ZERO writes. Every path is
 * asserted to fail before any query reaches a client.
 */

import {
  KNOWN_PRODUCTION_PROJECT_REFS,
  assertSafeExecutionEnvironment,
  validateAndExtractSupabaseUrl,
} from '../utils/environmentGuard';
import { resolveDatabaseConfig } from '../config/database';
import { env } from '../config/env';
import {
  assertBaselineRepairProjectIdentity,
  buildBaselineRepairSqlPlan,
  executeBaselineRepair,
  resolveBaselineRepairProjectRef,
  runBaselineRepairCli,
} from './baselineRepair';
import { run, runReadOnlyPreflight005, runRemoteMigrationAudit } from './migrate';

const PRODUCTION_REF = 'zadepztpubocvhjivlvj';
const STAGING_TEST_REF = 'offline-staging-project-ref';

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
  'ALLOW_LOCAL_SUPABASE',
  'ALLOW_TEST_MUTATIONS',
];

const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  TEST_EXECUTION_AUTHORIZED: 'true',
  BASELINE_REPAIR_AUTHORIZED: 'true',
  BASELINE_REPAIR_PROJECT_REF: STAGING_TEST_REF,
  APPROVED_TEST_PROJECT_REF: STAGING_TEST_REF,
  SUPABASE_URL: `https://${STAGING_TEST_REF}.supabase.co`,
  DATABASE_URL: `postgresql://postgres.${STAGING_TEST_REF}:offline-pass@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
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

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = new Map<string, string | undefined>();
  // The `env` module snapshots backend/.env at import time, and every guard
  // falls back to it when a process variable is unset. Clear both so results do
  // not depend on the operator's local .env content.
  const savedEnv = new Map<string, string | undefined>();
  for (const key of MANAGED_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
    savedEnv.set(key, (env as any)[key]);
    (env as any)[key] = '';
  }
  const merged = { ...BASE_ENV, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) {
      process.env[key] = value;
      (env as any)[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of MANAGED_KEYS) {
      const old = saved.get(key);
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
      const oldEnv = savedEnv.get(key);
      if (oldEnv === undefined) delete (env as any)[key];
      else (env as any)[key] = oldEnv;
    }
  }
}

async function expectReject(
  label: string,
  fn: () => Promise<unknown> | unknown,
  expectedSubstring: string
): Promise<void> {
  try {
    await fn();
    fail(label, 'expected rejection but call succeeded');
  } catch (err: any) {
    const message = String(err?.message || err);
    if (message.toLowerCase().includes(expectedSubstring.toLowerCase())) {
      pass(label);
    } else {
      fail(label, `rejected with unexpected message: ${message}`);
    }
  }
}

function makeJwt(payload: Record<string, any>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.offline-signature`;
}

function productionEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'development',
    TEST_EXECUTION_AUTHORIZED: 'true',
    BASELINE_REPAIR_AUTHORIZED: 'true',
    BASELINE_REPAIR_PROJECT_REF: PRODUCTION_REF,
    APPROVED_TEST_PROJECT_REF: PRODUCTION_REF,
    SUPABASE_URL: `https://${PRODUCTION_REF}.supabase.co`,
    DATABASE_URL: `postgresql://postgres.${PRODUCTION_REF}:offline-pass@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
    PRODUCTION_PROJECT_REF: undefined,
    ...extra,
  };
}

async function main(): Promise<void> {
  console.log('========================================================================');
  console.log(' MEDITRACK PHASE 4.7C — PRODUCTION PROJECT IDENTITY REJECTION (OFFLINE)');
  console.log(' Zero database connections, zero writes, zero migrations.');
  console.log('========================================================================\n');

  // 1. Canonical guard list
  assert(
    KNOWN_PRODUCTION_PROJECT_REFS.map(r => r.toLowerCase()).includes(PRODUCTION_REF),
    '1.1 Dashboard-confirmed production reference is in KNOWN_PRODUCTION_PROJECT_REFS'
  );

  // 2. SUPABASE_URL validation — migration_test policy
  await withEnv({ PRODUCTION_PROJECT_REF: undefined }, async () => {
    await expectReject(
      '2.1 migration_test rejects production URL even with APPROVED_TEST_PROJECT_REF=production and PRODUCTION_PROJECT_REF unset',
      () =>
        validateAndExtractSupabaseUrl(`https://${PRODUCTION_REF}.supabase.co`, {
          policy: 'migration_test',
          approvedProjectRefs: [PRODUCTION_REF],
        }),
      '[CRITICAL DATABASE GUARD REJECTION]'
    );
  });

  await withEnv({ NODE_ENV: 'production', PRODUCTION_PROJECT_REF: PRODUCTION_REF }, async () => {
    await expectReject(
      '2.2 migration_test rejects production URL even when NODE_ENV=production and PRODUCTION_PROJECT_REF matches',
      () =>
        validateAndExtractSupabaseUrl(`https://${PRODUCTION_REF}.supabase.co`, {
          policy: 'migration_test',
          approvedProjectRefs: [PRODUCTION_REF],
        }),
      '[CRITICAL DATABASE GUARD REJECTION]'
    );
  });

  // 3. SUPABASE_URL validation — application policy
  await withEnv({ PRODUCTION_PROJECT_REF: undefined }, async () => {
    await expectReject(
      '3.1 Non-production application runtime rejects production URL when PRODUCTION_PROJECT_REF is unset',
      () =>
        validateAndExtractSupabaseUrl(`https://${PRODUCTION_REF}.supabase.co`, {
          policy: 'application',
          expectedProjectRef: PRODUCTION_REF,
        }),
      '[CRITICAL DATABASE GUARD REJECTION]'
    );
  });

  await withEnv({ NODE_ENV: 'production', PRODUCTION_PROJECT_REF: undefined, SUPABASE_PROJECT_REF: undefined }, async () => {
    await expectReject(
      '3.2 Production runtime without explicit PRODUCTION_PROJECT_REF fails closed',
      () =>
        validateAndExtractSupabaseUrl(`https://${PRODUCTION_REF}.supabase.co`, {
          policy: 'application',
          expectedProjectRef: PRODUCTION_REF,
        }),
      'PRODUCTION_PROJECT_REF is strictly required'
    );
  });

  await withEnv(
    {
      NODE_ENV: 'production',
      PRODUCTION_PROJECT_REF: PRODUCTION_REF,
      SUPABASE_PROJECT_REF: PRODUCTION_REF,
    },
    async () => {
      try {
        const res = validateAndExtractSupabaseUrl(`https://${PRODUCTION_REF}.supabase.co`, {
          policy: 'application',
          expectedProjectRef: PRODUCTION_REF,
        });
        assert(
          res.projectRef === PRODUCTION_REF,
          '3.3 Legitimate production application runtime still accepts the configured production URL (no production outage)'
        );
      } catch (err: any) {
        fail('3.3 Legitimate production application runtime still accepts the configured production URL', err.message);
      }
    }
  );

  // 4. assertSafeExecutionEnvironment (all destructive/test scripts)
  await withEnv(productionEnv(), async () => {
    await expectReject(
      '4.1 assertSafeExecutionEnvironment rejects production with every flag and allowlist override set',
      () => assertSafeExecutionEnvironment('Attempted Production Mutation'),
      'PRODUCTION'
    );
  });

  await withEnv(productionEnv({ PRODUCTION_PROJECT_REF: 'some-other-prod' }), async () => {
    await expectReject(
      '4.2 assertSafeExecutionEnvironment rejects production even when PRODUCTION_PROJECT_REF points elsewhere',
      () => assertSafeExecutionEnvironment('Attempted Production Mutation'),
      'PRODUCTION'
    );
  });

  await withEnv(
    {
      NODE_ENV: 'development',
      TEST_EXECUTION_AUTHORIZED: 'true',
      APPROVED_TEST_PROJECT_REF: STAGING_TEST_REF,
      SUPABASE_URL: `https://${STAGING_TEST_REF}.supabase.co`,
      PRODUCTION_PROJECT_REF: PRODUCTION_REF,
      SUPABASE_SERVICE_ROLE_KEY: makeJwt({ ref: PRODUCTION_REF, role: 'service_role' }),
      DATABASE_URL: undefined,
    },
    async () => {
      await expectReject(
        '4.3 A production JWT ref claim alongside a staging URL is rejected',
        () => assertSafeExecutionEnvironment('Attempted Mutation with Production Key'),
        '[DATABASE TARGET MISMATCH]'
      );
    }
  );

  // 5. Direct PostgreSQL config resolution
  await withEnv({ PRODUCTION_PROJECT_REF: undefined }, async () => {
    await expectReject(
      '5.1 resolveDatabaseConfig rejects production via DATABASE_URL and explicit approved ref',
      () =>
        resolveDatabaseConfig({
          connectionString: `postgresql://postgres.${PRODUCTION_REF}:offline-pass@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
          approvedProjectRef: PRODUCTION_REF,
        }),
      'PRODUCTION'
    );

    await withEnv({ DATABASE_URL: undefined, DB_HOST: undefined, DB_USER: undefined }, async () => {
      await expectReject(
        '5.2 resolveDatabaseConfig rejects production via DB_HOST / DB_USER',
        () =>
          resolveDatabaseConfig({
            host: 'aws-1-ap-southeast-2.pooler.supabase.com',
            user: `postgres.${PRODUCTION_REF}`,
            password: 'offline-pass',
            approvedProjectRef: PRODUCTION_REF,
          }),
        'PRODUCTION'
      );
    });
  });

  // 6. Baseline repair identity / config / write execution
  await withEnv(productionEnv(), async () => {
    await expectReject(
      '6.1 resolveBaselineRepairProjectRef rejects the production target',
      () => resolveBaselineRepairProjectRef(),
      'PRODUCTION'
    );

    await expectReject(
      '6.2 assertBaselineRepairProjectIdentity rejects the production target despite all authorization gates',
      () => assertBaselineRepairProjectIdentity(),
      'PRODUCTION'
    );

    await expectReject(
      '6.3 buildBaselineRepairSqlPlan rejects the production target',
      () => buildBaselineRepairSqlPlan(),
      'PRODUCTION'
    );

    let queries = 0;
    const spyClient = {
      query: async () => {
        queries++;
        throw new Error('UNEXPECTED DATABASE QUERY');
      },
    };
    await expectReject(
      '6.4 executeBaselineRepair rejects before BEGIN/any SQL',
      () => executeBaselineRepair(spyClient, { confirmExecute: true }),
      'PRODUCTION'
    );
    assert(queries === 0, '6.5 executeBaselineRepair issued zero database queries', `queries=${queries}`);
  });

  // 7. Baseline repair CLI — plan path and execute path
  const originalArgv = [...process.argv];
  try {
    process.argv = ['node', 'baselineRepair', '--plan-baseline-repair'];
    await withEnv(productionEnv(), async () => {
      await expectReject(
        '7.1 CLI --plan-baseline-repair rejects the production target',
        () => runBaselineRepairCli(),
        'PRODUCTION'
      );
    });

    process.argv = ['node', 'baselineRepair', '--repair-baseline', '--execute'];
    await withEnv(productionEnv(), async () => {
      await expectReject(
        '7.2 CLI --repair-baseline --execute rejects the production target before connecting',
        () => runBaselineRepairCli(),
        'PRODUCTION'
      );
    });
  } finally {
    process.argv = originalArgv;
  }

  // 8. Migration runner and audit entry points (fail before connecting)
  await withEnv(productionEnv(), async () => {
    await expectReject('8.1 Migration runner (run) rejects production', () => run(), 'PRODUCTION');
    await expectReject(
      '8.2 Read-only remote migration audit rejects production',
      () => runRemoteMigrationAudit(),
      'PRODUCTION'
    );
    await expectReject(
      '8.3 Migration 005 read-only preflight rejects production',
      () => runReadOnlyPreflight005(),
      'PRODUCTION'
    );
  });

  // 9. Missing explicit staging target — no fallback to production
  await withEnv({ BASELINE_REPAIR_PROJECT_REF: undefined }, async () => {
    await expectReject(
      '9.1 Missing BASELINE_REPAIR_PROJECT_REF fails closed with no default',
      () => resolveBaselineRepairProjectRef(),
      'BASELINE_REPAIR_PROJECT_REF is required'
    );
  });

  await withEnv({ BASELINE_REPAIR_PROJECT_REF: undefined, APPROVED_TEST_PROJECT_REF: PRODUCTION_REF }, async () => {
    await expectReject(
      '9.2 Missing baseline target never falls back to APPROVED_TEST_PROJECT_REF=production',
      () => resolveBaselineRepairProjectRef(),
      'BASELINE_REPAIR_PROJECT_REF is required'
    );
  });

  console.log('\n========================================================================');
  console.log(` PHASE 4.7C PRODUCTION PROTECTION RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log('========================================================================');
  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal production protection test error:', err);
  process.exit(1);
});
