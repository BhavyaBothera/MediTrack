/**
 * MediTrack Phase 4.8 — Staging identity preflight offline tests.
 *
 * Proves that the read-only preflight:
 *   - accepts a fully consistent staging configuration,
 *   - fails closed on every identity mismatch, production reference, unsafe
 *     TLS setting and override attempt,
 *   - never opens a database or network connection (the module has no client
 *     imports; this suite only calls pure verification functions).
 */

import { verifyStagingIdentity, verifyOverrideIsolation, StagingPreflightInput } from './staging-preflight';

const STAGING_REF = 'stagingrefphase48';
const PRODUCTION_REF = 'zadepztpubocvhjivlvj';

let passed = 0;
let failed = 0;

function assert(title: string, condition: boolean, details?: string): void {
  if (condition) {
    console.log(`[PASS] ${title}`);
    passed++;
  } else {
    console.error(`[FAIL] ${title}${details ? ` -> ${details}` : ''}`);
    failed++;
  }
}

function jwt(ref: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ ref, role: 'service_role' })).toString('base64url');
  return `${header}.${payload}.offline-test-signature`;
}

function baseInput(overrides: Partial<StagingPreflightInput> = {}): StagingPreflightInput {
  return {
    nodeEnv: 'development',
    supabaseUrl: `https://${STAGING_REF}.supabase.co`,
    approvedTestProjectRef: STAGING_REF,
    productionProjectRef: PRODUCTION_REF,
    baselineRepairProjectRef: STAGING_REF,
    databaseUrl: `postgresql://postgres.${STAGING_REF}:offline-password@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
    serviceRoleKey: jwt(STAGING_REF),
    anonKey: jwt(STAGING_REF),
    dbSslCa: 'certs/prod-ca-2021.crt',
    ...overrides,
  };
}

function failedCheckIds(input: StagingPreflightInput): string[] {
  return verifyStagingIdentity(input).checks.filter(c => !c.ok).map(c => c.id);
}

// ---------------------------------------------------------------------------
// 1. Happy path
// ---------------------------------------------------------------------------
const happy = verifyStagingIdentity(baseInput());
assert('1.1 Consistent staging configuration passes every check', happy.ok, failedCheckIds(baseInput()).join(','));
assert('1.2 Preflight resolves the staging project reference', happy.stagingProjectRef === STAGING_REF, happy.stagingProjectRef);
assert('1.3 Preflight reports 14 checks', happy.checks.length === 14, String(happy.checks.length));
assert(
  '1.4 Baseline-repair warning is emitted for staging (repair is not for empty databases)',
  happy.warnings.some(w => w.includes('never baseline repair')),
  JSON.stringify(happy.warnings)
);

const discreteConfig: StagingPreflightInput = baseInput({
  databaseUrl: undefined,
  dbHost: 'aws-1-ap-southeast-2.pooler.supabase.com',
  dbPort: '5432',
  dbUser: `postgres.${STAGING_REF}`,
  dbName: 'postgres',
  dbPasswordPresent: true,
});
assert(
  '1.5 Discrete DB_* configuration without DATABASE_URL passes',
  verifyStagingIdentity(discreteConfig).ok,
  failedCheckIds(discreteConfig).join(',')
);

const directConfig = baseInput({
  databaseUrl: `postgresql://postgres:offline-password@db.${STAGING_REF}.supabase.co:5432/postgres`,
});
assert('1.6 Direct connection host for the staging project passes', verifyStagingIdentity(directConfig).ok, failedCheckIds(directConfig).join(','));

const dedicatedPoolerConfig = baseInput({
  databaseUrl: `postgresql://postgres:offline-password@${STAGING_REF}.pooler.supabase.com:5432/postgres`,
});
assert('1.7 Dedicated pooler host for the staging project passes', verifyStagingIdentity(dedicatedPoolerConfig).ok, failedCheckIds(dedicatedPoolerConfig).join(','));

