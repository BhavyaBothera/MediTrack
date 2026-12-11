import { env } from '../config/env';

export type SupabasePolicyMode = 'application' | 'migration_test';

export interface SupabaseUrlValidationOptions {
  policy?: SupabasePolicyMode;
  expectedProjectRef?: string;
  approvedProjectRefs?: string[];
  allowLocalDevelopment?: boolean;
}

export interface ValidatedSupabaseUrl {
  projectRef: string;
  validatedUrl: string;
}

/**
 * Project references confirmed by the Supabase dashboard as MAIN PRODUCTION.
 *
 * These are treated as production UNCONDITIONALLY: regardless of NODE_ENV,
 * regardless of PRODUCTION_PROJECT_REF being unset, and regardless of which
 * environment variable (APPROVED_TEST_PROJECT_REF, SUPABASE_PROJECT_REF,
 * DATABASE_URL, DB_HOST, DB_USER, JWT `ref` claim, or a CLI flag) names them.
 * Removing or weakening this list is a security regression.
 */
export const KNOWN_PRODUCTION_PROJECT_REFS: readonly string[] = ['zadepztpubocvhjivlvj'] as const;

/** Normalizes a project reference for case-insensitive comparison. */
export function normalizeProjectRef(projectRef: string): string {
  return String(projectRef || '').trim().toLowerCase();
}

/**
 * Returns every production project reference the guard must reject for
 * migration/test/destructive operations: the hardcoded dashboard-confirmed
 * list plus any explicitly configured PRODUCTION_PROJECT_REF entries.
 */
export function getProductionProjectRefs(): string[] {
  const configured = (process.env.PRODUCTION_PROJECT_REF || env.PRODUCTION_PROJECT_REF || '')
    .split(',')
    .map(normalizeProjectRef)
    .filter(Boolean);
  return Array.from(new Set([...KNOWN_PRODUCTION_PROJECT_REFS.map(normalizeProjectRef), ...configured]));
}

/** True when the project reference is a known/configured production project. */
export function isKnownProductionProjectRef(projectRef: string): boolean {
  return getProductionProjectRefs().includes(normalizeProjectRef(projectRef));
}

/**
 * Validates the complete SUPABASE_URL according to strict security invariants
 * and policy separation.
 *
 * Enforces:
 * 1. Complete URL validation, not just first hostname segment.
 * 2. Require HTTPS for remote Supabase connections.
 * 3. Require exact approved Supabase hostname pattern: https://<project_ref>.supabase.co
 * 4. Reject arbitrary domains (<ref>.attacker.com, <ref>.example.org, attacker-<ref>.supabase.co).
 * 5. Reject URLs with embedded credentials (user:pass@...) or custom ports.
 * 6. Reject sub-paths, query parameters, or hash fragments.
 * 7. Policy Separation:
 *    - 'application' policy:
 *      - Requires explicitly configured expected project reference (fail closed if missing/malformed).
 *      - Matches URL project reference against expected project reference.
 *      - Permits explicitly configured production project when running in legitimate production mode (NODE_ENV=production).
 *      - Rejects production project reference when running in non-production environments.
 *    - 'migration_test' policy:
 *      - Unconditionally rejects known production project references (dashboard-confirmed)
 *        and configured PRODUCTION_PROJECT_REF entries regardless of NODE_ENV.
 *      - Requires explicit test authorization (TEST_EXECUTION_AUTHORIZED=true).
 *      - Requires and validates against approved test project reference.
 * 8. Explicit local-development mode only if explicitly enabled in non-production.
 */
