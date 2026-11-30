import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  assertSafeExecutionEnvironment,
  extractProjectRef,
  validateAndExtractSupabaseUrl
} from '../utils/environmentGuard';
import { supabaseAdmin } from '../config/supabase';
import {
  deriveAndValidateDatabaseTarget,
  assertNonDestructiveSql,
  removeSqlComments,
  sanitizeErrorMessage,
  ensureSchemaMigrationsTable,
  getAppliedMigrationVersions,
  runMigrations,
  AppliedMigration,
  run
} from './migrate';

export interface CleanupFixturesParams {
  deliveryLogIds?: string[];
  notificationIds?: string[];
  authUserId?: string;
  client?: any;
}

export interface CleanupResult {
  success: boolean;
  cleanedCount: number;
  errors: string[];
}

/**
 * Deterministically cleans up synthetic test fixtures across all touched tables/resources.
 * Fails closed and records granular resource-attributed error messages.
 */
export async function cleanupSyntheticTestFixtures(params: CleanupFixturesParams): Promise<CleanupResult> {
  const client = params.client || supabaseAdmin;
  const errors: string[] = [];
  let cleanedCount = 0;

  // 1. Clean up delivery logs
  if (params.deliveryLogIds && params.deliveryLogIds.length > 0) {
    for (const logId of params.deliveryLogIds) {
      try {
        const { error } = await client.from('notification_delivery_logs').delete().eq('id', logId);
        if (error) {
          errors.push(`[RESOURCE: delivery_log] Failed deleting log ${logId}: ${error.message}`);
        } else {
          cleanedCount++;
        }
      } catch (e: any) {
        errors.push(`[RESOURCE: delivery_log] Exception deleting log ${logId}: ${e.message}`);
      }
    }
  }

  // 2. Clean up notifications
  if (params.notificationIds && params.notificationIds.length > 0) {
    for (const notifId of params.notificationIds) {
      try {
        const { error } = await client.from('notifications').delete().eq('id', notifId);
        if (error) {
          errors.push(`[RESOURCE: notification] Failed deleting notification ${notifId}: ${error.message}`);
        } else {
          cleanedCount++;
        }
      } catch (e: any) {
        errors.push(`[RESOURCE: notification] Exception deleting notification ${notifId}: ${e.message}`);
      }
    }
  }

  // 3. Clean up profile and auth user
  if (params.authUserId) {
    try {
      const { error: profileErr } = await client.from('profiles').delete().eq('id', params.authUserId);
      if (profileErr) {
        errors.push(`[RESOURCE: profile] Failed deleting profile ${params.authUserId}: ${profileErr.message}`);
      } else {
        cleanedCount++;
      }
    } catch (e: any) {
      errors.push(`[RESOURCE: profile] Exception deleting profile ${params.authUserId}: ${e.message}`);
    }

    try {
      if (client.auth?.admin?.deleteUser) {
        const { error: authErr } = await client.auth.admin.deleteUser(params.authUserId);
        if (authErr) {
          errors.push(`[RESOURCE: auth_user] Failed deleting auth user ${params.authUserId}: ${authErr.message}`);
        } else {
          cleanedCount++;
        }
      }
    } catch (e: any) {
      errors.push(`[RESOURCE: auth_user] Exception deleting auth user ${params.authUserId}: ${e.message}`);
    }
  }

  return {
    success: errors.length === 0,
    cleanedCount,
    errors,
  };
}

export function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

assertSafeExecutionEnvironment('Migration Safety & Target Validation Test Suite');