const opaqueKeyConfig = baseInput({
  serviceRoleKey: 'sb_secret_placeholder_not_a_jwt',
  anonKey: 'sb_publishable_placeholder',
  secretKey: '',
});
assert(
  '1.8 Opaque (non-JWT) API keys are tolerated by the identity preflight',
  verifyStagingIdentity(opaqueKeyConfig).ok,
  failedCheckIds(opaqueKeyConfig).join(',')
);

// ---------------------------------------------------------------------------
// 2. Production rejection
// ---------------------------------------------------------------------------
const productionUrl = baseInput({ supabaseUrl: `https://${PRODUCTION_REF}.supabase.co`, approvedTestProjectRef: PRODUCTION_REF });
assert('2.1 Production SUPABASE_URL is rejected', !verifyStagingIdentity(productionUrl).ok);
assert('2.2 Production URL fails the staging identity check (S4)', failedCheckIds(productionUrl).includes('S4'), failedCheckIds(productionUrl).join(','));

const productionUrlNoList = baseInput({
  supabaseUrl: `https://${PRODUCTION_REF}.supabase.co`,
  approvedTestProjectRef: PRODUCTION_REF,
  productionProjectRef: '',
});
assert(
  '2.3 Dashboard-confirmed production is rejected with PRODUCTION_PROJECT_REF unset and every flag set',
  !verifyStagingIdentity(productionUrlNoList).ok && failedCheckIds(productionUrlNoList).includes('S4'),
  failedCheckIds(productionUrlNoList).join(',')
);

const listedAsProdInput = baseInput({ productionProjectRef: `${PRODUCTION_REF},${STAGING_REF}` });
const listedAsProd = verifyStagingIdentity(listedAsProdInput);
assert('2.5 Staging reference listed as production fails closed (S6)', failedCheckIds(listedAsProdInput).includes('S6'), failedCheckIds(listedAsProdInput).join(','));
assert('2.6 Report is blocked when the denylist names staging', !listedAsProd.ok);

// ---------------------------------------------------------------------------
// 3. Approval / environment mismatches
// ---------------------------------------------------------------------------
assert(
  '3.1 APPROVED_TEST_PROJECT_REF mismatch is rejected (S5)',
  failedCheckIds(baseInput({ approvedTestProjectRef: 'someotherproject' })).includes('S5')
);
assert(
  '3.2 Missing APPROVED_TEST_PROJECT_REF is rejected (S5)',
  failedCheckIds(baseInput({ approvedTestProjectRef: '' })).includes('S5')
);
assert(
  '3.3 NODE_ENV=production is rejected (S1)',
  failedCheckIds(baseInput({ nodeEnv: 'production' })).includes('S1')
);
assert(
  '3.4 Missing SUPABASE_URL is rejected (S3)',
  failedCheckIds(baseInput({ supabaseUrl: '' })).includes('S3')
);
assert(
  '3.5 HTTPS with a sub-path is rejected (S3)',
  failedCheckIds(baseInput({ supabaseUrl: `https://${STAGING_REF}.supabase.co/rest/v1` })).includes('S3')
);
assert(
  '3.6 Arbitrary domain is rejected (S3)',
  failedCheckIds(baseInput({ supabaseUrl: `https://${STAGING_REF}.example.com` })).includes('S3')
);

// ---------------------------------------------------------------------------
// 4. Database identity
// ---------------------------------------------------------------------------
assert(
  '4.1 Database username for a different project is rejected (S8)',
  failedCheckIds(
    baseInput({
      databaseUrl: `postgresql://postgres.otherproject:offline-password@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
    })
  ).includes('S8')
);
assert(
  '4.2 Database host containing the production reference is rejected (S8)',
  failedCheckIds(
    baseInput({
      databaseUrl: `postgresql://postgres.${PRODUCTION_REF}:offline-password@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
    })
  ).includes('S8')
);
assert(
  '4.3 Localhost database host is rejected (S8)',
  failedCheckIds(baseInput({ databaseUrl: 'postgresql://postgres:pw@localhost:5432/postgres' })).includes('S8')
);
assert(
  '4.4 Missing database password is rejected (S10)',
  failedCheckIds(baseInput({ databaseUrl: `postgresql://postgres.${STAGING_REF}@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres` })).includes('S10')
);
assert(
  '4.5 Discrete DB_HOST contradicting DATABASE_URL is rejected (S9)',
  failedCheckIds(baseInput({ dbHost: 'aws-9-other-region.pooler.supabase.com' })).includes('S9')
);
assert(
  '4.6 Discrete DB_USER contradicting DATABASE_URL is rejected (S9)',
  failedCheckIds(baseInput({ dbUser: 'postgres.otherproject' })).includes('S9')
);
assert(
  '4.7 Unqualified username on the shared pooler is rejected (S8)',
  failedCheckIds(
    baseInput({
      databaseUrl: `postgresql://postgres:offline-password@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`,
    })
  ).includes('S8')
);

