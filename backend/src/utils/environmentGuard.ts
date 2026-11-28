import { env } from '../config/env';

export interface SupabaseUrlValidationOptions {
  approvedProjectRefs?: string[];
  allowLocalDevelopment?: boolean;
}

export interface ValidatedSupabaseUrl {
  projectRef: string;
  validatedUrl: string;
}

/**
 * Validates the complete SUPABASE_URL according to strict security invariants.
 *
 * Enforces:
 * 1. Complete URL validation, not just first hostname segment.
 * 2. Require HTTPS for remote Supabase connections.
 * 3. Require exact approved Supabase hostname pattern: https://<project_ref>.supabase.co
 * 4. Reject arbitrary domains (<ref>.attacker.com, <ref>.example.org, attacker-<ref>.supabase.co).
 * 5. Reject URLs with embedded credentials (user:pass@...) or custom ports.
 * 6. Reject sub-paths, query parameters, or hash fragments.
 * 7. Validate project reference against approved test list and reject production identifiers.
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

  // Local development handling
  const isLocal = ['localhost', '127.0.0.1', '::1'].includes(hostname);
  if (isLocal) {
    const isLocalAllowed =
      options?.allowLocalDevelopment ||
      (process.env.ALLOW_LOCAL_SUPABASE === 'true' &&
        (process.env.NODE_ENV || env.NODE_ENV || '').toLowerCase() !== 'production');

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

  // Validate against production project reference
  const productionRefs = (process.env.PRODUCTION_PROJECT_REF || env.PRODUCTION_PROJECT_REF || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  if (productionRefs.length > 0 && productionRefs.includes(currentProjectRef.toLowerCase())) {
    throw new Error(
      `[CRITICAL DATABASE GUARD REJECTION] Target database "${currentProjectRef}" in SUPABASE_URL is explicitly designated as PRODUCTION.`
    );
  }

  // Validate against approved test reference list if provided
  const rawApprovedRefs = options?.approvedProjectRefs ||
    (process.env.APPROVED_TEST_PROJECT_REF || env.APPROVED_TEST_PROJECT_REF || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);

  if (rawApprovedRefs.length > 0 && !rawApprovedRefs.includes(currentProjectRef.toLowerCase())) {
    throw new Error(
      `[DATABASE TARGET REJECTION] Database project "${currentProjectRef}" extracted from SUPABASE_URL is NOT in the approved test database list ([${rawApprovedRefs.join(', ')}]).`
    );
  }

  return {
    projectRef: currentProjectRef,
    validatedUrl: `https://${currentProjectRef}.supabase.co`
  };
}

/**
 * Extracts and strictly validates the Supabase project reference from a URL.
 * e.g., "https://zadepztpubocvhjivlvj.supabase.co" -> "zadepztpubocvhjivlvj"
 * Returns empty string if the URL is invalid, insecure, or fails strict validation.
 */
export function extractProjectRef(supabaseUrl?: string): string {
  if (!supabaseUrl) return '';
  try {
    const { projectRef } = validateAndExtractSupabaseUrl(supabaseUrl);
    return projectRef;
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

  // 3 & 4. Validate target database configuration and project reference
  const targetUrl = process.env.SUPABASE_URL || env.SUPABASE_URL;
  let currentProjectRef: string;
  try {
    const validated = validateAndExtractSupabaseUrl(targetUrl);
    currentProjectRef = validated.projectRef;
  } catch (err: any) {
    const errorMsg = `[CONFIGURATION REJECTION] Operation "${operationName}" was blocked! ${err.message}`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  const rawApprovedRefs = process.env.APPROVED_TEST_PROJECT_REF || env.APPROVED_TEST_PROJECT_REF || '';
  if (!rawApprovedRefs || rawApprovedRefs.trim() === '') {
    const errorMsg =
      `[CONFIGURATION REJECTION] Operation "${operationName}" was blocked! ` +
      `APPROVED_TEST_PROJECT_REF is not configured. Refusing to execute without an explicit approved test database identifier.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  const approvedRefs = rawApprovedRefs
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  if (approvedRefs.length === 0) {
    const errorMsg =
      `[CONFIGURATION REJECTION] Operation "${operationName}" was blocked! ` +
      `No valid project references found in APPROVED_TEST_PROJECT_REF. Execution blocked.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  const productionRefs = (process.env.PRODUCTION_PROJECT_REF || env.PRODUCTION_PROJECT_REF || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);

  // If matches production ref, reject IMMEDIATELY regardless of NODE_ENV!
  if (productionRefs.length > 0 && productionRefs.includes(currentProjectRef.toLowerCase())) {
    const errorMsg =
      `[CRITICAL DATABASE GUARD REJECTION] Operation "${operationName}" was blocked! ` +
      `Target database "${currentProjectRef}" is explicitly designated as PRODUCTION. ` +
      `NODE_ENV=${currentEnv} cannot bypass this guard.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
  }

  // Target must strictly match approved test list
  if (!approvedRefs.includes(currentProjectRef.toLowerCase())) {
    const errorMsg =
      `[DATABASE TARGET REJECTION] Operation "${operationName}" was blocked! ` +
      `Database project "${currentProjectRef || 'unknown'}" is NOT in the approved test database list ` +
      `([${approvedRefs.join(', ')}]). Refusing to execute against unapproved database.`;
    console.error(`\n🚨 ${errorMsg}\n`);
    throw new Error(errorMsg);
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