export function validateAndExtractSupabaseUrl(
  supabaseUrl?: string,
  options?: SupabaseUrlValidationOptions
): ValidatedSupabaseUrl {
  if (!supabaseUrl || supabaseUrl.trim() === '') {
    throw new Error(
      '[CONFIGURATION REJECTION] SUPABASE_URL is not configured. An explicit, valid Supabase URL is required.'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(supabaseUrl.trim());
  } catch {
    throw new Error(
      `[CONFIGURATION REJECTION] Malformed SUPABASE_URL ("${supabaseUrl}"). Must be a valid absolute URL.`
    );
  }

  // Reject embedded credentials
  if (parsed.username || parsed.password) {
    throw new Error(
      `[CONFIGURATION REJECTION] SUPABASE_URL must not contain embedded username or password credentials.`
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  const currentEnv = (process.env.NODE_ENV || env.NODE_ENV || 'development').toLowerCase();
  const isProd = currentEnv === 'production';

  // Local development handling
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(hostname);
  if (isLocal) {
    const isLocalAllowed =
      options?.allowLocalDevelopment ||
      (process.env.ALLOW_LOCAL_SUPABASE === 'true' && !isProd);

    if (!isLocalAllowed) {
      throw new Error(
        `[CONFIGURATION REJECTION] Localhost/loopback SUPABASE_URL ("${supabaseUrl}") is not permitted for remote Supabase execution. ` +
        `Set ALLOW_LOCAL_SUPABASE=true in non-production environment if local Supabase emulator is intended.`
      );
    }

    return {
      projectRef: 'local-supabase',
      validatedUrl: `${parsed.protocol}//${parsed.host}`
    };
  }

  // Remote Supabase connections strictly require HTTPS
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `[CONFIGURATION REJECTION] Insecure protocol ("${parsed.protocol}") in SUPABASE_URL ("${supabaseUrl}"). Remote Supabase connections strictly require HTTPS.`
    );
  }

  // Reject unexpected custom ports for remote Supabase
  if (parsed.port && parsed.port !== '443') {
    throw new Error(
      `[CONFIGURATION REJECTION] Unexpected port ("${parsed.port}") in SUPABASE_URL ("${supabaseUrl}"). Standard remote Supabase URLs must not specify custom ports.`
    );
  }

  // Reject unexpected paths, query parameters, or hash fragments
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(
      `[CONFIGURATION REJECTION] Unexpected path ("${parsed.pathname}") in SUPABASE_URL ("${supabaseUrl}"). Remote Supabase URLs must not include sub-paths.`
    );
  }

  if (parsed.search || parsed.hash) {
    throw new Error(
      `[CONFIGURATION REJECTION] SUPABASE_URL must not include query parameters or hash fragments.`
    );
  }

  // Exact hostname pattern: <project_ref>.supabase.co
  const match = hostname.match(/^([a-z0-9_-]+)\.supabase\.co$/);
  if (!match) {
    throw new Error(
      `[CONFIGURATION REJECTION] Invalid SUPABASE_URL hostname ("${parsed.hostname}"). Remote Supabase URLs must strictly match "https://<project_ref>.supabase.co".`
    );
  }

  const currentProjectRef = match[1];
  const policy: SupabasePolicyMode = options?.policy || 'application';

  const productionRefs = getProductionProjectRefs();

  const isDesignatedProduction =
    productionRefs.length > 0 && productionRefs.includes(currentProjectRef.toLowerCase());

  // =========================================================================
  // Policy 1: Migration & Test Policy
  // =========================================================================
  if (policy === 'migration_test') {
    // 1. Unconditionally reject production database targets regardless of NODE_ENV
    if (isDesignatedProduction) {
      throw new Error(
        `[CRITICAL DATABASE GUARD REJECTION] Target database "${currentProjectRef}" in SUPABASE_URL is explicitly designated as PRODUCTION. ` +
        `Migrations and test operations against production databases are unconditionally prohibited.`
      );
    }

    // 2. Require explicit test authorization
    if (process.env.TEST_EXECUTION_AUTHORIZED !== 'true') {
      throw new Error(
        `[AUTHORIZATION REJECTION] Test and migration operations require an explicit authorization flag ` +
        `(TEST_EXECUTION_AUTHORIZED=true). Refusing execution without authorization.`
      );
    }

    // 3. Validate against approved test reference list
    const rawApprovedRefs = options?.approvedProjectRefs ||
      (process.env.APPROVED_TEST_PROJECT_REF || env.APPROVED_TEST_PROJECT_REF || '')
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);

    if (rawApprovedRefs.length === 0) {
      throw new Error(
        `[CONFIGURATION REJECTION] APPROVED_TEST_PROJECT_REF is not configured. ` +
        `Refusing to execute migration/test operations without an explicit approved test database identifier.`
      );
    }

    if (!rawApprovedRefs.includes(currentProjectRef.toLowerCase())) {
      throw new Error(
        `[DATABASE TARGET REJECTION] Database project "${currentProjectRef}" extracted from SUPABASE_URL is NOT in the approved test database list ([${rawApprovedRefs.join(', ')}]).`
      );
    }

    // 4. If explicit expected project ref is passed, verify exact match
    if (options?.expectedProjectRef && options.expectedProjectRef.trim().toLowerCase() !== currentProjectRef.toLowerCase()) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Database project "${currentProjectRef}" extracted from SUPABASE_URL ` +
        `does not match expected project "${options.expectedProjectRef}".`
      );
    }

    return {
      projectRef: currentProjectRef,
      validatedUrl: `https://${currentProjectRef}.supabase.co`
    };
  }

  // =========================================================================
  // Policy 2: Application Runtime Policy
  // =========================================================================
  if (isProd) {
    // 1. In production mode (NODE_ENV=production), require a non-empty, valid PRODUCTION_PROJECT_REF
    const prodRef = (process.env.PRODUCTION_PROJECT_REF || env.PRODUCTION_PROJECT_REF || '').trim();

    if (!prodRef) {
      throw new Error(
        `[CONFIGURATION REJECTION] In production mode (NODE_ENV=production), PRODUCTION_PROJECT_REF is strictly required and cannot be empty. ` +
        `SUPABASE_PROJECT_REF or APPROVED_TEST_PROJECT_REF cannot substitute for the production reference.`
      );
    }

    if (!/^[a-z0-9_-]+$/i.test(prodRef)) {
      throw new Error(
        `[CONFIGURATION REJECTION] Malformed PRODUCTION_PROJECT_REF ("${prodRef}"). Must be alphanumeric.`
      );
    }

    // 2. Reject if SUPABASE_PROJECT_REF is configured and mismatches PRODUCTION_PROJECT_REF
    const configuredSupabaseRef = (process.env.SUPABASE_PROJECT_REF || env.SUPABASE_PROJECT_REF || '').trim();
    if (configuredSupabaseRef && configuredSupabaseRef.toLowerCase() !== prodRef.toLowerCase()) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Configured SUPABASE_PROJECT_REF ("${configuredSupabaseRef}") ` +
        `does not match PRODUCTION_PROJECT_REF ("${prodRef}") in production mode. ` +
        `SUPABASE_PROJECT_REF cannot substitute for or override PRODUCTION_PROJECT_REF in production.`
      );
    }

    // 3. Reject if options.expectedProjectRef was explicitly passed and mismatches PRODUCTION_PROJECT_REF
    if (options?.expectedProjectRef !== undefined) {
      const explicitExpected = options.expectedProjectRef.trim();
      if (!explicitExpected) {
        throw new Error(
          `[CONFIGURATION REJECTION] In production mode (NODE_ENV=production), expectedProjectRef cannot be empty. ` +
          `It must match PRODUCTION_PROJECT_REF ("${prodRef}").`
        );
      }
      if (explicitExpected.toLowerCase() !== prodRef.toLowerCase()) {
        throw new Error(
          `[DATABASE TARGET MISMATCH] Explicit expectedProjectRef ("${explicitExpected}") ` +
          `does not match PRODUCTION_PROJECT_REF ("${prodRef}") in production mode.`
        );
      }
    }

    // 4. Require the URL hostname's project reference to match PRODUCTION_PROJECT_REF exactly
    if (currentProjectRef.toLowerCase() !== prodRef.toLowerCase()) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Database project "${currentProjectRef}" in SUPABASE_URL ` +
        `does not match required production target PRODUCTION_PROJECT_REF ("${prodRef}").`
      );
    }
  } else {
    // Non-production mode (development / test application runtime)
    // 1. In non-production, connecting to production database is strictly prohibited
    if (isDesignatedProduction) {
      throw new Error(
        `[CRITICAL DATABASE GUARD REJECTION] Target database "${currentProjectRef}" in SUPABASE_URL is explicitly designated as PRODUCTION, ` +
        `but current environment (NODE_ENV=${currentEnv}) is NOT production. Refusing to connect non-production application to production database.`
      );
    }

    // 2. Non-production requires an explicitly configured expected project reference
    const expectedRef = (
      options?.expectedProjectRef !== undefined
        ? options.expectedProjectRef
        : (process.env.SUPABASE_PROJECT_REF ||
           env.SUPABASE_PROJECT_REF ||
           process.env.APPROVED_TEST_PROJECT_REF ||
           env.APPROVED_TEST_PROJECT_REF)
    )?.trim();

    if (!expectedRef || expectedRef === '') {
      throw new Error(
        `[CONFIGURATION REJECTION] No expected Supabase project reference configured for application runtime. ` +
        `An explicit expected project reference is required before initializing Supabase clients ` +
        `(configure SUPABASE_PROJECT_REF, or APPROVED_TEST_PROJECT_REF).`
      );
    }

    // Validate format of expected project ref
    if (!/^[a-z0-9_-]+$/i.test(expectedRef)) {
      throw new Error(
        `[CONFIGURATION REJECTION] Malformed expected Supabase project reference ("${expectedRef}"). Must be alphanumeric.`
      );
    }

    // Target database must exactly match expected project reference
    if (currentProjectRef.toLowerCase() !== expectedRef.toLowerCase()) {
      throw new Error(
        `[DATABASE TARGET MISMATCH] Database project "${currentProjectRef}" in SUPABASE_URL ` +
        `does not match explicitly configured expected project reference ("${expectedRef}").`
      );
    }

    // Validate against approved test reference list if explicitly provided in options
    if (options?.approvedProjectRefs && options.approvedProjectRefs.length > 0) {
      const approvedList = options.approvedProjectRefs.map(r => r.toLowerCase());
      if (!approvedList.includes(currentProjectRef.toLowerCase())) {
        throw new Error(
          `[DATABASE TARGET REJECTION] Database project "${currentProjectRef}" extracted from SUPABASE_URL is NOT in the approved test database list ([${approvedList.join(', ')}]).`
        );
      }
    }
  }

  return {
    projectRef: currentProjectRef,
    validatedUrl: `https://${currentProjectRef}.supabase.co`
  };
}

