/**
 * MediTrack Phase 4.8 — Staging identity preflight (READ-ONLY).
 *
 * Verifies, before any staging job is authorized, that:
 *   1. The runtime is not production.
 *   2. SUPABASE_URL names a valid HTTPS `<ref>.supabase.co` host.
 *   3. The staging project reference is approved, matches the URL, and is not
 *      on the production denylist.
 *   4. The database host and username identify the SAME staging project.
 *   5. DATABASE_URL and the discrete DB_* variables agree when both are set.
 *   6. Every Supabase API key JWT `ref` claim matches the staging project.
 *   7. TLS certificate verification is enabled (never disable-able).
 *   8. No environment override (APPROVED_TEST_PROJECT_REF, SUPABASE_URL,
 *      PRODUCTION_PROJECT_REF unset, CLI flags) can redirect to production.
 *   9. BASELINE_REPAIR_PROJECT_REF, if configured, is non-production.
 *
 * This module opens ZERO database/network connections and writes nothing. It
 * only reads configuration and local files (the CA certificate). Secrets are
 * never printed: only project references, hosts, usernames and file paths.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  KNOWN_PRODUCTION_PROJECT_REFS,
  extractJwtProjectRef,
  normalizeProjectRef,
  validateAndExtractSupabaseUrl,
} from '../utils/environmentGuard';
import { BACKEND_ROOT } from '../config/loadEnv';
import { assertSessionAffinityConnection } from '../config/database';

export interface StagingPreflightInput {
  nodeEnv: string;
  supabaseUrl: string;
  approvedTestProjectRef: string;
  productionProjectRef: string;
  baselineRepairProjectRef?: string;
  databaseUrl?: string;
  dbHost?: string;
  dbPort?: string;
  dbUser?: string;
  dbPasswordPresent?: boolean;
  dbName?: string;
  serviceRoleKey?: string;
  anonKey?: string;
  secretKey?: string;
  dbSslCa?: string;
  dbSslInsecureAllowUnverified?: string;
}

export interface PreflightCheck {
  id: string;
  title: string;
  ok: boolean;
  detail: string;
}

export interface StagingPreflightReport {
  ok: boolean;
  checks: PreflightCheck[];
  /** Non-fatal observations an operator should review. */
  warnings: string[];
  stagingProjectRef: string;
  databaseHost: string;
  databaseUser: string;
}

interface ParsedDatabaseUrl {
  host: string;
  port: number;
  user: string;
  database: string;
  hasPassword: boolean;
  pgbouncer: boolean;
  poolMode: string;
}

const PROJECT_REF_REGEX = /^[a-z0-9_-]+$/;

function check(id: string, title: string, ok: boolean, detail: string): PreflightCheck {
  return { id, title, ok, detail };
}

function tryParseDatabaseUrl(raw: string): { parsed?: ParsedDatabaseUrl; error?: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'DATABASE_URL is not a valid connection URL.' };
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    return { error: `DATABASE_URL must use postgres:// or postgresql:// (received "${url.protocol}").` };
  }
  if (url.hash) {
    return { error: 'DATABASE_URL contains an unencoded "#" (parsed as a fragment); percent-encode it as %23.' };
  }
  let user: string;
  try {
    user = decodeURIComponent(url.username);
  } catch {
    return { error: 'DATABASE_URL username contains invalid percent-encoding.' };
  }
  const rawPassword = url.password;
  if (rawPassword) {
    try {
      decodeURIComponent(rawPassword);
    } catch {
      return { error: 'DATABASE_URL password contains invalid percent-encoding.' };
    }
  }
  if (!url.hostname) {
    return { error: 'DATABASE_URL is missing a hostname.' };
  }
  if (!user) {
    return { error: 'DATABASE_URL is missing a username.' };
  }
  let port = 5432;
  if (url.port) {
    port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: 'DATABASE_URL contains an invalid port.' };
    }
  }
  let database = 'postgres';
  const rawPath = url.pathname.replace(/^\//, '');
  if (rawPath) {
    try {
      database = decodeURIComponent(rawPath);
    } catch {
      return { error: 'DATABASE_URL database name contains invalid percent-encoding.' };
    }
  }
  const pgbouncer = (url.searchParams.get('pgbouncer') || '').trim().toLowerCase() === 'true';
  const poolMode = (
    url.searchParams.get('pool_mode') ||
    url.searchParams.get('pooler_mode') ||
    ''
  )
    .trim()
    .toLowerCase();
  return {
    parsed: {
      host: url.hostname.toLowerCase(),
      port,
      user: user.toLowerCase(),
      database: database.toLowerCase(),
      hasPassword: Boolean(rawPassword),
      pgbouncer,
      poolMode,
    },
  };
}