// ---------------------------------------------------------------------------
// 5. JWT claims
// ---------------------------------------------------------------------------
assert(
  '5.1 Service-role key claiming production is rejected (S11)',
  failedCheckIds(baseInput({ serviceRoleKey: jwt(PRODUCTION_REF) })).includes('S11')
);
assert(
  '5.2 Anon key claiming another project is rejected (S11)',
  failedCheckIds(baseInput({ anonKey: jwt('differentproject') })).includes('S11')
);
assert(
  '5.3 Secret key claiming production is rejected (S11)',
  failedCheckIds(baseInput({ secretKey: jwt(PRODUCTION_REF) })).includes('S11')
);
assert(
  '5.4 Keys claiming the staging project are accepted',
  verifyStagingIdentity(baseInput({ secretKey: jwt(STAGING_REF) })).ok
);

// ---------------------------------------------------------------------------
// 6. TLS
// ---------------------------------------------------------------------------
assert(
  '6.1 DB_SSL_INSECURE_ALLOW_UNVERIFIED=true is rejected (S12)',
  failedCheckIds(baseInput({ dbSslInsecureAllowUnverified: 'true' })).includes('S12')
);
assert(
  '6.2 A missing CA certificate file is rejected (S12)',
  failedCheckIds(baseInput({ dbSslCa: 'certs/does-not-exist.crt' })).includes('S12')
);
assert(
  '6.3 An invalid PEM certificate file is rejected (S12)',
  failedCheckIds(baseInput({ dbSslCa: 'package.json' })).includes('S12')
);
assert(
  '6.4 A valid CA certificate and no insecure flag pass (S12)',
  verifyStagingIdentity(baseInput({ dbSslCa: 'certs/prod-ca-2021.crt' })).ok
);

// ---------------------------------------------------------------------------
// 7. Baseline repair target
// ---------------------------------------------------------------------------
assert(
  '7.1 BASELINE_REPAIR_PROJECT_REF naming production is rejected (S13)',
  failedCheckIds(baseInput({ baselineRepairProjectRef: PRODUCTION_REF })).includes('S13')
);
assert(
  '7.2 BASELINE_REPAIR_PROJECT_REF naming a different project is rejected (S13)',
  failedCheckIds(baseInput({ baselineRepairProjectRef: 'otherproject' })).includes('S13')
);
assert(
  '7.3 BASELINE_REPAIR_PROJECT_REF naming the staging project passes with a warning',
  verifyStagingIdentity(baseInput({ baselineRepairProjectRef: STAGING_REF })).ok
);

// ---------------------------------------------------------------------------
// 8. Override isolation
// ---------------------------------------------------------------------------
const isolation = verifyOverrideIsolation();
assert('8.1 Approved-test override naming production is rejected by the real guard', isolation.ok, isolation.detail);

const savedEnv = process.env.NODE_ENV;
try {
  process.env.NODE_ENV = savedEnv;
  const after = verifyOverrideIsolation();
  assert('8.2 Override isolation restores the process environment', after.ok && process.env.NODE_ENV === savedEnv);
} finally {
  if (savedEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedEnv;
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log('\n========================================================================');
console.log(' PHASE 4.8 STAGING PREFLIGHT RESULTS');
console.log('========================================================================');
console.log(` PASSED=${passed}, FAILED=${failed}`);
console.log(' Zero database connections, zero network requests, zero writes.');
console.log('========================================================================\n');

if (failed > 0) {
  process.exit(1);
}