/**
 * Extracts the Supabase project reference from a JWT `ref` claim without
 * verifying the signature (the signature is validated by Supabase itself).
 * Returns an empty string for malformed or absent tokens. Secrets are never logged.
 */
export function extractJwtProjectRef(token?: string): string {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    return typeof payload?.ref === 'string' ? normalizeProjectRef(payload.ref) : '';
  } catch {
    return '';
  }
}

/**
 * Extracts and strictly validates the Supabase project reference from a URL.
 * e.g., "https://zadepztpubocvhjivlvj.supabase.co" -> "zadepztpubocvhjivlvj"
 * Returns empty string if the URL is invalid, insecure, or fails strict validation.
 */
export function extractProjectRef(supabaseUrl?: string): string {
  if (!supabaseUrl) return '';
  try {
    const parsed = new URL(supabaseUrl.trim());
    if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase())) {
      return '';
    }
    const match = parsed.hostname.toLowerCase().match(/^([a-z0-9_-]+)\.supabase\.co$/);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

/**
 * Asserts that the current runtime environment and target database are
 * strictly verified and approved for destructive or test operations.
 *
 * Enforces:
 * 1. NODE_ENV must NOT be 'production'.
 * 2. Explicit test authorization flag must be present.
 * 3. Target database project ref must match an approved test project.
 * 4. Target database project ref must NOT match known production project identifiers.
 * 5. NODE_ENV=development CANNOT bypass the production-database guard.
 *
 * @param operationName The name of the script or action being guarded.
 */