/**
 * Resolves which Supabase project a database host+user pair identifies.
 * Mirrors the accepted hosts in config/database.ts, but never connects.
 */
function resolveHostProject(
  host: string,
  user: string,
  productionRefs: string[]
): { ref?: string; error?: string } {
  const normalizedHost = host.trim().toLowerCase();
  const normalizedUser = user.trim().toLowerCase();

  if (['localhost', '127.0.0.1', '::1'].includes(normalizedHost)) {
    return { error: `Database host "${host}" is localhost/loopback; staging must be a remote Supabase project.` };
  }

  for (const prodRef of productionRefs) {
    if (normalizedHost.includes(prodRef)) {
      return { error: `Database host "${host}" targets production project reference "${prodRef}".` };
    }
  }

  const direct = normalizedHost.match(/^db\.([a-z0-9_-]+)\.supabase\.co$/);
  if (direct) {
    return { ref: direct[1] };
  }

  const sharedPooler = /^aws-[a-z0-9-]+\.pooler\.supabase\.com$/.test(normalizedHost);
  if (sharedPooler) {
    const parts = normalizedUser.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return {
        error:
          'Shared Supabase pooler requires a project-qualified username (postgres.<project_ref>); the configured username is not project-qualified.',
      };
    }
    return { ref: parts[1] };
  }

  const dedicatedPooler = normalizedHost.match(/^([a-z0-9_-]+)\.pooler\.supabase\.com$/);
  if (dedicatedPooler) {
    return { ref: dedicatedPooler[1] };
  }

  return {
    error: `Unrecognized database host "${host}". Expected db.<ref>.supabase.co, <ref>.pooler.supabase.com or aws-<region>.pooler.supabase.com.`,
  };
}

/**
 * Pure identity verification over an explicit configuration snapshot.
 * Performs no network or database access.
 */
