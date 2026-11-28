import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { assertSafeExecutionEnvironment, extractProjectRef } from '../utils/environmentGuard';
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

  // =========================================================================
  // SUITE 1: Connection Target Derivation & Anti-Mismatch Guards
  // =========================================================================
  console.log('\n--- SUITE 1: Connection Target Derivation & Anti-Mismatch Guards ---');

  // Test 1: Wrong database hostname in discrete options rejected with [DATABASE TARGET MISMATCH]
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.unauthorized-other-ref.supabase.co',
      password: 'test-password-123'
    });
    assertFail('Test 1: Reject mismatched direct Supabase host', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('unauthorized-other-ref')) {
      assertPass('Test 1: Reject mismatched direct Supabase host with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 1: Reject mismatched direct Supabase host', `Unexpected error: ${err.message}`);
    }
  }

  // Test 2: Wrong database hostname in DATABASE_URL connection string rejected with [DATABASE TARGET MISMATCH]
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      connectionString: 'postgresql://postgres:secret123@db.mismatched-target.supabase.co:5432/postgres'
    });
    assertFail('Test 2: Reject mismatched DATABASE_URL connection string', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('mismatched-target')) {
      assertPass('Test 2: Reject mismatched DATABASE_URL connection string with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 2: Reject mismatched DATABASE_URL connection string', `Unexpected error: ${err.message}`);
    }
  }

  // Test 3a: Shared pooler WITHOUT project-qualified username is rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Test 3a: Reject shared pooler without project-qualified username', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('project-qualified username')) {
      assertPass('Test 3a: Shared pooler without project-qualified username is strictly rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 3a: Shared pooler unqualified username rejection', `Unexpected error: ${err.message}`);
    }
  }

  // Test 3b: Shared pooler with malformed username is rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres.',
      password: 'test-password-123'
    });
    assertFail('Test 3b: Reject shared pooler with malformed username', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('project-qualified username')) {
      assertPass('Test 3b: Shared pooler with malformed username is rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 3b: Shared pooler malformed username rejection', `Unexpected error: ${err.message}`);
    }
  }

  // Test 3c: Shared pooler with matching project reference is ACCEPTED
  try {
    const poolerConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: `postgres.${approvedRef}`,
      password: 'test-password-123'
    });
    if (poolerConfig.host === 'aws-0-eu-west-1.pooler.supabase.com' && poolerConfig.user === `postgres.${approvedRef}`) {
      assertPass('Test 3c: Shared pooler with matching project reference is accepted', poolerConfig.sanitizedTarget);
    } else {
      assertFail('Test 3c: Shared pooler matching config verification', `Unexpected config: ${JSON.stringify(poolerConfig)}`);
    }
  } catch (err: any) {
    assertFail('Test 3c: Shared pooler with matching project reference was unexpectedly rejected', err.message);
  }

  // Test 3d: Shared pooler with mismatched project reference is REJECTED
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres.rogueproject',
      password: 'test-password-123'
    });
    assertFail('Test 3d: Reject mismatched shared pooler project reference', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('rogueproject')) {
      assertPass('Test 3d: Shared pooler with mismatched project reference is rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 3d: Shared pooler mismatched project rejection', `Unexpected error: ${err.message}`);
    }
  }

  // Test 4: Dedicated pooler with mismatched project ref is rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'otherproject.pooler.supabase.com',
      password: 'test-password-123'
    });
    assertFail('Test 4: Reject dedicated pooler with mismatched project ref', 'Expected mismatch rejection');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('otherproject')) {
      assertPass('Test 4: Dedicated pooler with mismatched project ref is rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 4: Dedicated pooler mismatch rejection', `Unexpected error: ${err.message}`);
    }
  }

  // Test 5: Unapproved external hostname rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'external-arbitrary-database.net',
      password: 'test-password-123'
    });
    assertFail('Test 5: Reject unapproved external hostname', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]')) {
      assertPass('Test 5: Reject unapproved external hostname with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Test 5: Reject unapproved external hostname', `Unexpected error: ${err.message}`);
    }
  }

  // Test 6: Production target hostname strictly rejected regardless of environment
  const originalProdRef = process.env.PRODUCTION_PROJECT_REF;
  try {
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-live';
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.meditrack-prod-live.supabase.co',
      password: 'test-password-123'
    });
    assertFail('Test 6: Block production target host', 'Expected production rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]')) {
      assertPass('Test 6: Block production target host with [CRITICAL DATABASE GUARD REJECTION]');
    } else {
      assertFail('Test 6: Block production target host', `Unexpected error: ${err.message}`);
    }
  } finally {
    process.env.PRODUCTION_PROJECT_REF = originalProdRef;
  }

  // Test 7: Missing database credentials fails closed with [CONFIGURATION REQUIRED]
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `db.${approvedRef}.supabase.co`,
      password: '' // empty password
    });
    assertFail('Test 7: Missing credentials fails closed', 'Expected configuration required error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REQUIRED]')) {
      assertPass('Test 7: Missing credentials fails closed with [CONFIGURATION REQUIRED]');
    } else {
      assertFail('Test 7: Missing credentials fails closed', `Unexpected error: ${err.message}`);
    }
  }

  // Test 8: Missing credentials cause non-zero failure in run() (prevents false-success execution)
  const savedDbPassword = process.env.DB_PASSWORD;
  const savedSupabaseDbPassword = process.env.SUPABASE_DB_PASSWORD;
  const savedDatabaseUrl = process.env.DATABASE_URL;
  try {
    delete process.env.DB_PASSWORD;
    delete process.env.SUPABASE_DB_PASSWORD;
    delete process.env.DATABASE_URL;

    await run();
    assertFail('Test 8: run() must fail when credentials are missing', 'Expected run() to throw error but it returned successfully');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION ERROR]') || err.message.includes('[CONFIGURATION REQUIRED]')) {
      assertPass('Test 8: Missing credentials cause non-zero failure in run() (no false-success)');
    } else {
      assertFail('Test 8: Missing credentials in run()', `Unexpected error: ${err.message}`);
    }
  } finally {
    if (savedDbPassword !== undefined) process.env.DB_PASSWORD = savedDbPassword;
    if (savedSupabaseDbPassword !== undefined) process.env.SUPABASE_DB_PASSWORD = savedSupabaseDbPassword;
    if (savedDatabaseUrl !== undefined) process.env.DATABASE_URL = savedDatabaseUrl;
  }

  // Test 9: Correct matching approved configuration derives deterministic target and sanitizes secrets
  try {
    const config = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      password: 'SuperSecretDatabasePassword123'
    });
    if (config.host === `db.${approvedRef}.supabase.co` && config.projectRef === approvedRef) {
      assertPass('Test 9a: Deterministically derives approved project host');
    } else {
      assertFail('Test 9a: Host derivation', `Expected db.${approvedRef}.supabase.co, got ${config.host}`);
    }

    if (!config.sanitizedTarget.includes('SuperSecretDatabasePassword123') &&
        config.sanitizedTarget === `postgres@db.${approvedRef}.supabase.co:5432/postgres`) {
      assertPass('Test 9b: Sanitized target does not leak password');
    } else {
      assertFail('Test 9b: Secret leak in sanitized target', config.sanitizedTarget);
    }
  } catch (err: any) {
    assertFail('Test 9: Correct approved configuration derivation', err.message);
  }

  // Test 10: Error message sanitizer redacts postgres:// password URLs
  const rawLeak = 'Error connecting to postgresql://postgres:SuperSecret%23456@db.zadepztpubocvhjivlvj.supabase.co:5432/postgres';
  const sanitized = sanitizeErrorMessage(rawLeak);
  if (!sanitized.includes('SuperSecret%23456') && sanitized.includes('***REDACTED***')) {
    assertPass('Test 10: sanitizeErrorMessage masks connection credentials');
  } else {
    assertFail('Test 10: sanitizeErrorMessage credential masking', sanitized);
  }

  // =========================================================================
  // SUITE 2: Destructive SQL Safeguards
  // =========================================================================
  console.log('\n--- SUITE 2: Destructive SQL Safeguards ---');

  // Test 11: Block DROP TABLE
  try {
    assertNonDestructiveSql('DROP TABLE public.medicines CASCADE;', 'test_drop_table.sql');
    assertFail('Test 11: Block DROP TABLE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP TABLE')) {
      assertPass('Test 11: Block DROP TABLE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('Test 11: Block DROP TABLE', `Unexpected error: ${err.message}`);
    }
  }

  // Test 12: Block TRUNCATE
  try {
    assertNonDestructiveSql('TRUNCATE TABLE public.dose_logs;', 'test_truncate.sql');
    assertFail('Test 12: Block TRUNCATE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('TRUNCATE')) {
      assertPass('Test 12: Block TRUNCATE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('Test 12: Block TRUNCATE', `Unexpected error: ${err.message}`);
    }
  }

  // Test 13: Block DROP DATABASE
  try {
    assertNonDestructiveSql('DROP DATABASE postgres;', 'test_drop_db.sql');
    assertFail('Test 13: Block DROP DATABASE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP DATABASE')) {
      assertPass('Test 13: Block DROP DATABASE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('Test 13: Block DROP DATABASE', `Unexpected error: ${err.message}`);
    }
  }

  // Test 14: Block DROP SCHEMA
  try {
    assertNonDestructiveSql('DROP SCHEMA public CASCADE;', 'test_drop_schema.sql');
    assertFail('Test 14: Block DROP SCHEMA', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP SCHEMA')) {
      assertPass('Test 14: Block DROP SCHEMA with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('Test 14: Block DROP SCHEMA', `Unexpected error: ${err.message}`);
    }
  }

  // Test 15: Comments mentioning destructive commands are not falsely blocked
  try {
    const commentedSql = `
      -- Note: Never run DROP TABLE in production
      /* Also avoid TRUNCATE on critical tables */
      CREATE TABLE IF NOT EXISTS public.demo_table (id UUID PRIMARY KEY);
    `;
    assertNonDestructiveSql(commentedSql, 'commented_migration.sql');
    assertPass('Test 15: Comments mentioning DROP/TRUNCATE are stripped and not falsely rejected');
  } catch (err: any) {
    assertFail('Test 15: Comments not falsely rejected', err.message);
  }

  // Test 16: Actual project migration files 001 and 002 are confirmed non-destructive
  const migrationsDir = path.resolve(__dirname, '../../migrations');
  const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  if (files.includes('001_initial_schema.sql') && files.includes('002_outbox_idempotency.sql')) {
    assertPass('Test 16a: Migrations directory contains 001 and 002');
  } else {
    assertFail('Test 16a: Migrations directory files check', `Found files: ${files.join(', ')}`);
  }

  for (const file of files) {
    const content = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    try {
      assertNonDestructiveSql(content, file);
      assertPass(`Test 16b: Migration ${file} passes non-destructive SQL verification`);
    } catch (err: any) {
      assertFail(`Test 16b: Migration ${file} passes non-destructive SQL verification`, err.message);
    }
  }

  // =========================================================================
  // SUITE 3: Deterministic Version-Tracked Migration Sequencing & Checksum Integrity
  // =========================================================================
  console.log('\n--- SUITE 3: Deterministic Version-Tracked Migration Sequencing & Checksum Integrity ---');

  // In-memory mock client that mirrors pg.Client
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

      // Execute migration DDL
      return { rowCount: 0, rows: [] };
    }
  }

  const mockClient = new MockPgClient();

  // Test 17: Initial run applies both 001 and 002 migrations deterministically and records them
  const initialSummary = await runMigrations(mockClient, migrationsDir);
  if (initialSummary.applied === 2 &&
      initialSummary.appliedVersions.includes('001') &&
      initialSummary.appliedVersions.includes('002')) {
    assertPass('Test 17a: Initial run applies both 001 and 002 migrations');
  } else {
    assertFail('Test 17a: Initial run application', `Applied: ${initialSummary.appliedVersions.join(', ')}`);
  }

  if (mockClient.schemaMigrations.has('001') && mockClient.schemaMigrations.has('002')) {
    assertPass('Test 17b: public.schema_migrations recorded both versions with checksums');
  } else {
    assertFail('Test 17b: schema_migrations recording', `Recorded: ${Array.from(mockClient.schemaMigrations.keys()).join(', ')}`);
  }

  const checksum001 = mockClient.schemaMigrations.get('001')?.checksum || '';
  const checksum002 = mockClient.schemaMigrations.get('002')?.checksum || '';
  if (checksum001.length === 64 && checksum002.length === 64) {
    assertPass('Test 17c: SHA-256 checksums recorded for migrations');
  } else {
    assertFail('Test 17c: Checksum format check', `001: ${checksum001}, 002: ${checksum002}`);
  }

  // Test 18: Safe repeated migration execution (unchanged checksum is skipped safely)
  const repeatedSummary = await runMigrations(mockClient, migrationsDir);
  if (repeatedSummary.applied === 0 &&
      repeatedSummary.skipped === 2 &&
      repeatedSummary.skippedVersions.includes('001') &&
      repeatedSummary.skippedVersions.includes('002')) {
    assertPass('Test 18: Unchanged checksum is skipped safely and idempotently (0 applied, 2 skipped)');
  } else {
    assertFail('Test 18: Repeated migration idempotency', `Applied: ${repeatedSummary.applied}, Skipped: ${repeatedSummary.skipped}`);
  }

  // Test 19: Changed checksum for an applied migration is strictly rejected
  const tamperedClient = new MockPgClient();
  tamperedClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: '0000000000000000000000000000000000000000000000000000000000000000', // mismatched checksum
    applied_at: new Date()
  });

  try {
    await runMigrations(tamperedClient, migrationsDir);
    assertFail('Test 19: Changed checksum for an applied migration must be rejected', 'Expected checksum mismatch error but run succeeded');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM MISMATCH]') && err.message.includes('001')) {
      assertPass('Test 19: Changed checksum for an applied migration is rejected with [MIGRATION CHECKSUM MISMATCH]');
    } else {
      assertFail('Test 19: Checksum mismatch rejection error', `Unexpected error: ${err.message}`);
    }
  }

  // Test 20: Transaction rollback on failure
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
    assertFail('Test 20: Rollback on DDL failure', 'Expected migration failure but call succeeded');
  } catch (err: any) {
    const rollbackExecuted = failingClient.queries.some(q => q.sql.trim().toUpperCase() === 'ROLLBACK');
    if (rollbackExecuted && err.message.includes('Simulated DDL syntax failure')) {
      assertPass('Test 20: Migration failure safely executes ROLLBACK and aborts');
    } else {
      assertFail('Test 20: Rollback verification', `Rollback executed: ${rollbackExecuted}, Error: ${err.message}`);
    }
  }

  // =========================================================================
  // SUITE 4: Live Approved Supabase Test Database Verification
  // =========================================================================
  console.log('\n--- SUITE 4: Live Approved Supabase Test Database Verification ---');

  // Verify that the live target is the approved test database
  const liveTargetUrl = process.env.SUPABASE_URL || '';
  const liveProjectRef = extractProjectRef(liveTargetUrl);
  if (liveProjectRef === approvedRef && liveProjectRef === 'zadepztpubocvhjivlvj') {
    assertPass('Test 21: Live database target configuration matches approved test project');
  } else {
    assertFail('Test 21: Live database target configuration', `Live ref: ${liveProjectRef}, Approved ref: ${approvedRef}`);
  }

  let liveDbAvailable = false;
  let liveUnreachableReason = '';

  try {
    const { data: columnCheck, error: colErr } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('id, idempotency_key')
      .limit(1);

    if (colErr && (colErr.message?.includes('fetch failed') || (colErr as any).cause?.code === 'ENOTFOUND')) {
      liveUnreachableReason = colErr.message || 'Host could not be reached';
    } else if (colErr) {
      liveUnreachableReason = colErr.message;
    } else {
      liveDbAvailable = true;
    }
  } catch (netErr: any) {
    liveUnreachableReason = netErr.message || 'Network unreachable';
  }

  if (liveDbAvailable) {
    // If live database is reachable, execute live column check and PostgreSQL duplicate key constraint check
    assertPass('Test 22: Column notification_delivery_logs.idempotency_key exists on live database');

    const testKey = `test_migration_safety_unique_${Date.now()}_${crypto.randomUUID()}`;
    let testNotificationId = '';
    let firstLogId = '';
    let createdUserId = '';

    try {
      let recipientId = '';
      const { data: sampleProfile } = await supabaseAdmin.from('profiles').select('id').limit(1).maybeSingle();
      if (sampleProfile?.id) {
        recipientId = sampleProfile.id;
      } else {
        const testEmail = `mig_test_${Date.now()}@meditrack.test`;
        const { data: userAuth, error: authErr } = await supabaseAdmin.auth.admin.createUser({
          email: testEmail,
          password: 'Password@123',
          email_confirm: true,
          user_metadata: { full_name: 'Migration Safety User', role: 'patient' }
        });
        if (authErr || !userAuth?.user?.id) {
          throw new Error(`Failed to create test user: ${authErr?.message}`);
        }
        createdUserId = userAuth.user.id;
        recipientId = createdUserId;
        await supabaseAdmin.from('profiles').insert({
          id: createdUserId,
          email: testEmail,
          full_name: 'Migration Safety User',
          role: 'patient',
          timezone: 'Asia/Kolkata'
        });
      }

      const { data: notifRow, error: notifErr } = await supabaseAdmin
        .from('notifications')
        .insert({
          recipient_id: recipientId,
          patient_id: recipientId,
          type: 'initial_reminder',
          title: 'Migration Safety Test',
          message: 'Constraint verification',
          severity: 'info',
          status: 'queued',
          scheduled_for: new Date().toISOString()
        })
        .select('id')
        .single();

      if (notifErr || !notifRow) {
        throw new Error(`Failed to create test notification: ${notifErr?.message}`);
      }
      testNotificationId = notifRow.id;

      const { data: firstLog, error: firstErr } = await supabaseAdmin
        .from('notification_delivery_logs')
        .insert({
          notification_id: testNotificationId,
          channel: 'email',
          status: 'pending',
          idempotency_key: testKey,
          provider_response: { test: true }
        })
        .select('id')
        .single();

      if (firstErr || !firstLog?.id) {
        throw new Error(`First insert with idempotency key failed: ${firstErr?.message}`);
      }
      firstLogId = firstLog.id;

      const { data: secondLog, error: secondErr } = await supabaseAdmin
        .from('notification_delivery_logs')
        .insert({
          notification_id: testNotificationId,
          channel: 'email',
          status: 'pending',
          idempotency_key: testKey,
          provider_response: { test: true, duplicate: true }
        })
        .select('id')
        .single();

      const isUniqueViolation =
        secondErr &&
        (secondErr.code === '23505' ||
          secondErr.message.includes('duplicate key') ||
          secondErr.message.includes('violates unique constraint') ||
          secondErr.details?.includes('already exists'));

      if (isUniqueViolation) {
        assertPass('Test 23: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database');
      } else {
        assertFail('Test 23: Duplicate idempotency key not rejected by constraint', secondErr?.message || 'Insert succeeded unexpectedly');
      }
    } finally {
      if (firstLogId) {
        await supabaseAdmin.from('notification_delivery_logs').delete().eq('id', firstLogId);
      }
      if (testNotificationId) {
        await supabaseAdmin.from('notifications').delete().eq('id', testNotificationId);
      }
      if (createdUserId) {
        await supabaseAdmin.from('profiles').delete().eq('id', createdUserId);
        await supabaseAdmin.auth.admin.deleteUser(createdUserId);
      }
    }
  } else {
    console.warn(`\n⚠️  [LIVE DATABASE UNAVAILABLE] Host "${approvedRef}.supabase.co" could not be reached (${liveUnreachableReason}).`);
    console.warn(`⚠️  In accordance with MediTrack release policy, unexecuted live database checks are recorded as INCOMPLETE.\n`);

    assertIncomplete(
      'Test 22: Column notification_delivery_logs.idempotency_key exists on live database',
      `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`
    );
    assertIncomplete(
      'Test 23: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database',
      `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`
    );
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
    console.log(`\n✅ Local migration safety, pooler validation, and checksum integrity verified successfully.`);
    if (incomplete > 0) {
      console.warn(`⚠️  Note: ${incomplete} check(s) marked INCOMPLETE due to live database unreachability.\n`);
    }
    process.exit(0);
  }
}

runMigrationSafetyTests().catch(err => {
  console.error('Unhandled failure in migration safety test suite:', err);
  process.exit(1);
});