export function assertSafeExecutionEnvironment(operationName: string): void {
  const currentEnv = (process.env.NODE_ENV || env.NODE_ENV || 'development').toLowerCase();

  // 1. Prohibit running in production mode
  if (currentEnv === 'production') {
    const errorMsg =
      `[CRITICAL SECURITY REJECTION] Dangerous operation "${operationName}" was blocked! ` +
      `Executing destructive scripts, resets, or mock seeds against a PRODUCTION environment ` +
      `(NODE_ENV=production) is strictly prohibited by MediTrack security policy.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  // 2. Require explicit operator authorization flag (TEST_EXECUTION_AUTHORIZED=true)
  const isExplicitlyAuthorized = process.env.TEST_EXECUTION_AUTHORIZED === 'true';

  if (!isExplicitlyAuthorized) {
    const errorMsg =
      `[AUTHORIZATION REJECTION] Operation "${operationName}" was blocked! ` +
      `Test and destructive operations require an explicit authorization flag ` +
      `(TEST_EXECUTION_AUTHORIZED=true). Passing alternate flags or CLI arguments ` +
      `is strictly rejected by MediTrack security policy.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  // 3. Validate APPROVED_TEST_PROJECT_REF presence
  const rawApprovedRefs = process.env.APPROVED_TEST_PROJECT_REF || env.APPROVED_TEST_PROJECT_REF || '';
  if (!rawApprovedRefs || rawApprovedRefs.trim() === '') {
    const errorMsg =
      `[CONFIGURATION REJECTION] Operation "${operationName}" was blocked! ` +
      `APPROVED_TEST_PROJECT_REF is not configured. Refusing to execute without an explicit approved test database identifier.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  // 4. Validate target database configuration and project reference under migration_test policy
  const targetUrl = process.env.SUPABASE_URL || env.SUPABASE_URL;
  let currentProjectRef: string;
  try {
    const validated = validateAndExtractSupabaseUrl(targetUrl, { policy: 'migration_test' });
    currentProjectRef = validated.projectRef;
  } catch (err: any) {
    const errorMsg = `[CONFIGURATION REJECTION] Operation "${operationName}" was blocked! ${err.message}`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  // 5. Supabase API keys must belong to the same project as the URL. A stale
  // production key alongside a staging URL is a configuration mismatch and is
  // rejected before any client is initialized. Absent keys are allowed here
  // because not every caller needs API-key access.
  for (const keyName of ['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_SECRET_KEY'] as const) {
    const jwtRef = extractJwtProjectRef(process.env[keyName]);
    if (jwtRef && jwtRef !== currentProjectRef.toLowerCase()) {
      const errorMsg =
        `[DATABASE TARGET MISMATCH] Operation "${operationName}" was blocked! ` +
        `${keyName} JWT ref claim identifies project "${jwtRef}", but SUPABASE_URL targets "${currentProjectRef}".`;
      console.error(`\n🚨 ${errorMsg}\n`);
      throw new Error(errorMsg);
    }
  }

  console.log(
    `[Environment Guard] Verified safe environment for "${operationName}" ` +
    `(NODE_ENV=${currentEnv}, DB Project=${currentProjectRef}).`
  );
}

/**
 * Returns true if currently running in production mode.
 */
export function isProduction(): boolean {
  return Boolean(
    (env.NODE_ENV && env.NODE_ENV.toLowerCase() === 'production') ||
    (process.env.NODE_ENV && process.env.NODE_ENV.toLowerCase() === 'production')
  );
}