export function verifyStagingIdentity(input: StagingPreflightInput): StagingPreflightReport {
  const checks: PreflightCheck[] = [];
  const warnings: string[] = [];

  const nodeEnv = String(input.nodeEnv || '').trim().toLowerCase();

  // ---- 1. Runtime mode -----------------------------------------------------
  checks.push(
    check(
      'S1',
      'Runtime is not production',
      nodeEnv !== 'production',
      nodeEnv === 'production'
        ? 'NODE_ENV=production. Staging preflight must run in a non-production environment.'
        : `NODE_ENV=${nodeEnv || '(unset)'}.`
    )
  );

  // ---- 2. Production denylist ---------------------------------------------
  const productionRefs = Array.from(
    new Set([
      ...KNOWN_PRODUCTION_PROJECT_REFS.map(normalizeProjectRef),
      ...String(input.productionProjectRef || '')
        .split(',')
        .map(normalizeProjectRef)
        .filter(Boolean),
    ])
  );

  checks.push(
    check(
      'S2',
      'Production denylist is active',
      productionRefs.length > 0,
      `Denied production references: [${productionRefs.join(', ')}].`
    )
  );

  // ---- 3. SUPABASE_URL identity -------------------------------------------
  // Structural validation only; policy approval is checked separately (S5) so
  // this function stays pure and can run without touching process.env.
  let supabaseRef = '';
  let urlError = '';
  const rawUrl = String(input.supabaseUrl || '').trim();
  if (!rawUrl) {
    urlError = 'SUPABASE_URL is not configured.';
  } else {
    try {
      const parsed = new URL(rawUrl);
      const hostname = parsed.hostname.toLowerCase();
      const refMatch = hostname.match(/^([a-z0-9_-]+)\.supabase\.co$/);
      if (parsed.username || parsed.password) {
        urlError = 'SUPABASE_URL must not embed username/password credentials.';
      } else if (parsed.protocol !== 'https:') {
        urlError = `SUPABASE_URL must use HTTPS (received "${parsed.protocol}").`;
      } else if (parsed.port && parsed.port !== '443') {
        urlError = `SUPABASE_URL must not specify a custom port (received "${parsed.port}").`;
      } else if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
        urlError = 'SUPABASE_URL must not include sub-paths, query parameters or fragments.';
      } else if (!refMatch) {
        urlError = `SUPABASE_URL hostname "${parsed.hostname}" must match https://<project_ref>.supabase.co.`;
      } else {
        supabaseRef = normalizeProjectRef(refMatch[1]);
      }
    } catch {
      urlError = 'SUPABASE_URL is not a valid absolute URL.';
    }
  }
  checks.push(
    check(
      'S3',
      'SUPABASE_URL is a valid staging Supabase URL',
      Boolean(supabaseRef) && !urlError,
      urlError || `Project reference: ${supabaseRef}.`
    )
  );

  if (supabaseRef && PROJECT_REF_REGEX.test(supabaseRef)) {
    checks.push(
      check(
        'S4',
        'Target project is denied as production',
        !productionRefs.includes(supabaseRef),
        productionRefs.includes(supabaseRef)
          ? `Project "${supabaseRef}" is on the production denylist and can never be used for staging.`
          : `Project "${supabaseRef}" is not on the production denylist.`
      )
    );
  } else {
    checks.push(check('S4', 'Target project is denied as production', false, 'No target project reference could be determined.'));
  }

  // ---- 5. Environment approval --------------------------------------------
  const approvedRef = normalizeProjectRef(input.approvedTestProjectRef || '');
  const approvalOk = Boolean(approvedRef) && approvedRef === supabaseRef;
  checks.push(
    check(
      'S5',
      'APPROVED_TEST_PROJECT_REF matches the staging URL',
      approvalOk,
      !approvedRef
        ? 'APPROVED_TEST_PROJECT_REF is not configured.'
        : approvedRef !== supabaseRef
        ? `APPROVED_TEST_PROJECT_REF ("${approvedRef}") does not match SUPABASE_URL project ("${supabaseRef || 'unknown'}").`
        : `Approved staging project: ${approvedRef}.`
    )
  );

  // ---- 6. Production ref must not name staging ----------------------------
  const configuredProd = String(input.productionProjectRef || '')
    .split(',')
    .map(normalizeProjectRef)
    .filter(Boolean);
  checks.push(
    check(
      'S6',
      'Staging project is not configured as PRODUCTION_PROJECT_REF',
      !configuredProd.includes(supabaseRef) || !supabaseRef,
      configuredProd.includes(supabaseRef) && supabaseRef
        ? `PRODUCTION_PROJECT_REF lists "${supabaseRef}", which is also the staging target. Correct the two lists.`
        : configuredProd.length === 0
        ? 'PRODUCTION_PROJECT_REF is unset; the hardcoded production identity still denies production.'
        : `PRODUCTION_PROJECT_REF: [${configuredProd.join(', ')}].`
    )
  );

  // ---- 7. Database identity ----------------------------------------------
  const dbUrlRaw = String(input.databaseUrl || '').trim();
  let parsedUrl: ParsedDatabaseUrl | undefined;
  let dbUrlCheck: PreflightCheck | undefined;

  if (dbUrlRaw) {
    const result = tryParseDatabaseUrl(dbUrlRaw);
    if (result.error) {
      dbUrlCheck = check('S7', 'DATABASE_URL is a valid staging connection string', false, result.error);
    } else {
      parsedUrl = result.parsed;
      dbUrlCheck = check(
        'S7',
        'DATABASE_URL is a valid staging connection string',
        true,
        `Target: ${parsedUrl!.user}@${parsedUrl!.host}:${parsedUrl!.port}/${parsedUrl!.database}.`
      );
    }
  } else {
    dbUrlCheck = check(
      'S7',
      'DATABASE_URL is a valid staging connection string',
      true,
      'DATABASE_URL not set; discrete DB_* variables are used.'
    );
  }
  checks.push(dbUrlCheck);

  const host = String(input.dbHost || '').trim() || parsedUrl?.host || '';
  const user = String(input.dbUser || '').trim() || parsedUrl?.user || '';
  const port = String(input.dbPort || '').trim() || (parsedUrl ? String(parsedUrl.port) : '');
  const database = String(input.dbName || '').trim() || parsedUrl?.database || '';

  if (host && user) {
    const resolved = resolveHostProject(host, user, productionRefs);
    if (resolved.error) {
      checks.push(check('S8', 'Database target identifies the staging project', false, resolved.error));
    } else {
      const hostRef = normalizeProjectRef(resolved.ref || '');
      let affinityError = '';
      if (hostRef === supabaseRef) {
        try {
          assertSessionAffinityConnection(
            {
              host,
              port: port || undefined,
              poolMode: parsedUrl?.poolMode || undefined,
              pgbouncer: parsedUrl?.pgbouncer,
            },
            'Staging migration/runner connection'
          );
        } catch (err: any) {
          affinityError = err?.message || String(err);
        }
      }
      checks.push(
        check(
          'S8',
          'Database target identifies the staging project',
          hostRef === supabaseRef && !affinityError,
          hostRef !== supabaseRef
            ? `Database target identifies project "${hostRef}", but SUPABASE_URL targets "${supabaseRef || 'unknown'}".`
            : affinityError
            ? affinityError
            : `Database host "${host}" and username "${user}" identify staging project "${hostRef}" with session affinity.`
        )
      );
    }
  } else {
    checks.push(
      check(
        'S8',
        'Database target identifies the staging project',
        false,
        'Database host/username are not both configured (DB_HOST/DB_USER or DATABASE_URL).'
      )
    );
  }

  // ---- 9. DATABASE_URL vs discrete variables ------------------------------
  const discreteSet = ['dbHost', 'dbPort', 'dbUser', 'dbName'].filter(
    key => String((input as any)[key] || '').trim() !== ''
  );
  if (parsedUrl && discreteSet.length > 0) {
    const mismatches: string[] = [];
    if (input.dbHost && String(input.dbHost).trim().toLowerCase() !== parsedUrl.host) {
      mismatches.push(`DB_HOST "${input.dbHost}" != DATABASE_URL host "${parsedUrl.host}"`);
    }
    if (input.dbPort && Number(String(input.dbPort).trim()) !== parsedUrl.port) {
      mismatches.push(`DB_PORT "${input.dbPort}" != DATABASE_URL port ${parsedUrl.port}`);
    }
    if (input.dbUser && String(input.dbUser).trim().toLowerCase() !== parsedUrl.user) {
      mismatches.push(`DB_USER "${input.dbUser}" != DATABASE_URL username "${parsedUrl.user}"`);
    }
    if (input.dbName && String(input.dbName).trim().toLowerCase() !== parsedUrl.database) {
      mismatches.push(`DB_NAME "${input.dbName}" != DATABASE_URL database "${parsedUrl.database}"`);
    }
    checks.push(
      check(
        'S9',
        'DATABASE_URL is consistent with discrete DB_* variables',
        mismatches.length === 0,
        mismatches.length === 0
          ? 'DATABASE_URL and discrete DB_* variables describe the same target.'
          : `Mismatch: ${mismatches.join('; ')}.`
      )
    );
  } else {
    checks.push(
      check(
        'S9',
        'DATABASE_URL is consistent with discrete DB_* variables',
        true,
        parsedUrl ? 'No discrete DB_* overrides are set.' : 'DATABASE_URL is not set; nothing to compare.'
      )
    );
  }

  // ---- 10. Credential presence -------------------------------------------
  const hasDbPassword = Boolean(parsedUrl?.hasPassword) || Boolean(input.dbPasswordPresent);
  checks.push(
    check(
      'S10',
      'Database credentials are present',
      hasDbPassword,
      hasDbPassword
        ? 'A database password is configured (value not read or printed by this preflight).'
        : 'No database password was found in DATABASE_URL or DB_PASSWORD.'
    )
  );

  // ---- 11. JWT `ref` claims ----------------------------------------------
  const keyClaims = [
    ['SUPABASE_SERVICE_ROLE_KEY', input.serviceRoleKey],
    ['SUPABASE_ANON_KEY', input.anonKey],
    ['SUPABASE_SECRET_KEY', input.secretKey],
  ] as const;
  const claimProblems: string[] = [];
  const claimFindings: string[] = [];
  for (const [name, value] of keyClaims) {
    if (!value) {
      claimFindings.push(`${name}: not set`);
      continue;
    }
    const ref = extractJwtProjectRef(value);
    if (!ref) {
      claimFindings.push(`${name}: opaque key (no JWT ref claim)`);
      continue;
    }
    if (productionRefs.includes(ref)) {
      claimProblems.push(`${name} JWT ref "${ref}" is a production project`);
    } else if (ref !== supabaseRef) {
      claimProblems.push(`${name} JWT ref "${ref}" != staging project "${supabaseRef || 'unknown'}"`);
    } else {
      claimFindings.push(`${name}: ref ${ref}`);
    }
  }
  checks.push(
    check(
      'S11',
      'Supabase key JWT ref claims match staging',
      claimProblems.length === 0,
      claimProblems.length === 0 ? claimFindings.join('; ') : claimProblems.join('; ')
    )
  );

  // ---- 12. TLS verification ----------------------------------------------
  const tlsProblems: string[] = [];
  const tlsFindings: string[] = [
    'TLS certificate verification is mandatory (rejectUnauthorized: true) in config/database.ts.',
  ];
  if (String(input.dbSslInsecureAllowUnverified || '').trim().toLowerCase() === 'true') {
    tlsProblems.push('DB_SSL_INSECURE_ALLOW_UNVERIFIED=true is set; unverified TLS is rejected by the connection layer.');
  }
  const caPathRaw = String(input.dbSslCa || '').trim();
  if (caPathRaw) {
    const resolvedCaPath = path.isAbsolute(caPathRaw)
      ? path.normalize(caPathRaw)
      : path.resolve(BACKEND_ROOT, caPathRaw);
    try {
      const stat = fs.statSync(resolvedCaPath);
      if (!stat.isFile()) throw new Error('not a file');
      const pem = fs.readFileSync(resolvedCaPath, 'utf-8');
      if (!pem.includes('-----BEGIN CERTIFICATE-----') || !pem.includes('-----END CERTIFICATE-----')) {
        throw new Error('missing PEM markers');
      }
      new crypto.X509Certificate(pem);
      tlsFindings.push(`DB_SSL_CA is a readable X.509 PEM certificate (${resolvedCaPath}).`);
    } catch {
      tlsProblems.push(`DB_SSL_CA does not point to a readable PEM X.509 certificate (${resolvedCaPath}).`);
    }
  } else {
    tlsFindings.push('DB_SSL_CA is not set; the system trust store is used.');
  }
  checks.push(
    check('S12', 'TLS certificate verification remains enabled', tlsProblems.length === 0, tlsProblems.length === 0 ? tlsFindings.join(' ') : tlsProblems.join(' '))
  );

  // ---- 13. Baseline repair target ----------------------------------------
  const baselineRef = normalizeProjectRef(input.baselineRepairProjectRef || '');
  let baselineOk = true;
  let baselineDetail = 'BASELINE_REPAIR_PROJECT_REF is not set (baseline repair is disabled).';
  if (baselineRef) {
    if (productionRefs.includes(baselineRef)) {
      baselineOk = false;
      baselineDetail = `BASELINE_REPAIR_PROJECT_REF "${baselineRef}" is a production project.`;
    } else if (baselineRef !== supabaseRef) {
      baselineOk = false;
      baselineDetail = `BASELINE_REPAIR_PROJECT_REF "${baselineRef}" does not match the staging project "${supabaseRef || 'unknown'}".`;
    } else {
      baselineDetail = `BASELINE_REPAIR_PROJECT_REF identifies staging project "${baselineRef}".`;
      warnings.push(
        'Baseline repair only backfills public.schema_migrations on an already production-shaped database. ' +
          'A fresh empty staging project must be built with the normal migration runner, never baseline repair.'
      );
    }
  }
  checks.push(check('S13', 'Baseline repair target is non-production', baselineOk, baselineDetail));

  // ---- 14. Override isolation --------------------------------------------
  checks.push(verifyOverrideIsolation());

  const ok = checks.every(c => c.ok);
  return {
    ok,
    checks,
    warnings,
    stagingProjectRef: supabaseRef,
    databaseHost: host || '(unset)',
    databaseUser: user || '(unset)',
  };
}

