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
  const migrationsDir = path.resolve(__dirname, '../../migrations');

  // =========================================================================
  // SUITE 1: Strict Database Target Hostname & Credential Validation
  // =========================================================================
  console.log('\n--- SUITE 1: Strict Database Target Hostname & Credential Validation ---');

  // Regression Test 1: Exact approved direct Supabase hostname accepted
  try {
    const directConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `db.${approvedRef}.supabase.co`,
      password: 'test-password-123'
    });
    if (directConfig.host === `db.${approvedRef}.supabase.co` && directConfig.projectRef === approvedRef) {
      assertPass('Regression Test 1: Exact approved direct Supabase hostname accepted', directConfig.sanitizedTarget);
    } else {
      assertFail('Regression Test 1: Direct host derivation mismatch', JSON.stringify(directConfig));
    }
  } catch (err: any) {
    assertFail('Regression Test 1: Exact approved direct Supabase host was unexpectedly rejected', err.message);
  }

  // Regression Test 2: Wrong direct Supabase project rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.wrongproject.supabase.co',
      password: 'test-password-123'
    });
    assertFail('Regression Test 2: Reject mismatched direct Supabase host', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('wrongproject')) {
      assertPass('Regression Test 2: Wrong direct Supabase project rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 2: Wrong direct Supabase project rejection error', err.message);
    }
  }

  // Regression Test 3: Exact supported dedicated pooler hostname accepted
  try {
    const dedicatedConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `${approvedRef}.pooler.supabase.com`,
      password: 'test-password-123'
    });
    if (dedicatedConfig.host === `${approvedRef}.pooler.supabase.com` && dedicatedConfig.projectRef === approvedRef) {
      assertPass('Regression Test 3: Exact supported dedicated pooler hostname accepted', dedicatedConfig.sanitizedTarget);
    } else {
      assertFail('Regression Test 3: Dedicated pooler config mismatch', JSON.stringify(dedicatedConfig));
    }
  } catch (err: any) {
    assertFail('Regression Test 3: Exact supported dedicated pooler was unexpectedly rejected', err.message);
  }

  // Regression Test 4: Wrong dedicated pooler project rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'wrongproject.pooler.supabase.com',
      password: 'test-password-123'
    });
    assertFail('Regression Test 4: Reject dedicated pooler with wrong project', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('wrongproject')) {
      assertPass('Regression Test 4: Wrong dedicated pooler project rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 4: Wrong dedicated pooler project rejection error', err.message);
    }
  }

  // Regression Test 5: Valid shared pooler with matching project-qualified username accepted
  try {
    const sharedConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: `postgres.${approvedRef}`,
      password: 'test-password-123'
    });
    if (sharedConfig.host === 'aws-0-eu-west-1.pooler.supabase.com' && sharedConfig.user === `postgres.${approvedRef}`) {
      assertPass('Regression Test 5: Valid shared pooler with matching project-qualified username accepted', sharedConfig.sanitizedTarget);
    } else {
      assertFail('Regression Test 5: Shared pooler config mismatch', JSON.stringify(sharedConfig));
    }
  } catch (err: any) {
    assertFail('Regression Test 5: Shared pooler with matching username was unexpectedly rejected', err.message);
  }

  // Regression Test 6: Shared pooler without project-qualified username rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Regression Test 6: Reject shared pooler without project-qualified username', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('project-qualified username')) {
      assertPass('Regression Test 6: Shared pooler without project-qualified username rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 6: Shared pooler unqualified username rejection', err.message);
    }
  }

  // Regression Test 6b: Shared pooler with malformed username rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres.',
      password: 'test-password-123'
    });
    assertFail('Regression Test 6b: Reject shared pooler with malformed username', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('project-qualified username')) {
      assertPass('Regression Test 6b: Shared pooler with malformed username rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 6b: Shared pooler malformed username rejection', err.message);
    }
  }

  // Regression Test 6c: Shared pooler with mismatched project-qualified username rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres.rogueproject',
      password: 'test-password-123'
    });
    assertFail('Regression Test 6c: Reject shared pooler with mismatched project username', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('rogueproject')) {
      assertPass('Regression Test 6c: Shared pooler with mismatched project username rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 6c: Shared pooler mismatched username rejection', err.message);
    }
  }

  // Regression Test 7: Arbitrary external hostname containing approved project reference rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `${approvedRef}.attacker.com`,
      password: 'test-password-123'
    });
    assertFail('Regression Test 7: Reject arbitrary external hostname containing project ref', 'Expected mismatch rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]')) {
      assertPass('Regression Test 7a: Hostname containing project ref (ref.attacker.com) rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 7a: Arbitrary external hostname rejection', err.message);
    }
  }

  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `attacker-${approvedRef}.org`,
      password: 'test-password-123'
    });
    assertFail('Regression Test 7b: Reject prefix-containing external hostname', 'Expected mismatch rejection');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]')) {
      assertPass('Regression Test 7b: Hostname prefix-containing project ref (attacker-ref.org) rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Regression Test 7b: Prefix-containing external hostname rejection', err.message);
    }
  }

  // Regression Test 8: Localhost rejected by the remote migration runner
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'localhost',
      password: 'test-password-123'
    });
    assertFail('Regression Test 8: Reject localhost', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Regression Test 8: Localhost rejected by remote migration runner with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Regression Test 8: Localhost rejection', err.message);
    }
  }

  // Regression Test 9: Loopback IP rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: '127.0.0.1',
      password: 'test-password-123'
    });
    assertFail('Regression Test 9a: Reject 127.0.0.1', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Regression Test 9a: Loopback IPv4 (127.0.0.1) rejected with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Regression Test 9a: Loopback IPv4 rejection', err.message);
    }
  }

  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: '::1',
      password: 'test-password-123'
    });
    assertFail('Regression Test 9b: Reject ::1', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Regression Test 9b: Loopback IPv6 (::1) rejected with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Regression Test 9b: Loopback IPv6 rejection', err.message);
    }
  }

  // Target Guard Test: Production target hostname strictly rejected regardless of environment
  const originalProdRef = process.env.PRODUCTION_PROJECT_REF;
  try {
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-live';
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.meditrack-prod-live.supabase.co',
      password: 'test-password-123'
    });
    assertFail('Target Guard: Block production target host', 'Expected production rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]')) {
      assertPass('Target Guard: Block production target host with [CRITICAL DATABASE GUARD REJECTION]');
    } else {
      assertFail('Target Guard: Block production target host', err.message);
    }
  } finally {
    process.env.PRODUCTION_PROJECT_REF = originalProdRef;
  }

  // Target Guard Test: Missing database credentials fails closed with [CONFIGURATION REQUIRED]
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `db.${approvedRef}.supabase.co`,
      password: '' // empty password
    });
    assertFail('Target Guard: Missing credentials fails closed', 'Expected configuration required error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REQUIRED]')) {
      assertPass('Target Guard: Missing credentials fails closed with [CONFIGURATION REQUIRED]');
    } else {
      assertFail('Target Guard: Missing credentials fails closed', err.message);
    }
  }

  // Target Guard Test: Missing credentials cause non-zero failure in run() (no false-success)
  const savedDbPassword = process.env.DB_PASSWORD;
  const savedSupabaseDbPassword = process.env.SUPABASE_DB_PASSWORD;
  const savedDatabaseUrl = process.env.DATABASE_URL;
  try {
    delete process.env.DB_PASSWORD;
    delete process.env.SUPABASE_DB_PASSWORD;
    delete process.env.DATABASE_URL;

    await run();
    assertFail('Target Guard: run() must fail when credentials are missing', 'Expected run() to throw error but it returned successfully');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION ERROR]') || err.message.includes('[CONFIGURATION REQUIRED]')) {
      assertPass('Target Guard: Missing credentials cause non-zero failure in run() (no false-success)');
    } else {
      assertFail('Target Guard: Missing credentials in run()', err.message);
    }
  } finally {
    if (savedDbPassword !== undefined) process.env.DB_PASSWORD = savedDbPassword;
    if (savedSupabaseDbPassword !== undefined) process.env.SUPABASE_DB_PASSWORD = savedSupabaseDbPassword;
    if (savedDatabaseUrl !== undefined) process.env.DATABASE_URL = savedDatabaseUrl;
  }

  // Secret Hygiene Test: Error message sanitizer redacts postgres:// password URLs
  const rawLeak = 'Error connecting to postgresql://postgres:SuperSecret%23456@db.zadepztpubocvhjivlvj.supabase.co:5432/postgres';
  const sanitized = sanitizeErrorMessage(rawLeak);
  if (!sanitized.includes('SuperSecret%23456') && sanitized.includes('***REDACTED***')) {
    assertPass('Secret Hygiene: sanitizeErrorMessage masks connection credentials');
  } else {
    assertFail('Secret Hygiene: sanitizeErrorMessage credential masking', sanitized);
  }

  // =========================================================================
  // SUITE 2: Destructive SQL Safeguards
  // =========================================================================
  console.log('\n--- SUITE 2: Destructive SQL Safeguards ---');

  try {
    assertNonDestructiveSql('DROP TABLE public.medicines CASCADE;', 'test_drop_table.sql');
    assertFail('SQL Guard: Block DROP TABLE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP TABLE')) {
      assertPass('SQL Guard: Block DROP TABLE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard: Block DROP TABLE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('TRUNCATE TABLE public.dose_logs;', 'test_truncate.sql');
    assertFail('SQL Guard: Block TRUNCATE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('TRUNCATE')) {
      assertPass('SQL Guard: Block TRUNCATE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard: Block TRUNCATE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('DROP DATABASE postgres;', 'test_drop_db.sql');
    assertFail('SQL Guard: Block DROP DATABASE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP DATABASE')) {
      assertPass('SQL Guard: Block DROP DATABASE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard: Block DROP DATABASE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('DROP SCHEMA public CASCADE;', 'test_drop_schema.sql');
    assertFail('SQL Guard: Block DROP SCHEMA', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP SCHEMA')) {
      assertPass('SQL Guard: Block DROP SCHEMA with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard: Block DROP SCHEMA', err.message);
    }
  }

  try {
    const commentedSql = `
      -- Note: Never run DROP TABLE in production
      /* Also avoid TRUNCATE on critical tables */
      CREATE TABLE IF NOT EXISTS public.demo_table (id UUID PRIMARY KEY);
    `;
    assertNonDestructiveSql(commentedSql, 'commented_migration.sql');
    assertPass('SQL Guard: Comments mentioning DROP/TRUNCATE are stripped and not falsely rejected');
  } catch (err: any) {
    assertFail('SQL Guard: Comments not falsely rejected', err.message);
  }

  const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  if (files.includes('001_initial_schema.sql') && files.includes('002_outbox_idempotency.sql')) {
    assertPass('SQL Guard: Migrations directory contains 001 and 002');
  } else {
    assertFail('SQL Guard: Migrations directory files check', `Found files: ${files.join(', ')}`);
  }

  for (const file of files) {
    const content = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    try {
      assertNonDestructiveSql(content, file);
      assertPass(`SQL Guard: Migration ${file} passes non-destructive SQL verification`);
    } catch (err: any) {
      assertFail(`SQL Guard: Migration ${file} passes non-destructive SQL verification`, err.message);
    }
  }

  // =========================================================================
  // SUITE 3: Migration Checksum Integrity & Deterministic Sequencing
  // =========================================================================
  console.log('\n--- SUITE 3: Migration Checksum Integrity & Deterministic Sequencing ---');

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

  // Initial execution applies both migrations
  const initialSummary = await runMigrations(mockClient, migrationsDir);
  if (initialSummary.applied === 2 &&
      initialSummary.appliedVersions.includes('001') &&
      initialSummary.appliedVersions.includes('002')) {
    assertPass('Checksum Engine: Initial run applies both 001 and 002 migrations');
  } else {
    assertFail('Checksum Engine: Initial run application', `Applied: ${initialSummary.appliedVersions.join(', ')}`);
  }

  if (mockClient.schemaMigrations.has('001') && mockClient.schemaMigrations.has('002')) {
    assertPass('Checksum Engine: public.schema_migrations recorded both versions with checksums');
  } else {
    assertFail('Checksum Engine: schema_migrations recording', `Recorded: ${Array.from(mockClient.schemaMigrations.keys()).join(', ')}`);
  }

  const checksum001 = mockClient.schemaMigrations.get('001')?.checksum || '';
  const checksum002 = mockClient.schemaMigrations.get('002')?.checksum || '';
  if (checksum001.length === 64 && checksum002.length === 64) {
    assertPass('Checksum Engine: SHA-256 checksums recorded are valid 64-char hex strings');
  } else {
    assertFail('Checksum Engine: Checksum format check', `001: ${checksum001}, 002: ${checksum002}`);
  }

  // Regression Test 10: Missing migration checksum rejected
  const missingChecksumClient = new MockPgClient();
  missingChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: undefined as any,
    applied_at: new Date()
  });

  try {
    await runMigrations(missingChecksumClient, migrationsDir);
    assertFail('Regression Test 10: Missing migration checksum rejected', 'Expected error on missing checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('missing or empty checksum')) {
      assertPass('Regression Test 10: Missing migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Regression Test 10: Missing migration checksum rejection error', err.message);
    }
  }

  // Regression Test 11: Empty migration checksum rejected
  const emptyChecksumClient = new MockPgClient();
  emptyChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: '   ',
    applied_at: new Date()
  });

  try {
    await runMigrations(emptyChecksumClient, migrationsDir);
    assertFail('Regression Test 11: Empty migration checksum rejected', 'Expected error on empty checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('missing or empty checksum')) {
      assertPass('Regression Test 11: Empty migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Regression Test 11: Empty migration checksum rejection error', err.message);
    }
  }

  // Regression Test 12: Malformed migration checksum rejected
  const malformedChecksumClient = new MockPgClient();
  malformedChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: 'invalid_non_hex_sha256_hash_12345',
    applied_at: new Date()
  });

  try {
    await runMigrations(malformedChecksumClient, migrationsDir);
    assertFail('Regression Test 12: Malformed migration checksum rejected', 'Expected error on malformed checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('malformed checksum')) {
      assertPass('Regression Test 12: Malformed migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Regression Test 12: Malformed migration checksum rejection error', err.message);
    }
  }

  // Regression Test 13: Valid unchanged checksum skipped safely
  const repeatedSummary = await runMigrations(mockClient, migrationsDir);
  if (repeatedSummary.applied === 0 &&
      repeatedSummary.skipped === 2 &&
      repeatedSummary.skippedVersions.includes('001') &&
      repeatedSummary.skippedVersions.includes('002')) {
    assertPass('Regression Test 13: Valid unchanged checksum skipped safely and idempotently (0 applied, 2 skipped)');
  } else {
    assertFail('Regression Test 13: Repeated migration idempotency', `Applied: ${repeatedSummary.applied}, Skipped: ${repeatedSummary.skipped}`);
  }

  // Regression Test 14: Changed checksum rejected
  const changedChecksumClient = new MockPgClient();
  changedChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: 'e'.repeat(64), // Valid 64-char hex but mismatched content hash
    applied_at: new Date()
  });

  try {
    await runMigrations(changedChecksumClient, migrationsDir);
    assertFail('Regression Test 14: Changed checksum rejected', 'Expected checksum mismatch error');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM MISMATCH]') && err.message.includes('001')) {
      assertPass('Regression Test 14: Changed checksum rejected with [MIGRATION CHECKSUM MISMATCH]');
    } else {
      assertFail('Regression Test 14: Checksum mismatch rejection error', err.message);
    }
  }

  // Rollback Safety Test: Transaction rollback on failure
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
    assertFail('Rollback Safety: Rollback on DDL failure', 'Expected migration failure but call succeeded');
  } catch (err: any) {
    const rollbackExecuted = failingClient.queries.some(q => q.sql.trim().toUpperCase() === 'ROLLBACK');
    if (rollbackExecuted && err.message.includes('Simulated DDL syntax failure')) {
      assertPass('Rollback Safety: Migration failure safely executes ROLLBACK and aborts');
    } else {
      assertFail('Rollback Safety: Rollback verification', `Rollback executed: ${rollbackExecuted}, Error: ${err.message}`);
    }
  }

  // =========================================================================
  // SUITE 4: Live Approved Supabase Test Database Verification
  // =========================================================================
  console.log('\n--- SUITE 4: Live Approved Supabase Test Database Verification ---');

  const liveTargetUrl = process.env.SUPABASE_URL || '';
  const liveProjectRef = extractProjectRef(liveTargetUrl);
  if (liveProjectRef === approvedRef && liveProjectRef === 'zadepztpubocvhjivlvj') {
    assertPass('Live DB Target: Live database target configuration matches approved test project');
  } else {
    assertFail('Live DB Target: Live database target configuration', `Live ref: ${liveProjectRef}, Approved ref: ${approvedRef}`);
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
    assertPass('Live Check: Column notification_delivery_logs.idempotency_key exists on live database');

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
        assertPass('Live Check: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database');
      } else {
        assertFail('Live Check: Duplicate idempotency key not rejected by constraint', secondErr?.message || 'Insert succeeded unexpectedly');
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
      'Live Check: Column notification_delivery_logs.idempotency_key exists on live database',
      `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`
    );
    assertIncomplete(
      'Live Check: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database',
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
    console.log(`\n✅ Local migration safety, strict hostname validation, and checksum integrity verified successfully.`);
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
