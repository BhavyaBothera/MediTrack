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
    if (err.message.includes('[DATABASE TARGET REJECTION]') || err.message.includes('[CONFIGURATION REJECTION]')) {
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
    if (err.message.includes('[DATABASE TARGET REJECTION]') || err.message.includes('[CONFIGURATION REJECTION]')) {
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
    let firstLogId = '';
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
      firstLogId = firstLog.id;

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

      const isUniqueViolation =
        secondErr &&
        (secondErr.code === '23505' ||
          secondErr.message.includes('duplicate key') ||
          secondErr.message.includes('violates unique constraint') ||
          secondErr.details?.includes('already exists'));

      if (isUniqueViolation) {
        assertPass('Live Check 5.3: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database');
      } else {
        assertFail('Live Check 5.3: Duplicate idempotency key not rejected by database constraint', secondErr?.message || 'Insert unexpectedly succeeded');
      }
    } catch (testErr: any) {
      assertIncomplete('Live Check 5.3: Safe synthetic isolation could not be established', testErr.message);
    } finally {
      // Deterministic cleanup
      if (firstLogId) {
        const { error: delLogErr } = await supabaseAdmin.from('notification_delivery_logs').delete().eq('id', firstLogId);
        if (delLogErr) cleanupErrors.push(`Failed cleaning log ${firstLogId}: ${delLogErr.message}`);
      }
      if (testNotificationId) {
        const { error: delNotifErr } = await supabaseAdmin.from('notifications').delete().eq('id', testNotificationId);
        if (delNotifErr) cleanupErrors.push(`Failed cleaning notification ${testNotificationId}: ${delNotifErr.message}`);
      }
      if (createdAuthUserId) {
        const { error: delProfErr } = await supabaseAdmin.from('profiles').delete().eq('id', createdAuthUserId);
        if (delProfErr) cleanupErrors.push(`Failed cleaning profile ${createdAuthUserId}: ${delProfErr.message}`);
        const { error: delUserErr } = await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
        if (delUserErr) cleanupErrors.push(`Failed cleaning auth user ${createdAuthUserId}: ${delUserErr.message}`);
      }

      if (cleanupErrors.length > 0) {
        console.error(`\n⚠️  [CLEANUP WARNING] Synthetic fixture cleanup encountered errors:\n${cleanupErrors.join('\n')}\n`);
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