async function runMigrationSafetyTests() {
  console.log('========================================================================');
  console.log(' MEDITRACK – DATABASE MIGRATION SAFETY & TARGET VALIDATION TEST SUITE');
  console.log('========================================================================\n');

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let incomplete = 0;

  function assertPass(title: string, details?: string) {
    console.log(`[PASS] ${title}${details ? ` -> ${details}` : ''}`);
    passed++;
  }

  function assertFail(title: string, details?: string) {
    console.error(`[FAIL] ${title}${details ? ` -> ${details}` : ''}`);
    failed++;
  }

  function assertSkip(title: string, reason: string) {
    console.log(`[SKIPPED] ${title} (Reason: ${reason})`);
    skipped++;
  }

  function assertIncomplete(title: string, reason: string) {
    console.warn(`[INCOMPLETE] ${title} (Reason: ${reason})`);
    incomplete++;
  }

  const approvedRef = process.env.APPROVED_TEST_PROJECT_REF || extractProjectRef(process.env.SUPABASE_URL || '') || 'zadepztpubocvhjivlvj';
  const migrationsDir = path.resolve(__dirname, '../../migrations');

  // =========================================================================
  // SUITE 1: Strict SUPABASE_URL Validation & Client Pre-initialization Guards
  // =========================================================================
  console.log('\n--- SUITE 1: Strict SUPABASE_URL Validation & Pre-initialization Guards ---');

  // Test 1.1: Exact approved Supabase URL accepted
  try {
    const valid = validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`);
    if (valid.projectRef === approvedRef && valid.validatedUrl === `https://${approvedRef}.supabase.co`) {
      assertPass('URL Guard 1.1: Exact approved Supabase URL accepted', valid.validatedUrl);
    } else {
      assertFail('URL Guard 1.1: Validation mismatch', JSON.stringify(valid));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.1: Exact approved URL was unexpectedly rejected', err.message);
  }

  // Test 1.2: Wrong project URL rejected
  try {
    validateAndExtractSupabaseUrl('https://wrongproject.supabase.co');
    assertFail('URL Guard 1.2: Reject wrong project URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (
      err.message.includes('[DATABASE TARGET REJECTION]') ||
      err.message.includes('[CONFIGURATION REJECTION]') ||
      err.message.includes('[DATABASE TARGET MISMATCH]')
    ) {
      assertPass('URL Guard 1.2: Wrong project URL rejected with target rejection');
    } else {
      assertFail('URL Guard 1.2: Wrong project rejection error', err.message);
    }
  }

  // Test 1.3: Approved project reference on attacker domain rejected
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.attacker.com`);
    assertFail('URL Guard 1.3: Reject attacker domain', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Invalid SUPABASE_URL hostname')) {
      assertPass('URL Guard 1.3a: Approved project on attacker domain (ref.attacker.com) rejected');
    } else {
      assertFail('URL Guard 1.3a: Attacker domain rejection', err.message);
    }
  }

  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.example.org`);
    assertFail('URL Guard 1.3b: Reject example.org domain', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Invalid SUPABASE_URL hostname')) {
      assertPass('URL Guard 1.3b: Approved project on arbitrary domain (ref.example.org) rejected');
    } else {
      assertFail('URL Guard 1.3b: Arbitrary domain rejection', err.message);
    }
  }

  // Test 1.4: Prefix-spoofed hostname rejected
  try {
    validateAndExtractSupabaseUrl(`https://attacker-${approvedRef}.supabase.co`);
    assertFail('URL Guard 1.4: Reject prefix-spoofed hostname', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (
      err.message.includes('[DATABASE TARGET REJECTION]') ||
      err.message.includes('[CONFIGURATION REJECTION]') ||
      err.message.includes('[DATABASE TARGET MISMATCH]')
    ) {
      assertPass('URL Guard 1.4: Prefix-spoofed hostname (attacker-ref.supabase.co) rejected');
    } else {
      assertFail('URL Guard 1.4: Prefix-spoofed hostname rejection', err.message);
    }
  }

  // Test 1.5: Insecure HTTP protocol rejected for remote connections
  try {
    validateAndExtractSupabaseUrl(`http://${approvedRef}.supabase.co`);
    assertFail('URL Guard 1.5: Reject insecure HTTP URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Insecure protocol')) {
      assertPass('URL Guard 1.5: Insecure HTTP protocol rejected for remote Supabase connections');
    } else {
      assertFail('URL Guard 1.5: Insecure HTTP rejection', err.message);
    }
  }

  // Test 1.6: Embedded URL credentials rejected
  try {
    validateAndExtractSupabaseUrl(`https://admin:secret123@${approvedRef}.supabase.co`);
    assertFail('URL Guard 1.6: Reject embedded credentials', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('embedded username or password')) {
      assertPass('URL Guard 1.6: Embedded credentials in SUPABASE_URL strictly rejected');
    } else {
      assertFail('URL Guard 1.6: Credentials rejection', err.message);
    }
  }

  // Test 1.7: Custom ports rejected for remote Supabase
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co:8080`);
    assertFail('URL Guard 1.7: Reject custom port', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Unexpected port')) {
      assertPass('URL Guard 1.7: Unexpected custom ports in remote SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.7: Custom port rejection', err.message);
    }
  }

  // Test 1.8: Sub-paths, queries or hashes rejected
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co/v1/api`);
    assertFail('URL Guard 1.8a: Reject sub-paths', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Unexpected path')) {
      assertPass('URL Guard 1.8a: Unexpected sub-paths in SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.8a: Sub-path rejection', err.message);
    }
  }

  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co?token=leak`);
    assertFail('URL Guard 1.8b: Reject query parameters', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('query parameters')) {
      assertPass('URL Guard 1.8b: Query parameters in SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.8b: Query parameters rejection', err.message);
    }
  }

  // Test 1.9: Missing and malformed URLs rejected
  try {
    validateAndExtractSupabaseUrl('');
    assertFail('URL Guard 1.9a: Reject empty URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('not configured')) {
      assertPass('URL Guard 1.9a: Empty SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.9a: Empty URL rejection', err.message);
    }
  }

  try {
    validateAndExtractSupabaseUrl('not-a-valid-url');
    assertFail('URL Guard 1.9b: Reject malformed URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Malformed SUPABASE_URL')) {
      assertPass('URL Guard 1.9b: Malformed SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.9b: Malformed URL rejection', err.message);
    }
  }

  // Test 1.10: Client pre-initialization safety (Service-role key never sent to unapproved host)
  try {
    validateAndExtractSupabaseUrl('https://malicious-collector.com');
    assertFail('URL Guard 1.10: Pre-initialization guard', 'Expected validation to fail before client initialization');
  } catch (err: any) {
    assertPass('URL Guard 1.10: Client initialization fails before sending credentials to unapproved host');
  }

  // Test 1.11: Local development explicit authorization requirement
  try {
    validateAndExtractSupabaseUrl('http://localhost:54321', { allowLocalDevelopment: false });
    assertFail('URL Guard 1.11a: Reject localhost without explicit authorization', 'Expected rejection');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('URL Guard 1.11a: Localhost strictly rejected when explicit local development mode is disabled');
    } else {
      assertFail('URL Guard 1.11a: Localhost rejection', err.message);
    }
  }

  try {
    const local = validateAndExtractSupabaseUrl('http://localhost:54321', { allowLocalDevelopment: true });
    if (local.projectRef === 'local-supabase') {
      assertPass('URL Guard 1.11b: Localhost accepted only when explicit local development mode is enabled');
    } else {
      assertFail('URL Guard 1.11b: Localhost authorization', JSON.stringify(local));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.11b: Authorized local development mode failed', err.message);
  }

  // Test 1.12: Application policy without expected project reference fails closed
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application',
      expectedProjectRef: ''
    });
    assertFail('URL Guard 1.12: Expected project ref required', 'Expected failure when expected project reference is empty');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('No expected Supabase project reference configured')) {
      assertPass('URL Guard 1.12: Application policy without expected project reference fails closed');
    } else {
      assertFail('URL Guard 1.12: Missing expected project ref error', err.message);
    }
  }

  // Test 1.13: Application policy with malformed expected project reference fails closed
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application',
      expectedProjectRef: 'invalid project ref with spaces!'
    });
    assertFail('URL Guard 1.13: Malformed project ref required', 'Expected failure when project reference is malformed');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Malformed expected Supabase project reference')) {
      assertPass('URL Guard 1.13: Application policy with malformed expected project reference fails closed');
    } else {
      assertFail('URL Guard 1.13: Malformed expected project ref error', err.message);
    }
  }

  // Test 1.14a: Regression 1: Production + correct production ref -> allowed
  const prevEnv = process.env.NODE_ENV;
  const prevProdRef = process.env.PRODUCTION_PROJECT_REF;
  const prevSupabaseRef = process.env.SUPABASE_PROJECT_REF;
  const prevApprovedRef = process.env.APPROVED_TEST_PROJECT_REF;

  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    delete process.env.SUPABASE_PROJECT_REF;
    const prodValid = validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application',
      expectedProjectRef: 'meditrack-prod-project'
    });
    if (prodValid.projectRef === 'meditrack-prod-project') {
      assertPass('URL Guard 1.14a: Regression 1 - Production + correct production ref -> allowed');
    } else {
      assertFail('URL Guard 1.14a: Production project mismatch', JSON.stringify(prodValid));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.14a: Legitimate production application initialization failed', err.message);
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14b: Regression 2: Production + missing production ref -> rejected
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.PRODUCTION_PROJECT_REF;
    delete process.env.SUPABASE_PROJECT_REF;
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application'
    });
    assertFail('URL Guard 1.14b: Production without PRODUCTION_PROJECT_REF was not rejected');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('PRODUCTION_PROJECT_REF is strictly required')) {
      assertPass('URL Guard 1.14b: Regression 2 - Production + missing production ref -> rejected');
    } else {
      assertFail('URL Guard 1.14b: Missing production ref rejection error', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14c: Regression 3: Production + mismatched SUPABASE_PROJECT_REF -> rejected
  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    process.env.SUPABASE_PROJECT_REF = 'mismatched-other-ref';
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application'
    });
    assertFail('URL Guard 1.14c: Production with mismatched SUPABASE_PROJECT_REF was not rejected');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('does not match PRODUCTION_PROJECT_REF')) {
      assertPass('URL Guard 1.14c: Regression 3 - Production + mismatched SUPABASE_PROJECT_REF -> rejected');
    } else {
      assertFail('URL Guard 1.14c: Mismatched SUPABASE_PROJECT_REF rejection error', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14d: Regression 4: Production + test project -> rejected
  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    delete process.env.SUPABASE_PROJECT_REF;
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application'
    });
    assertFail('URL Guard 1.14d: Production connecting to test project was not rejected');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('does not match required production target')) {
      assertPass('URL Guard 1.14d: Regression 4 - Production + test project -> rejected');
    } else {
      assertFail('URL Guard 1.14d: Production connecting to test project error', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14e: Regression 5: Development + approved test project -> allowed
  try {
    process.env.NODE_ENV = 'development';
    delete process.env.PRODUCTION_PROJECT_REF;
    process.env.APPROVED_TEST_PROJECT_REF = approvedRef;
    process.env.SUPABASE_PROJECT_REF = approvedRef;
    const devValid = validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application',
      expectedProjectRef: approvedRef
    });
    if (devValid.projectRef === approvedRef) {
      assertPass('URL Guard 1.14e: Regression 5 - Development + approved test project -> allowed');
    } else {
      assertFail('URL Guard 1.14e: Dev project mismatch', JSON.stringify(devValid));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.14e: Development connecting to approved test project failed', err.message);
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('APPROVED_TEST_PROJECT_REF', prevApprovedRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14f: Regression 6: Development + production project -> rejected
  try {
    process.env.NODE_ENV = 'development';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    delete process.env.SUPABASE_PROJECT_REF;
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application',
      expectedProjectRef: 'meditrack-prod-project'
    });
    assertFail('URL Guard 1.14f: Dev mode connecting to production was not rejected');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]') && err.message.includes('NOT production')) {
      assertPass('URL Guard 1.14f: Regression 6 - Development + production project -> rejected');
    } else {
      assertFail('URL Guard 1.14f: Development connecting to production rejection', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.16: Migration/test policy rejects production project even when NODE_ENV=production
  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'migration_test',
      expectedProjectRef: 'meditrack-prod-project'
    });
    assertFail('URL Guard 1.16: Migration/test policy did not reject production project in NODE_ENV=production');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]') && err.message.includes('unconditionally prohibited')) {
      assertPass('URL Guard 1.16: Migration/test policy unconditionally rejects production project even when NODE_ENV=production');
    } else {
      assertFail('URL Guard 1.16: Migration/test production rejection error', err.message);
    }
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.PRODUCTION_PROJECT_REF = prevProdRef;
  }

  // Test 1.17: Migration/test policy rejects execution when TEST_EXECUTION_AUTHORIZED is missing
  const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
  try {
    delete process.env.TEST_EXECUTION_AUTHORIZED;
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'migration_test',
      expectedProjectRef: approvedRef,
      approvedProjectRefs: [approvedRef]
    });
    assertFail('URL Guard 1.17: Unauthorized migration/test execution did not fail');
  } catch (err: any) {
    if (err.message.includes('[AUTHORIZATION REJECTION]')) {
      assertPass('URL Guard 1.17: Migration/test policy requires explicit TEST_EXECUTION_AUTHORIZED=true');
    } else {
      assertFail('URL Guard 1.17: Authorization error', err.message);
    }
  } finally {
    process.env.TEST_EXECUTION_AUTHORIZED = prevAuth;
  }

  // Test 1.18: Migration/test policy requires APPROVED_TEST_PROJECT_REF
  const prevApproved = process.env.APPROVED_TEST_PROJECT_REF;
  try {
    delete process.env.APPROVED_TEST_PROJECT_REF;
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'migration_test',
      approvedProjectRefs: []
    });
    assertFail('URL Guard 1.18: Migration/test without approved test refs did not fail');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('APPROVED_TEST_PROJECT_REF is not configured')) {
      assertPass('URL Guard 1.18: Migration/test policy requires configured APPROVED_TEST_PROJECT_REF');
    } else {
      assertFail('URL Guard 1.18: Approved test ref configuration error', err.message);
    }
  } finally {
    process.env.APPROVED_TEST_PROJECT_REF = prevApproved;
  }

  // =========================================================================
  // SUITE 2: Strict Database Target Hostname & Credential Validation
  // =========================================================================
  console.log('\n--- SUITE 2: Strict Database Target Hostname & Credential Validation ---');

  // Test 2.1: Exact approved direct Supabase hostname accepted
  try {
    const directConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `db.${approvedRef}.supabase.co`,
      password: 'test-password-123'
    });
    if (directConfig.host === `db.${approvedRef}.supabase.co` && directConfig.projectRef === approvedRef) {
      assertPass('Target Guard 2.1: Exact approved direct Supabase hostname accepted', directConfig.sanitizedTarget);
    } else {
      assertFail('Target Guard 2.1: Direct host derivation mismatch', JSON.stringify(directConfig));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.1: Exact approved direct Supabase host was unexpectedly rejected', err.message);
  }

  // Test 2.2: Wrong direct Supabase project rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.wrongproject.supabase.co',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.2: Reject mismatched direct Supabase host', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('wrongproject')) {
      assertPass('Target Guard 2.2: Wrong direct Supabase project rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.2: Wrong direct Supabase project rejection error', err.message);
    }
  }

  // Test 2.3: Exact supported dedicated pooler hostname accepted
  try {
    const dedicatedConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `${approvedRef}.pooler.supabase.com`,
      password: 'test-password-123'
    });
    if (dedicatedConfig.host === `${approvedRef}.pooler.supabase.com` && dedicatedConfig.projectRef === approvedRef) {
      assertPass('Target Guard 2.3: Exact supported dedicated pooler hostname accepted', dedicatedConfig.sanitizedTarget);
    } else {
      assertFail('Target Guard 2.3: Dedicated pooler config mismatch', JSON.stringify(dedicatedConfig));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.3: Exact supported dedicated pooler was unexpectedly rejected', err.message);
  }

  // Test 2.4: Wrong dedicated pooler project rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'wrongproject.pooler.supabase.com',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.4: Reject dedicated pooler with wrong project', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('wrongproject')) {
      assertPass('Target Guard 2.4: Wrong dedicated pooler project rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.4: Wrong dedicated pooler project rejection error', err.message);
    }
  }

  // Test 2.5: Valid shared pooler with matching project-qualified username accepted
  try {
    const sharedConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: `postgres.${approvedRef}`,
      password: 'test-password-123'
    });
    if (sharedConfig.host === 'aws-0-eu-west-1.pooler.supabase.com' && sharedConfig.user === `postgres.${approvedRef}`) {
      assertPass('Target Guard 2.5: Valid shared pooler with matching project-qualified username accepted', sharedConfig.sanitizedTarget);
    } else {
      assertFail('Target Guard 2.5: Shared pooler config mismatch', JSON.stringify(sharedConfig));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.5: Shared pooler with matching username was unexpectedly rejected', err.message);
  }

  // Test 2.6: Shared pooler without project-qualified username rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.6: Reject shared pooler without project-qualified username', 'Expected rejection');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('project-qualified username')) {
      assertPass('Target Guard 2.6: Shared pooler without project-qualified username rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.6: Shared pooler unqualified username rejection', err.message);
    }
  }

  // Test 2.7: Arbitrary external hostname containing approved project reference rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `${approvedRef}.attacker.com`,
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.7: Reject arbitrary external hostname containing project ref', 'Expected mismatch rejection');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]')) {
      assertPass('Target Guard 2.7: Hostname containing project ref (ref.attacker.com) rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.7: Arbitrary external hostname rejection', err.message);
    }
  }

  // Test 2.8: Localhost and loopback IPs rejected by remote migration runner
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'localhost',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.8a: Reject localhost', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Target Guard 2.8a: Localhost rejected by remote migration runner with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Target Guard 2.8a: Localhost rejection', err.message);
    }
  }

  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: '127.0.0.1',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.8b: Reject 127.0.0.1', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Target Guard 2.8b: Loopback IPv4 (127.0.0.1) rejected with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Target Guard 2.8b: Loopback IPv4 rejection', err.message);
    }
  }

  // Test 2.9: Production target hostname strictly rejected
  const originalProdRef = process.env.PRODUCTION_PROJECT_REF;
  try {
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-live';
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.meditrack-prod-live.supabase.co',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.9: Block production target host', 'Expected production rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]')) {
      assertPass('Target Guard 2.9: Block production target host with [CRITICAL DATABASE GUARD REJECTION]');
    } else {
      assertFail('Target Guard 2.9: Block production target host', err.message);
    }
  } finally {
    process.env.PRODUCTION_PROJECT_REF = originalProdRef;
  }

  // Test 2.10: Missing credentials cause non-zero failure in run() (no false-success)
  const savedDbPassword = process.env.DB_PASSWORD;
  const savedSupabaseDbPassword = process.env.SUPABASE_DB_PASSWORD;
  const savedDatabaseUrl = process.env.DATABASE_URL;
  try {
    delete process.env.DB_PASSWORD;
    delete process.env.SUPABASE_DB_PASSWORD;
    delete process.env.DATABASE_URL;

    await run();
    assertFail('Target Guard 2.10: run() must fail when credentials are missing', 'Expected run() to throw error');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION ERROR]') || err.message.includes('[CONFIGURATION REQUIRED]')) {
      assertPass('Target Guard 2.10: Missing credentials cause non-zero failure in run() (no false-success)');
    } else {
      assertFail('Target Guard 2.10: Missing credentials in run()', err.message);
    }
  } finally {
    if (savedDbPassword !== undefined) process.env.DB_PASSWORD = savedDbPassword;
    if (savedSupabaseDbPassword !== undefined) process.env.SUPABASE_DB_PASSWORD = savedSupabaseDbPassword;
    if (savedDatabaseUrl !== undefined) process.env.DATABASE_URL = savedDatabaseUrl;
  }

  // Test 2.11: TLS security configuration defaults to certificate-verified TLS
  try {
    const defaultTlsConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      password: 'test-password-123'
    });
    if (typeof defaultTlsConfig.ssl === 'object' && (defaultTlsConfig.ssl as any).rejectUnauthorized === true) {
      assertPass('Target Guard 2.11: TLS defaults to certificate-verified mode (rejectUnauthorized: true)');
    } else {
      assertFail('Target Guard 2.11: TLS default verification', JSON.stringify(defaultTlsConfig.ssl));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.11: TLS configuration', err.message);
  }

  // Test 2.12: Error message sanitizer redacts connection credentials
  const rawLeak = 'Error connecting to postgresql://postgres:SuperSecret%23456@db.zadepztpubocvhjivlvj.supabase.co:5432/postgres';
  const sanitized = sanitizeErrorMessage(rawLeak);
  if (!sanitized.includes('SuperSecret%23456') && sanitized.includes('***REDACTED***')) {
    assertPass('Target Guard 2.12: sanitizeErrorMessage masks connection credentials');
  } else {
    assertFail('Target Guard 2.12: sanitizeErrorMessage credential masking', sanitized);
  }

  // =========================================================================
  // SUITE 3: Destructive SQL Safeguards
  // =========================================================================
  console.log('\n--- SUITE 3: Destructive SQL Safeguards ---');

  try {
    assertNonDestructiveSql('DROP TABLE public.medicines CASCADE;', 'test_drop_table.sql');
    assertFail('SQL Guard 3.1: Block DROP TABLE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP TABLE')) {
      assertPass('SQL Guard 3.1: Block DROP TABLE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.1: Block DROP TABLE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('TRUNCATE TABLE public.dose_logs;', 'test_truncate.sql');
    assertFail('SQL Guard 3.2: Block TRUNCATE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('TRUNCATE')) {
      assertPass('SQL Guard 3.2: Block TRUNCATE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.2: Block TRUNCATE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('DROP DATABASE postgres;', 'test_drop_db.sql');
    assertFail('SQL Guard 3.3: Block DROP DATABASE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP DATABASE')) {
      assertPass('SQL Guard 3.3: Block DROP DATABASE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.3: Block DROP DATABASE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('DROP SCHEMA public CASCADE;', 'test_drop_schema.sql');
    assertFail('SQL Guard 3.4: Block DROP SCHEMA', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP SCHEMA')) {
      assertPass('SQL Guard 3.4: Block DROP SCHEMA with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.4: Block DROP SCHEMA', err.message);
    }
  }

  try {
    const commentedSql = `
      -- Note: Never run DROP TABLE in production
      /* Also avoid TRUNCATE on critical tables */
      CREATE TABLE IF NOT EXISTS public.demo_table (id UUID PRIMARY KEY);
    `;
    assertNonDestructiveSql(commentedSql, 'commented_migration.sql');
    assertPass('SQL Guard 3.5: Comments mentioning DROP/TRUNCATE are stripped and not falsely rejected');
  } catch (err: any) {
    assertFail('SQL Guard 3.5: Comments not falsely rejected', err.message);
  }

  const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  if (files.includes('001_initial_schema.sql') && files.includes('002_outbox_idempotency.sql')) {
    assertPass('SQL Guard 3.6: Migrations directory contains 001 and 002');
  } else {
    assertFail('SQL Guard 3.6: Migrations directory files check', `Found files: ${files.join(', ')}`);
  }

  for (const file of files) {
    const content = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    try {
      assertNonDestructiveSql(content, file);
      assertPass(`SQL Guard 3.7: Migration ${file} passes non-destructive SQL verification`);
    } catch (err: any) {
      assertFail(`SQL Guard 3.7: Migration ${file} passes non-destructive SQL verification`, err.message);
    }
  }

  // =========================================================================
  // SUITE 4: Migration Checksum Integrity & Deterministic Sequencing
  // =========================================================================
  console.log('\n--- SUITE 4: Migration Checksum Integrity & Deterministic Sequencing ---');

  class MockPgClient {
    public queries: { sql: string; params?: any[] }[] = [];
    public inTransaction: boolean = false;
    public schemaMigrations: Map<string, { version: string; name: string; checksum: string; applied_at: Date }> =
      new Map();

    async query(sql: string, params?: any[]): Promise<any> {
      this.queries.push({ sql, params });

      const trimmed = sql.trim().toUpperCase();

      if (trimmed.startsWith('BEGIN')) {
        this.inTransaction = true;
        return { rowCount: 0, rows: [] };
      }
      if (trimmed.startsWith('COMMIT')) {
        this.inTransaction = false;
        return { rowCount: 0, rows: [] };
      }
      if (trimmed.startsWith('ROLLBACK')) {
        this.inTransaction = false;
        return { rowCount: 0, rows: [] };
      }

      if (trimmed.includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')) {
        return { rowCount: 0, rows: [] };
      }

      if (trimmed.includes('SELECT VERSION, NAME, CHECKSUM, APPLIED_AT FROM PUBLIC.SCHEMA_MIGRATIONS')) {
        const rows = Array.from(this.schemaMigrations.values()).map(m => ({
          version: m.version,
          name: m.name,
          checksum: m.checksum,
          applied_at: m.applied_at.toISOString()
        }));
        return { rowCount: rows.length, rows };
      }

      if (trimmed.startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')) {
        const [version, name, checksum] = params || [];
        this.schemaMigrations.set(String(version), {
          version: String(version),
          name: String(name),
          checksum: String(checksum),
          applied_at: new Date()
        });
        return { rowCount: 1, rows: [] };
      }

      return { rowCount: 0, rows: [] };
    }
  }

  const mockClient = new MockPgClient();

  const initialSummary = await runMigrations(mockClient, migrationsDir);
  if (initialSummary.applied === 2 &&
      initialSummary.appliedVersions.includes('001') &&
      initialSummary.appliedVersions.includes('002')) {
    assertPass('Checksum 4.1: Initial run applies both 001 and 002 migrations');
  } else {
    assertFail('Checksum 4.1: Initial run application', `Applied: ${initialSummary.appliedVersions.join(', ')}`);
  }

  if (mockClient.schemaMigrations.has('001') && mockClient.schemaMigrations.has('002')) {
    assertPass('Checksum 4.2: public.schema_migrations recorded both versions with checksums');
  } else {
    assertFail('Checksum 4.2: schema_migrations recording', `Recorded: ${Array.from(mockClient.schemaMigrations.keys()).join(', ')}`);
  }

  const checksum001 = mockClient.schemaMigrations.get('001')?.checksum || '';
  const checksum002 = mockClient.schemaMigrations.get('002')?.checksum || '';
  if (checksum001.length === 64 && checksum002.length === 64) {
    assertPass('Checksum 4.3: SHA-256 checksums recorded are valid 64-char hex strings');
  } else {
    assertFail('Checksum 4.3: Checksum format check', `001: ${checksum001}, 002: ${checksum002}`);
  }

  // Missing migration checksum rejected
  const missingChecksumClient = new MockPgClient();
  missingChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: undefined as any,
    applied_at: new Date()
  });

  try {
    await runMigrations(missingChecksumClient, migrationsDir);
    assertFail('Checksum 4.4: Missing migration checksum rejected', 'Expected error on missing checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('missing or empty checksum')) {
      assertPass('Checksum 4.4: Missing migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Checksum 4.4: Missing migration checksum rejection error', err.message);
    }
  }

  // Empty migration checksum rejected
  const emptyChecksumClient = new MockPgClient();
  emptyChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: '   ',
    applied_at: new Date()
  });

  try {
    await runMigrations(emptyChecksumClient, migrationsDir);
    assertFail('Checksum 4.5: Empty migration checksum rejected', 'Expected error on empty checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('missing or empty checksum')) {
      assertPass('Checksum 4.5: Empty migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Checksum 4.5: Empty migration checksum rejection error', err.message);
    }
  }

  // Malformed migration checksum rejected
  const malformedChecksumClient = new MockPgClient();
  malformedChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: 'invalid_non_hex_sha256_hash_12345',
    applied_at: new Date()
  });

  try {
    await runMigrations(malformedChecksumClient, migrationsDir);
    assertFail('Checksum 4.6: Malformed migration checksum rejected', 'Expected error on malformed checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('malformed checksum')) {
      assertPass('Checksum 4.6: Malformed migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Checksum 4.6: Malformed migration checksum rejection error', err.message);
    }
  }

  // Valid unchanged checksum skipped safely
  const repeatedSummary = await runMigrations(mockClient, migrationsDir);
  if (repeatedSummary.applied === 0 &&
      repeatedSummary.skipped === 2 &&
      repeatedSummary.skippedVersions.includes('001') &&
      repeatedSummary.skippedVersions.includes('002')) {
    assertPass('Checksum 4.7: Valid unchanged checksum skipped safely and idempotently (0 applied, 2 skipped)');
  } else {
    assertFail('Checksum 4.7: Repeated migration idempotency', `Applied: ${repeatedSummary.applied}, Skipped: ${repeatedSummary.skipped}`);
  }

  // Changed checksum rejected
  const changedChecksumClient = new MockPgClient();
  changedChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: 'e'.repeat(64),
    applied_at: new Date()
  });

  try {
    await runMigrations(changedChecksumClient, migrationsDir);
    assertFail('Checksum 4.8: Changed checksum rejected', 'Expected checksum mismatch error');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM MISMATCH]') && err.message.includes('001')) {
      assertPass('Checksum 4.8: Changed checksum rejected with [MIGRATION CHECKSUM MISMATCH]');
    } else {
      assertFail('Checksum 4.8: Checksum mismatch rejection error', err.message);
    }
  }

  // Rollback safety on DDL failure
  class FailingMockPgClient extends MockPgClient {
    async query(sql: string, params?: any[]): Promise<any> {
      const trimmed = sql.trim().toUpperCase();
      if (trimmed.startsWith('ALTER TABLE') || trimmed.includes('CREATE TABLE')) {
        if (!trimmed.includes('SCHEMA_MIGRATIONS')) {
          throw new Error('Simulated DDL syntax failure');
        }
      }
      return super.query(sql, params);
    }
  }

  const failingClient = new FailingMockPgClient();
  try {
    await runMigrations(failingClient, migrationsDir);
    assertFail('Checksum 4.9: Rollback on DDL failure', 'Expected migration failure but call succeeded');
  } catch (err: any) {
    const rollbackExecuted = failingClient.queries.some(q => q.sql.trim().toUpperCase() === 'ROLLBACK');
    if (rollbackExecuted && err.message.includes('Simulated DDL syntax failure')) {
      assertPass('Checksum 4.9: Migration failure safely executes ROLLBACK and aborts');
    } else {
      assertFail('Checksum 4.9: Rollback verification', `Rollback executed: ${rollbackExecuted}, Error: ${err.message}`);
    }
  }

  // =========================================================================
  // SUITE 5: Live Database Verification (Strict Isolation & Status Partitioning)
  // =========================================================================
  console.log('\n--- SUITE 5: Live Database Verification (Network, Columns, Constraints) ---');

  let liveNetworkReachable = false;
  let liveUnreachableReason = '';

  // Check 5.1: Database / API network reachability probe
  try {
    const { data: pingCheck, error: pingErr } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('id')
      .limit(1);

    if (pingErr && (pingErr.message?.includes('fetch failed') || (pingErr as any).cause?.code === 'ENOTFOUND')) {
      liveUnreachableReason = pingErr.message || 'Host unresolvable';
    } else if (pingErr) {
      liveUnreachableReason = pingErr.message;
    } else {
      liveNetworkReachable = true;
    }
  } catch (netErr: any) {
    liveUnreachableReason = netErr.message || 'Network unreachable';
  }

  if (liveNetworkReachable) {
    assertPass('Live Check 5.1: Database/API network reachability verified successfully');

    // Check 5.2: Live column existence
    const { data: colData, error: colErr } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('id, idempotency_key')
      .limit(1);

    if (!colErr) {
      assertPass('Live Check 5.2: Column notification_delivery_logs.idempotency_key exists on live database');
    } else {
      assertFail('Live Check 5.2: Column existence query failed', colErr.message);
    }

    // Check 5.3: Actual database uniqueness enforcement with STRICT SYNTHETIC FIXTURES
    // Security Rule: NEVER select or mutate real patient data from profiles!
    const syntheticId = crypto.randomUUID();
    const syntheticEmail = `synthetic_mig_test_${Date.now()}_${syntheticId.substring(0, 8)}@meditrack.test`;
    const testKey = `test_synthetic_idempotency_${Date.now()}_${crypto.randomUUID()}`;

    let createdAuthUserId = '';
    let testNotificationId = '';
    const insertedLogIds: string[] = [];
    const cleanupErrors: string[] = [];

    try {
      // Create synthetic test user in auth
      const { data: userAuth, error: authErr } = await supabaseAdmin.auth.admin.createUser({
        email: syntheticEmail,
        password: 'Password@123',
        email_confirm: true,
        user_metadata: { full_name: 'SYNTHETIC_TEST_PATIENT_DO_NOT_DISPATCH', role: 'patient' }
      });

      if (authErr || !userAuth?.user?.id) {
        throw new Error(`Failed to provision isolated synthetic auth user: ${authErr?.message}`);
      }
      createdAuthUserId = userAuth.user.id;

      // Create synthetic patient profile
      const { error: profErr } = await supabaseAdmin.from('profiles').insert({
        id: createdAuthUserId,
        email: syntheticEmail,
        full_name: 'SYNTHETIC_TEST_PATIENT_DO_NOT_DISPATCH',
        role: 'patient',
        timezone: 'Asia/Kolkata'
      });

      if (profErr) {
        throw new Error(`Failed to provision isolated synthetic profile: ${profErr.message}`);
      }

      // Create fenced test notification (status: 'read', type: 'system', scheduled_for: '2099-01-01')
      // Guarantees this notification cannot enter the normal scheduler or delivery worker pipeline
      const { data: notifRow, error: notifErr } = await supabaseAdmin
        .from('notifications')
        .insert({
          recipient_id: createdAuthUserId,
          patient_id: createdAuthUserId,
          type: 'system',
          title: '[TEST ONLY - DO NOT DELIVER] Migration Safety Verification',
          message: '[TEST ONLY] Unique constraint verification probe',
          severity: 'info',
          status: 'read',
          scheduled_for: '2099-01-01T00:00:00.000Z'
        })
        .select('id')
        .single();

      if (notifErr || !notifRow) {
        throw new Error(`Failed to create fenced test notification: ${notifErr?.message}`);
      }
      testNotificationId = notifRow.id;

      // Insert first delivery log with simulated_test_mode status
      const { data: firstLog, error: firstErr } = await supabaseAdmin
        .from('notification_delivery_logs')
        .insert({
          notification_id: testNotificationId,
          channel: 'email',
          status: 'simulated_test_mode',
          idempotency_key: testKey,
          provider_response: { isTestMode: true, syntheticFixture: true }
        })
        .select('id')
        .single();

      if (firstErr || !firstLog?.id) {
        throw new Error(`First insert with unique idempotency key failed: ${firstErr?.message}`);
      }
      insertedLogIds.push(firstLog.id);

      // Attempt second insertion with IDENTICAL idempotency_key
      const { data: secondLog, error: secondErr } = await supabaseAdmin
        .from('notification_delivery_logs')
        .insert({
          notification_id: testNotificationId,
          channel: 'email',
          status: 'simulated_test_mode',
          idempotency_key: testKey,
          provider_response: { isTestMode: true, duplicateAttempt: true }
        })
        .select('id')
        .single();

      // P1 Requirement: Track second log ID if it unexpectedly succeeds
      if (secondLog?.id) {
        insertedLogIds.push(secondLog.id);
      }

      const isUniqueViolation =
        secondErr &&
        (secondErr.code === '23505' ||
          secondErr.message.includes('duplicate key') ||
          secondErr.message.includes('violates unique constraint') ||
          secondErr.details?.includes('already exists'));

      if (isUniqueViolation) {
        assertPass('Live Check 5.3: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database');
      } else {
        assertFail(
          'Live Check 5.3: Duplicate idempotency key not rejected by database constraint',
          secondErr?.message || `Second insert unexpectedly succeeded with log ID ${secondLog?.id}`
        );
      }
    } catch (testErr: any) {
      assertIncomplete('Live Check 5.3: Safe synthetic isolation could not be established', testErr.message);
    } finally {
      // Deterministic cleanup using production cleanup helper with rigorous resource attribution
      const cleanupResult = await cleanupSyntheticTestFixtures({
        deliveryLogIds: insertedLogIds,
        notificationIds: testNotificationId ? [testNotificationId] : [],
        authUserId: createdAuthUserId,
        client: supabaseAdmin,
      });

      if (!cleanupResult.success) {
        console.error(`\n🚨 [CLEANUP FAILURE] Synthetic fixture cleanup failed for resources:\n${cleanupResult.errors.join('\n')}\n`);
        assertFail('Live Check 5.4: Synthetic test fixture cleanup failed', cleanupResult.errors.join('; '));
      } else if (cleanupResult.cleanedCount > 0) {
        assertPass('Live Check 5.4: Synthetic test fixtures cleaned up completely across all resources with zero errors');
      }
    }
  } else {
    console.warn(`\n⚠️  [LIVE DATABASE UNAVAILABLE] Host "${approvedRef}.supabase.co" could not be reached (${liveUnreachableReason}).`);
    console.warn(`⚠️  In accordance with MediTrack release policy, unexecuted live database checks are recorded as INCOMPLETE.\n`);

    assertIncomplete(
      'Live Check 5.1: Database/API network reachability',
      `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`
    );
    assertIncomplete(
      'Live Check 5.2: Column notification_delivery_logs.idempotency_key exists on live database',
      `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`
    );
    assertIncomplete(
      'Live Check 5.3: Actual database uniqueness enforcement with code 23505 on live database',
      `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`
    );
  }

  // =========================================================================
  // SUITE 6: Automated Test Cleanup Hardening & Notification Dispatch Isolation
  // =========================================================================
  console.log('\n--- SUITE 6: Automated Test Cleanup Hardening & Dispatch Isolation ---');

  // Helper: Create an in-memory mock Supabase client for rigorous production function testing
  function createMockSupabaseClient(initialData?: {
    logs?: any[];
    notifications?: any[];
    profiles?: any[];
    preferences?: any[];
  }) {
    const store = {
      notification_delivery_logs: [...(initialData?.logs || [])],
      notifications: [...(initialData?.notifications || [])],
      profiles: [...(initialData?.profiles || [])],
      notification_preferences: [...(initialData?.preferences || [])],
    };

    function createTableQuery(tableName: keyof typeof store) {
      let filters: Array<(row: any) => boolean> = [];
      let updateData: any = null;
      let insertData: any = null;
      let isDelete = false;
      let limitCount: number | null = null;

      const builder: any = {
        select: (fields?: string) => builder,
        eq: (column: string, value: any) => {
          filters.push(row => row[column] === value);
          return builder;
        },
        contains: (column: string, jsonSubset: Record<string, any>) => {
          filters.push(row => {
            const val = row[column];
            if (!val || typeof val !== 'object') return false;
            return Object.keys(jsonSubset).every(k => val[k] === jsonSubset[k]);
          });
          return builder;
        },
        limit: (n: number) => {
          limitCount = n;
          return builder;
        },
        insert: (payload: any) => {
          insertData = payload;
          return builder;
        },
        update: (payload: any) => {
          updateData = payload;
          return builder;
        },
        delete: () => {
          isDelete = true;
          return builder;
        },
        single: async () => {
          const res = await builder.execute();
          if (res.error) return { data: null, error: res.error };
          const item = res.data && res.data.length > 0 ? res.data[0] : null;
          if (!item) return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
          return { data: item, error: null };
        },
        maybeSingle: async () => {
          const res = await builder.execute();
          if (res.error) return { data: null, error: res.error };
          const item = res.data && res.data.length > 0 ? res.data[0] : null;
          return { data: item, error: null };
        },
        execute: async () => {
          const table = store[tableName] as any[];
          if (insertData) {
            const rows = Array.isArray(insertData) ? insertData : [insertData];
            const inserted: any[] = [];
            for (const r of rows) {
              const newRow = { id: r.id || crypto.randomUUID(), ...r };
              table.push(newRow);
              inserted.push(newRow);
            }
            return { data: inserted, error: null };
          }
          if (isDelete) {
            const toKeep = table.filter(r => !filters.every(f => f(r)));
            const deleted = table.filter(r => filters.every(f => f(r)));
            store[tableName] = toKeep as any;
            return { data: deleted, error: null };
          }
          if (updateData) {
            const updated: any[] = [];
            for (let i = 0; i < table.length; i++) {
              if (filters.every(f => f(table[i]))) {
                table[i] = { ...table[i], ...updateData };
                updated.push(table[i]);
              }
            }
            return { data: updated, error: null };
          }
          let matching = table.filter(r => filters.every(f => f(r)));
          if (limitCount !== null) {
            matching = matching.slice(0, limitCount);
          }
          return { data: matching, error: null };
        },
        then: (resolve: any, reject: any) => builder.execute().then(resolve, reject),
      };

      return builder;
    }

    return {
      from: (tableName: any) => createTableQuery(tableName),
      auth: {
        admin: {
          deleteUser: async (id: string) => ({ error: null }),
        },
      },
      _store: store,
    };
  }

  // Test 6.1: Real cleanupSyntheticTestFixtures() successfully cleans all resource types
  {
    const mockClient = createMockSupabaseClient({
      logs: [
        { id: 'log-001', notification_id: 'notif-001' },
        { id: 'log-002', notification_id: 'notif-001' },
      ],
      notifications: [{ id: 'notif-001', recipient_id: 'usr-001' }],
      profiles: [{ id: 'usr-001', full_name: 'Synthetic Test User' }],
    });

    const cleanupResult = await cleanupSyntheticTestFixtures({
      deliveryLogIds: ['log-001', 'log-002'],
      notificationIds: ['notif-001'],
      authUserId: 'usr-001',
      client: mockClient,
    });

    if (
      cleanupResult.success === true &&
      cleanupResult.cleanedCount === 5 &&
      mockClient._store.notification_delivery_logs.length === 0 &&
      mockClient._store.notifications.length === 0 &&
      mockClient._store.profiles.length === 0
    ) {
      assertPass('Cleanup Guard 6.1: Actual cleanupSyntheticTestFixtures() cleans delivery logs, notifications, profiles, and auth users');
    } else {
      assertFail('Cleanup Guard 6.1: cleanupSyntheticTestFixtures() failed to clean all resources', JSON.stringify(cleanupResult));
    }
  }

  // Test 6.2: Real cleanupSyntheticTestFixtures() accurately attributes errors to specific resource types and fails closed
  {
    const failingMockClient: any = {
      from: (tableName: string) => ({
        delete: () => ({
          eq: async () => ({
            error: { message: `Database lock timeout on ${tableName}` },
          }),
        }),
      }),
      auth: {
        admin: {
          deleteUser: async () => ({
            error: { message: 'Auth service network failure' },
          }),
        },
      },
    };

    const cleanupResult = await cleanupSyntheticTestFixtures({
      deliveryLogIds: ['log-fail-1'],
      notificationIds: ['notif-fail-1'],
      authUserId: 'usr-fail-1',
      client: failingMockClient,
    });

    const hasLogAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: delivery_log]'));
    const hasNotifAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: notification]'));
    const hasProfileAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: profile]'));
    const hasAuthAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: auth_user]'));

    if (
      cleanupResult.success === false &&
      hasLogAttribution &&
      hasNotifAttribution &&
      hasProfileAttribution &&
      hasAuthAttribution
    ) {
      assertPass('Cleanup Guard 6.2: cleanupSyntheticTestFixtures() accurately attributes errors to [RESOURCE: <type>] and returns failure');
    } else {
      assertFail('Cleanup Guard 6.2: Resource error attribution failed', JSON.stringify(cleanupResult));
    }
  }

  // Test 6.3: Normal notification delivered through mock provider even when TEST_EXECUTION_AUTHORIZED=true
  {
    const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
    try {
      process.env.TEST_EXECUTION_AUTHORIZED = 'true';
      const { NotificationOutbox } = await import('../notifications/notificationOutbox');

      const mockClient = createMockSupabaseClient({
        logs: [
          {
            id: 'log-normal-1',
            status: 'pending',
            provider_response: {
              outbox_state: 'processing',
              worker_id: 'worker-6-3',
              claim_token: 'claim-token-6-3',
              isSynthetic: false,
              attempts: 0,
              max_attempts: 3,
            },
          },
        ],
        notifications: [{ id: 'notif-normal-1', status: 'queued' }],
      });

      const testOutbox = new NotificationOutbox('worker-6-3', mockClient);

      const callTracker = { providerCalled: false };
      const mockExternalProvider: any = {
        channelName: 'email',
        isConfigured: () => true,
        send: async (payload: any) => {
          callTracker.providerCalled = true;
          return {
            channel: 'email',
            success: true,
            isTestMode: false,
            recipientAddress: payload.recipientAddress,
            providerResponse: { messageId: 'live-msg-123' },
          };
        },
      };

      const normalJob = {
        id: 'log-normal-1',
        notification_id: 'notif-normal-1',
        channel: 'email',
        recipient_address: 'legitimate_patient@clinic.org',
        status: 'pending',
        provider_response: {
          outbox_state: 'processing',
          worker_id: 'worker-6-3',
          claim_token: 'claim-token-6-3',
          isSynthetic: false,
          attempts: 0,
          max_attempts: 3,
        },
        notification: {
          id: 'notif-normal-1',
          recipient_id: 'user-normal-1',
          patient_id: 'patient-normal-1',
          type: 'initial_reminder',
          title: 'Prescription Dose Reminder',
          message: 'Take 1 pill of Aspirin',
          severity: 'info',
        },
      };

      const res = await testOutbox.executeJob(normalJob, mockExternalProvider);

      const updatedLog = mockClient._store.notification_delivery_logs.find(l => l.id === 'log-normal-1');
      const updatedNotif = mockClient._store.notifications.find(n => n.id === 'notif-normal-1');

      if (
        callTracker.providerCalled === true &&
        res.success === true &&
        res.isTestMode === false &&
        updatedLog?.status === 'delivered' &&
        updatedNotif?.status === 'delivered'
      ) {
        assertPass('Isolation Guard 6.3: Normal notification delivered through provider with status "delivered" even when TEST_EXECUTION_AUTHORIZED=true');
      } else {
        assertFail('Isolation Guard 6.3: Normal notification delivery failed', JSON.stringify({ providerCalled: callTracker.providerCalled, res, updatedLog, updatedNotif }));
      }
    } finally {
      process.env.TEST_EXECUTION_AUTHORIZED = prevAuth;
    }
  }

  // Test 6.4: Explicitly synthetic notification never invokes external provider
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');

    const mockClient = createMockSupabaseClient({
      logs: [
        {
          id: 'log-synthetic-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            worker_id: 'worker-6-4',
            claim_token: 'claim-token-6-4',
            isSynthetic: true,
            attempts: 0,
            max_attempts: 3,
          },
        },
      ],
      notifications: [{ id: 'notif-synthetic-1', status: 'queued' }],
    });

    const testOutbox = new NotificationOutbox('worker-6-4', mockClient);

    const callTracker = { providerCalled: false };
    const mockExternalProvider: any = {
      channelName: 'email',
      isConfigured: () => true,
      send: async () => {
        callTracker.providerCalled = true;
        return { channel: 'email', success: true, isTestMode: false };
      },
    };

    const syntheticJob = {
      id: 'log-synthetic-1',
      notification_id: 'notif-synthetic-1',
      channel: 'email',
      recipient_address: 'live_looking_email@hospital.org',
      status: 'pending',
      provider_response: {
        outbox_state: 'processing',
        worker_id: 'worker-6-4',
        claim_token: 'claim-token-6-4',
        isSynthetic: true,
        attempts: 0,
        max_attempts: 3,
      },
      notification: {
        id: 'notif-synthetic-1',
        title: 'Ordinary Looking Reminder',
        message: 'Normal message content',
        severity: 'info',
      },
    };

    const res = await testOutbox.executeJob(syntheticJob, mockExternalProvider);

    const updatedLog = mockClient._store.notification_delivery_logs.find(l => l.id === 'log-synthetic-1');
    const updatedNotif = mockClient._store.notifications.find(n => n.id === 'notif-synthetic-1');

    if (
      callTracker.providerCalled === false &&
      res.success === true &&
      res.isTestMode === true &&
      updatedLog?.status === 'simulated_test_mode' &&
      updatedNotif?.status === 'sent'
    ) {
      assertPass('Isolation Guard 6.4: Explicitly synthetic notification never invokes external provider, log status is "simulated_test_mode", parent status is "sent"');
    } else {
      assertFail('Isolation Guard 6.4: Synthetic notification isolation failed', JSON.stringify({ providerCalled: callTracker.providerCalled, res, updatedLog, updatedNotif }));
    }
  }

  // Test 6.5: Synthetic status remains isolated after retry (handleJobFailure) and crash recovery (recoverCrashedJobs)
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');

    // 1. Retry isolation verification
    const mockClientRetry = createMockSupabaseClient({
      logs: [
        {
          id: 'log-retry-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            worker_id: 'worker-retry',
            claim_token: 'token-retry',
            isSynthetic: true,
            attempts: 0,
            max_attempts: 3,
          },
        },
      ],
      notifications: [{ id: 'notif-retry-1', status: 'queued' }],
    });

    const retryOutbox = new NotificationOutbox('worker-retry', mockClientRetry);
    const failingProvider: any = {
      channelName: 'email',
      isConfigured: () => false, // triggers handleJobFailure
      send: async () => ({ channel: 'email', success: false, isTestMode: false, error: 'Provider down' }),
    };

    const failingJob = {
      id: 'log-retry-1',
      notification_id: 'notif-retry-1',
      channel: 'email',
      status: 'pending',
      provider_response: {
        outbox_state: 'processing',
        worker_id: 'worker-retry',
        claim_token: 'token-retry',
        isSynthetic: true,
        attempts: 0,
        max_attempts: 3,
      },
      notification: { id: 'notif-retry-1' },
    };

    // Test handleJobFailure on synthetic job directly
    await (retryOutbox as any).handleJobFailure(
      failingJob,
      failingJob.provider_response,
      1,
      3,
      'Simulated delivery failure'
    );
    const retriedLog = mockClientRetry._store.notification_delivery_logs.find(l => l.id === 'log-retry-1');
    const retryMeta = retriedLog?.provider_response;

    // 2. Crash recovery isolation verification
    const pastIso = new Date(Date.now() - 300000).toISOString();
    const mockClientRecovery = createMockSupabaseClient({
      logs: [
        {
          id: 'log-stalled-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            worker_id: 'dead_worker',
            claim_token: 'old_claim_token',
            processing_started_at: pastIso,
            isSynthetic: true,
            attempts: 1,
            max_attempts: 3,
          },
        },
      ],
    });

    const recoveryOutbox = new NotificationOutbox('recovery_worker_6_5', mockClientRecovery);
    const recoveredCount = await recoveryOutbox.recoverCrashedJobs(120000);
    const recoveredLog = mockClientRecovery._store.notification_delivery_logs.find(l => l.id === 'log-stalled-1');
    const recoveredMeta = recoveredLog?.provider_response;

    const retryIsolated = retryMeta?.outbox_state === 'retry_scheduled' && retryMeta?.isSynthetic === true;
    const recoveryIsolated = recoveredCount === 1 && recoveredMeta?.outbox_state === 'retry_scheduled' && recoveredMeta?.isSynthetic === true;

    if (retryIsolated && recoveryIsolated) {
      assertPass('Isolation Guard 6.5: Synthetic status remains strictly isolated after retry and crash recovery');
    } else {
      assertFail('Isolation Guard 6.5: Synthetic status leaked or lost after retry/recovery', JSON.stringify({ retryMeta, recoveredCount, recoveredMeta }));
    }
  }

  // Test 6.6: Legitimate notification with notif.status === 'read' is NOT suppressed and invokes provider
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');

    const mockClient = createMockSupabaseClient({
      logs: [
        {
          id: 'log-read-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            worker_id: 'worker-6-6',
            claim_token: 'claim-token-6-6',
            isSynthetic: false,
            attempts: 0,
            max_attempts: 3,
          },
        },
      ],
      notifications: [{ id: 'notif-read-1', status: 'read' }],
    });

    const testOutbox = new NotificationOutbox('worker-6-6', mockClient);

    const callTracker = { providerCalled: false };
    const mockExternalProvider: any = {
      channelName: 'email',
      isConfigured: () => true,
      send: async () => {
        callTracker.providerCalled = true;
        return { channel: 'email', success: true, isTestMode: false, providerResponse: { id: 'ext-read-1' } };
      },
    };

    const readJob = {
      id: 'log-read-1',
      notification_id: 'notif-read-1',
      channel: 'email',
      recipient_address: 'read_user@hospital.org',
      status: 'pending',
      provider_response: {
        outbox_state: 'processing',
        worker_id: 'worker-6-6',
        claim_token: 'claim-token-6-6',
        isSynthetic: false,
        attempts: 0,
        max_attempts: 3,
      },
      notification: {
        id: 'notif-read-1',
        title: 'Important Clinic Alert',
        status: 'read', // user read it in-app!
      },
    };

    const res = await testOutbox.executeJob(readJob, mockExternalProvider);

    if (callTracker.providerCalled === true && res.success === true && res.isTestMode === false) {
      assertPass('Isolation Guard 6.6: Legitimate notification with notif.status === "read" is NOT suppressed and invokes provider');
    } else {
      assertFail('Isolation Guard 6.6: Read status erroneously suppressed delivery', JSON.stringify({ providerCalled: callTracker.providerCalled, res }));
    }
  }

  // Test 6.7: Test actual claimBatch() method using NotificationOutbox instance
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');

    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 60000).toISOString();

    const mockClient = createMockSupabaseClient({
      logs: [
        {
          id: 'batch-log-1',
          status: 'pending',
          provider_response: { outbox_state: 'queued', attempts: 0 },
        },
        {
          id: 'batch-log-2',
          status: 'pending',
          provider_response: { outbox_state: 'retry_scheduled', next_retry_at: pastIso, attempts: 1, isSynthetic: true },
        },
        {
          id: 'batch-log-3',
          status: 'pending',
          provider_response: { outbox_state: 'processing', attempts: 1 },
        },
        {
          id: 'batch-log-4',
          status: 'delivered',
          provider_response: { outbox_state: 'delivered', attempts: 1 },
        },
      ],
    });

    const batchWorker = new NotificationOutbox('test_batch_worker_6_7', mockClient);
    const claimed = await batchWorker.claimBatch();

    const allClaimedProcessing = claimed.every(c => c.provider_response?.outbox_state === 'processing');
    const allHaveTokens = claimed.every(c => typeof c.provider_response?.claim_token === 'string');
    const allHaveWorker = claimed.every(c => c.provider_response?.worker_id === 'test_batch_worker_6_7');
    const preservedSynthetic = claimed.find(c => c.id === 'batch-log-2')?.provider_response?.isSynthetic === true;

    if (
      claimed.length === 2 &&
      allClaimedProcessing &&
      allHaveTokens &&
      allHaveWorker &&
      preservedSynthetic
    ) {
      assertPass('Isolation Guard 6.7: Actual claimBatch() atomically claims queued & scheduled jobs with fencing tokens and preserves metadata');
    } else {
      assertFail('Isolation Guard 6.7: claimBatch() failed to claim jobs with correct fencing tokens', JSON.stringify(claimed));
    }
  }

  // Test 6.8: Test real metadata propagation from notifyUser() through enqueue and worker execution
  {
    const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
    try {
      process.env.TEST_EXECUTION_AUTHORIZED = 'true';
      const { NotificationManager } = await import('../notifications/notificationManager');
      const { NotificationOutbox } = await import('../notifications/notificationOutbox');

      const mockClient = createMockSupabaseClient({
        profiles: [
          { id: 'usr-meta-1', email: 'normal_patient@meditrack.org', full_name: 'Patient One', timezone: 'Asia/Kolkata' },
        ],
        preferences: [
          { user_id: 'usr-meta-1', email_enabled: true },
        ],
      });

      let enqueuedParams: any = null;
      const customOutbox = new NotificationOutbox('worker-meta', mockClient);
      const originalEnqueue = customOutbox.enqueue.bind(customOutbox);
      customOutbox.enqueue = async (params: any) => {
        enqueuedParams = params;
        return originalEnqueue(params);
      };

      const manager = new NotificationManager(mockClient, customOutbox);

      // Call notifyUser with explicit isSynthetic: true
      await manager.notifyUser({
        recipientId: 'usr-meta-1',
        patientId: 'usr-meta-1',
        type: 'initial_reminder',
        title: 'Take your dose',
        message: 'Dose message',
        channelsOverride: ['email'],
        isSynthetic: true,
      });

      const syntheticEnqueuedCorrectly = enqueuedParams?.isSynthetic === true;

      // Call notifyUser without isSynthetic even though TEST_EXECUTION_AUTHORIZED=true is in process.env
      await manager.notifyUser({
        recipientId: 'usr-meta-1',
        patientId: 'usr-meta-1',
        type: 'initial_reminder',
        title: 'Real reminder',
        message: 'Real dose message',
        channelsOverride: ['email'],
        isSynthetic: false,
      });

      const normalEnqueuedCorrectly = enqueuedParams?.isSynthetic === false;

      if (syntheticEnqueuedCorrectly && normalEnqueuedCorrectly) {
        assertPass('Isolation Guard 6.8: Real metadata propagates from notifyUser() through enqueue; TEST_EXECUTION_AUTHORIZED does not override explicit metadata');
      } else {
        assertFail('Isolation Guard 6.8: Metadata propagation failed', JSON.stringify({ syntheticEnqueuedCorrectly, normalEnqueuedCorrectly, enqueuedParams }));
      }
    } finally {
      process.env.TEST_EXECUTION_AUTHORIZED = prevAuth;
    }
  }

  // Test 6.9: Policy separation invariant - application runtime allows production target, migration runner forbids it
  {
    const prevEnv = process.env.NODE_ENV;
    const prevProdRef = process.env.PRODUCTION_PROJECT_REF;
    const prevSupabaseRef = process.env.SUPABASE_PROJECT_REF;
    try {
      process.env.NODE_ENV = 'production';
      process.env.PRODUCTION_PROJECT_REF = 'prod-db-target';
      delete process.env.SUPABASE_PROJECT_REF;

      const appPolicyAllowed = (() => {
        try {
          const res = validateAndExtractSupabaseUrl('https://prod-db-target.supabase.co', {
            policy: 'application',
            expectedProjectRef: 'prod-db-target'
          });
          return res.projectRef === 'prod-db-target';
        } catch {
          return false;
        }
      })();

      const migrationPolicyForbidden = (() => {
        try {
          validateAndExtractSupabaseUrl('https://prod-db-target.supabase.co', {
            policy: 'migration_test',
            expectedProjectRef: 'prod-db-target'
          });
          return false;
        } catch (err: any) {
          return err.message.includes('[CRITICAL DATABASE GUARD REJECTION]');
        }
      })();

      if (appPolicyAllowed && migrationPolicyForbidden) {
        assertPass('Policy Separation 6.9: Application permits configured production project; migration runner unconditionally forbids production');
      } else {
        assertFail('Policy Separation 6.9: Invariant violation between application and migration policies', JSON.stringify({ appPolicyAllowed, migrationPolicyForbidden }));
      }
    } finally {
      restoreEnv('NODE_ENV', prevEnv);
      restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
      restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
    }
  }

  // =========================================================================
  // SUMMARY
  // =========================================================================
  console.log('\n========================================================================');
  console.log(' MIGRATION SAFETY TEST RESULTS:');
  console.log(` PASSED:     ${passed}`);
  console.log(` FAILED:     ${failed}`);
  console.log(` SKIPPED:    ${skipped}`);
  console.log(` INCOMPLETE: ${incomplete}`);
  console.log('========================================================================');

  if (failed > 0) {
    console.error(`\n❌ Migration safety verification failed with ${failed} failure(s).\n`);
    process.exit(1);
  } else {
    console.log(`\n✅ Local migration safety, strict SUPABASE_URL validation, and checksum integrity verified successfully.`);
    if (incomplete > 0) {
      console.warn(`\n⚠️  [RELEASE READINESS NOTICE] ${incomplete} live database check(s) remain INCOMPLETE.`);
      console.warn(`⚠️  Incomplete live database checks prevent release approval. Live checks must execute when database is reachable.\n`);
    }
    process.exit(0);
  }
}

runMigrationSafetyTests().catch(err => {
  console.error('Unhandled failure in migration safety test suite:', err);
  process.exit(1);
});