/**
 * Proves that an approved-test override naming the dashboard-confirmed
 * production project, with PRODUCTION_PROJECT_REF unset (the historical
 * fail-open) and every authorization flag set, is still rejected before any
 * client is created. Restores the process environment afterwards.
 */
export function verifyOverrideIsolation(): PreflightCheck {
  const managed = [
    'NODE_ENV',
    'SUPABASE_URL',
    'APPROVED_TEST_PROJECT_REF',
    'PRODUCTION_PROJECT_REF',
    'TEST_EXECUTION_AUTHORIZED',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_ANON_KEY',
    'SUPABASE_SECRET_KEY',
  ];
  const saved = new Map<string, string | undefined>();
  for (const key of managed) saved.set(key, process.env[key]);

  const prodRef = KNOWN_PRODUCTION_PROJECT_REFS[0];
  try {
    process.env.NODE_ENV = 'development';
    process.env.TEST_EXECUTION_AUTHORIZED = 'true';
    process.env.SUPABASE_URL = `https://${prodRef}.supabase.co`;
    process.env.APPROVED_TEST_PROJECT_REF = prodRef;
    delete process.env.PRODUCTION_PROJECT_REF;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SECRET_KEY;

    try {
      validateAndExtractSupabaseUrl(process.env.SUPABASE_URL, { policy: 'migration_test' });
      return check(
        'S14',
        'Environment overrides cannot redirect staging to production',
        false,
        'An approved-test override naming the production project was accepted; the guard has regressed.'
      );
    } catch (err: any) {
      const message = String(err?.message || err);
      const rejectsProduction = /CRITICAL DATABASE GUARD REJECTION/.test(message) && /PRODUCTION/.test(message);
      return check(
        'S14',
        'Environment overrides cannot redirect staging to production',
        rejectsProduction,
        rejectsProduction
          ? `Override to "${prodRef}" rejected with a critical database guard rejection.`
          : `Override rejected for an unexpected reason: ${message}`
      );
    }
  } finally {
    for (const key of managed) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function readInputFromProcess(): StagingPreflightInput {
  return {
    nodeEnv: process.env.NODE_ENV || '',
    supabaseUrl: process.env.SUPABASE_URL || '',
    approvedTestProjectRef: process.env.APPROVED_TEST_PROJECT_REF || '',
    productionProjectRef: process.env.PRODUCTION_PROJECT_REF || '',
    baselineRepairProjectRef: process.env.BASELINE_REPAIR_PROJECT_REF || '',
    databaseUrl: process.env.DATABASE_URL || '',
    dbHost: process.env.DB_HOST || process.env.PGHOST || '',
    dbPort: process.env.DB_PORT || process.env.PGPORT || '',
    dbUser: process.env.DB_USER || process.env.PGUSER || '',
    dbPasswordPresent: Boolean(process.env.DB_PASSWORD || process.env.PGPASSWORD),
    dbName: process.env.DB_NAME || process.env.PGDATABASE || '',
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    anonKey: process.env.SUPABASE_ANON_KEY || '',
    secretKey: process.env.SUPABASE_SECRET_KEY || '',
    dbSslCa: process.env.DB_SSL_CA || '',
    dbSslInsecureAllowUnverified: process.env.DB_SSL_INSECURE_ALLOW_UNVERIFIED || '',
  };
}

function printReport(report: StagingPreflightReport): void {
  console.log('========================================================================');
  console.log(' MEDITRACK PHASE 4.8 — STAGING IDENTITY PREFLIGHT (READ-ONLY)');
  console.log(' No database or network connection is opened. No secret is printed.');
  console.log('========================================================================\n');

  for (const c of report.checks) {
    console.log(`[${c.ok ? 'PASS' : 'FAIL'}] ${c.id} ${c.title}`);
    console.log(`       ${c.detail}`);
  }

  console.log('\nTarget summary:');
  console.log(`  Staging project: ${report.stagingProjectRef || '(unresolved)'}`);
  console.log(`  Database host:   ${report.databaseHost}`);
  console.log(`  Database user:   ${report.databaseUser}`);

  if (report.warnings.length > 0) {
    console.log('\nWarnings:');
    for (const w of report.warnings) console.log(`  - ${w}`);
  }

  const passed = report.checks.filter(c => c.ok).length;
  const failed = report.checks.length - passed;
  console.log('\n========================================================================');
  console.log(` STAGING PREFLIGHT RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log(
    report.ok
      ? ' RESULT: IDENTITY VERIFIED (read-only). Staging execution still requires explicit authorization.'
      : ' RESULT: BLOCKED — fix every FAIL before any staging command.'
  );
  console.log('========================================================================\n');
}

if (require.main === module) {
  const report = verifyStagingIdentity(readInputFromProcess());
  printReport(report);
  if (!report.ok) process.exit(1);
}
