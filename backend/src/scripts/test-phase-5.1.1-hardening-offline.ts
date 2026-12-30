/**
 * MediTrack Phase 5.1.1 — Remaining Migration Security Gaps (OFFLINE suite).
 *
 * Verifies, without any database connection:
 *   1. Migration 007 makes public.is_caretaker_for_patient a safe function:
 *      anonymous callers (auth.uid() NULL) get FALSE, a caller can only ask
 *      about its OWN caretaker id, and the accepted-relationship lookup runs
 *      only after both identity guards. The SQL body is PARSED and EXECUTED by
 *      a small interpreter, so the logic is checked, not just keywords.
 *   2. Signature and grants are unchanged/necessary: same (uuid, uuid) signature,
 *      PUBLIC revoked, EXECUTE kept only for anon and authenticated.
 *   3. The runner's manual migration instructions list 001 through 007 in order.
 *   4. Baseline repair protects public.schema_migrations inside its own
 *      transaction (create + REVOKE + RLS), and existing ledgers are protected too.
 *   5. Migration checksums 001-006 are unchanged; 007 has its new checksum.
 *
 * LIMITATION: offline assertions prove SQL text, parsed SQL logic, and runner
 * code paths. They do NOT prove live PostgreSQL grants, RLS enforcement,
 * auth.uid() behavior, or advisory-lock contention.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  SCHEMA_MIGRATIONS_LEDGER_DDL,
  SCHEMA_MIGRATIONS_PROTECTION_DDL,
  protectSchemaMigrationsTable,
} from './migrate';
import {
  HISTORICAL_BASELINE_MIGRATIONS,
  SECURITY_DEFINER_HARDENING_MIGRATION,
  buildBaselineRepairSqlPlan,
  validateLocalBaselineMigrations,
} from './baselineRepair';
import { EXPECTED_MIGRATION_006 } from './baselineSchemaManifest';

const BACKEND_DIR = path.resolve(__dirname, '../..');
const MIGRATIONS_DIR = path.resolve(BACKEND_DIR, 'migrations');
const MIGRATE_TS = path.resolve(__dirname, 'migrate.ts');

const FUNCTION_NAME = 'is_caretaker_for_patient';
const FUNCTION_SIGNATURE =
  'CREATE OR REPLACE FUNCTION public.is_caretaker_for_patient(check_caretaker_id UUID, check_patient_id UUID)';

const STAGING_TEST_PROJECT_REF = 'offline-staging-project-ref';
const MANAGED_ENV_KEYS = [
  'NODE_ENV',
  'TEST_EXECUTION_AUTHORIZED',
  'BASELINE_REPAIR_AUTHORIZED',
  'BASELINE_REPAIR_PROJECT_REF',
  'APPROVED_TEST_PROJECT_REF',
  'SUPABASE_URL',
  'SUPABASE_PROJECT_REF',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SECRET_KEY',
  'PRODUCTION_PROJECT_REF',
  'DATABASE_URL',
];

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

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--.*$/gm, '');
}

function readMigration(file: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8');
}

/* ------------------------------------------------------------------ */
/* SQL logic interpreter for the guarded PL/pgSQL function body        */
/* ------------------------------------------------------------------ */

interface RelationshipRow {
  caretaker_id: string;
  patient_id: string;
  status: string;
}

interface OracleContext {
  /** Value of auth.uid(); null means an anonymous caller. */
  uid: string | null;
  checkCaretakerId: string;
  checkPatientId: string;
  rows: RelationshipRow[];
}

interface ParsedOracle {
  /** Guard conditions in the order they appear in the SQL body. */
  guards: string[];
  /** Raw WHERE text of the final RETURN EXISTS (...) expression. */
  existsWhere: string;
  /** Character offset of the final EXISTS return. */
  existsOffset: number;
}

function extractFunctionBodySql(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+(?:public\\.)?${fnName}\\b[\\s\\S]*?\\$\\$([\\s\\S]*?)\\$\\$`,
    'i'
  );
  const m = sql.match(re);
  return m ? m[1] : '';
}

function parseOracleBody(body: string): ParsedOracle {
  const guards: string[] = [];
  const guardRe = /IF\s+([\s\S]*?)\s+THEN\s+RETURN\s+FALSE\s*;\s*END\s+IF\s*;/gi;
  let m: RegExpExecArray | null;
  while ((m = guardRe.exec(body)) !== null) {
    guards.push(m[1].replace(/\s+/g, ' ').trim());
  }

  const existsRe = /RETURN\s+EXISTS\s*\(\s*SELECT[\s\S]*?WHERE\s+([\s\S]*?)\)\s*;/i;
  const exists = existsRe.exec(body);
  if (!exists) {
    throw new Error('Unable to parse RETURN EXISTS (...) in is_caretaker_for_patient');
  }

  return {
    guards,
    existsWhere: exists[1].replace(/\s+/g, ' ').trim(),
    existsOffset: exists.index,
  };
}

/** Evaluates one IF condition. Throws on an unrecognized condition. */
function evaluateGuard(condition: string, ctx: OracleContext): boolean {
  const cond = condition.replace(/\s+/g, ' ').trim().toLowerCase();

  if (cond === 'auth.uid() is null') return ctx.uid === null;
  if (cond === 'auth.uid() is not null') return ctx.uid !== null;
  if (cond === 'check_caretaker_id is distinct from auth.uid()') return ctx.checkCaretakerId !== ctx.uid;
  if (cond === 'check_caretaker_id is not distinct from auth.uid()') return ctx.checkCaretakerId === ctx.uid;
  if (cond === 'check_caretaker_id <> auth.uid()') return ctx.checkCaretakerId !== ctx.uid;
  if (cond === 'check_caretaker_id != auth.uid()') return ctx.checkCaretakerId !== ctx.uid;
  if (cond === 'check_caretaker_id = auth.uid()') return ctx.checkCaretakerId === ctx.uid;

  throw new Error(`Unsupported guard condition in parsed SQL: "${condition}"`);
}

/** Evaluates the EXISTS (...) row filter against the in-memory relationship rows. */
function evaluateExists(where: string, ctx: OracleContext): boolean {
  const conjuncts = where.split(/\s+and\s+/i);
  const filters: Array<(row: RelationshipRow) => boolean> = [];

  for (const raw of conjuncts) {
    const conjunct = raw.replace(/\s+/g, ' ').trim();
    const m = /^([a-z_]+)\s*=\s*(.+)$/i.exec(conjunct);
    if (!m) throw new Error(`Unsupported EXISTS conjunct in parsed SQL: "${conjunct}"`);
    const column = m[1].toLowerCase();
    const valueExpr = m[2].trim();
    if (!['caretaker_id', 'patient_id', 'status'].includes(column)) {
      throw new Error(`Unsupported EXISTS column in parsed SQL: "${column}"`);
    }

    let expected: string;
    if (/^check_caretaker_id$/i.test(valueExpr)) expected = ctx.checkCaretakerId;
    else if (/^check_patient_id$/i.test(valueExpr)) expected = ctx.checkPatientId;
    else if (/^'[^']*'$/.test(valueExpr)) expected = valueExpr.slice(1, -1);
    else throw new Error(`Unsupported EXISTS value in parsed SQL: "${valueExpr}"`);

    filters.push(row => String((row as any)[column]) === expected);
  }

  return ctx.rows.some(row => filters.every(f => f(row)));
}

/** Executes the parsed function body (guards first, then EXISTS). */
function executeOracle(body: string, ctx: OracleContext): boolean {
  const parsed = parseOracleBody(body);
  if (parsed.guards.length === 0) {
    throw new Error('Parsed body has no IF ... RETURN FALSE guard');
  }
  for (const guard of parsed.guards) {
    if (evaluateGuard(guard, ctx)) return false;
  }
  return evaluateExists(parsed.existsWhere, ctx);
}

function withStagingEnv<T>(fn: () => Promise<T> | T, overrides: Record<string, string> = {}): Promise<T> | T {
  const saved = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.NODE_ENV = 'development';
  process.env.BASELINE_REPAIR_PROJECT_REF = STAGING_TEST_PROJECT_REF;
  process.env.APPROVED_TEST_PROJECT_REF = STAGING_TEST_PROJECT_REF;
  process.env.SUPABASE_URL = `https://${STAGING_TEST_PROJECT_REF}.supabase.co`;
  process.env.DATABASE_URL = `postgresql://postgres.${STAGING_TEST_PROJECT_REF}:offline-test-pass@aws-1-ap-southeast-2.pooler.supabase.com:5432/postgres`;
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
  const restore = () => {
    for (const key of MANAGED_ENV_KEYS) {
      const old = saved.get(key);
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as any).then === 'function') {
      return (out as Promise<T>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

async function main(): Promise<void> {
  console.log('========================================================================');
  console.log(' MEDITRACK – PHASE 5.1.1 REMAINING MIGRATION SECURITY GAPS (OFFLINE)');
  console.log(' [OFFLINE ONLY: no DB connection, no SQL execution, no migration run]');
  console.log('========================================================================\n');

  const raw007 = readMigration(SECURITY_DEFINER_HARDENING_MIGRATION.file);
  const exec007 = stripSqlComments(raw007);
  const body007 = extractFunctionBodySql(exec007, FUNCTION_NAME);

  // ---------------------------------------------------------------
  // 1. SECURITY DEFINER function: actual SQL logic
  // ---------------------------------------------------------------
  assert(body007.length > 0, '1.1 007 defines public.is_caretaker_for_patient');
  assert(
    /SECURITY DEFINER/i.test(exec007) && /SET\s+search_path\s*=\s*public,\s*pg_temp/i.test(exec007),
    '1.2 007 keeps SECURITY DEFINER + search_path = public, pg_temp'
  );

  const parsed = parseOracleBody(body007);
  assert(parsed.guards.length === 2, `1.3 body has exactly two identity guards (got ${parsed.guards.length})`, parsed.guards.join(' | '));
  assert(
    /^auth\.uid\(\) IS NULL$/i.test(parsed.guards[0] || ''),
    '1.4 first guard returns FALSE when auth.uid() is NULL',
    parsed.guards[0] || 'missing'
  );
  assert(
    /^check_caretaker_id\s+(IS DISTINCT FROM|<>|!=)\s+auth\.uid\(\)$/i.test(parsed.guards[1] || ''),
    '1.5 second guard returns FALSE unless check_caretaker_id = auth.uid()',
    parsed.guards[1] || 'missing'
  );
  assert(
    parsed.existsOffset > body007.toLowerCase().lastIndexOf('end if'),
    '1.6 accepted-relationship lookup runs only after both guards'
  );
  assert(
    /caretaker_id\s*=\s*check_caretaker_id/i.test(parsed.existsWhere) &&
      /patient_id\s*=\s*check_patient_id/i.test(parsed.existsWhere) &&
      /status\s*=\s*'accepted'/i.test(parsed.existsWhere),
    '1.7 relationship lookup filters caretaker, patient and status = accepted',
    parsed.existsWhere
  );
  assert(
    !/RETURN\s+TRUE\s*;/i.test(stripSqlComments(body007)),
    '1.8 body never returns TRUE directly (no unconditional allow)'
  );

  // Logic execution against the parsed SQL.
  const callerId = '11111111-1111-1111-1111-111111111111';
  const otherCaretakerId = '22222222-2222-2222-2222-222222222222';
  const patientId = '33333333-3333-3333-3333-333333333333';
  const otherPatientId = '44444444-4444-4444-4444-444444444444';
  const acceptedRows: RelationshipRow[] = [
    { caretaker_id: callerId, patient_id: patientId, status: 'accepted' },
    { caretaker_id: otherCaretakerId, patient_id: patientId, status: 'accepted' },
    { caretaker_id: callerId, patient_id: otherPatientId, status: 'pending' },
  ];

  const cases: Array<{ label: string; ctx: OracleContext; expected: boolean }> = [
    {
      label: '1.9 anonymous caller (auth.uid() NULL) gets FALSE even for a real accepted relationship',
      ctx: { uid: null, checkCaretakerId: callerId, checkPatientId: patientId, rows: acceptedRows },
      expected: false,
    },
    {
      label: '1.10 authenticated caller asking about its own caretaker id with an accepted relationship gets TRUE',
      ctx: { uid: callerId, checkCaretakerId: callerId, checkPatientId: patientId, rows: acceptedRows },
      expected: true,
    },
    {
      label: '1.11 authenticated caller cannot impersonate another caretaker id (oracle blocked)',
      ctx: { uid: callerId, checkCaretakerId: otherCaretakerId, checkPatientId: patientId, rows: acceptedRows },
      expected: false,
    },
    {
      label: '1.12 own caretaker id with a pending (non-accepted) relationship gets FALSE',
      ctx: { uid: callerId, checkCaretakerId: callerId, checkPatientId: otherPatientId, rows: acceptedRows },
      expected: false,
    },
    {
      label: '1.13 own caretaker id with no relationship row gets FALSE',
      ctx: { uid: callerId, checkCaretakerId: callerId, checkPatientId: '55555555-5555-5555-5555-555555555555', rows: acceptedRows },
      expected: false,
    },
    {
      label: '1.14 empty relationship table gets FALSE (does not error)',
      ctx: { uid: callerId, checkCaretakerId: callerId, checkPatientId: patientId, rows: [] },
      expected: false,
    },
  ];

  for (const c of cases) {
    let actual: boolean | string;
    try {
      actual = executeOracle(body007, c.ctx);
    } catch (err: any) {
      actual = `error: ${err?.message || String(err)}`;
    }
    assert(actual === c.expected, c.label, `actual=${String(actual)}, expected=${c.expected}`);
  }

  // ---------------------------------------------------------------
  // 2. Signature and grants preserved / minimal
  // ---------------------------------------------------------------
  assert(exec007.includes(FUNCTION_SIGNATURE), '2.1 function signature is unchanged: (uuid, uuid)');
  assert(/RETURNS\s+BOOLEAN/i.test(exec007), '2.2 function still returns BOOLEAN');
  assert(
    /REVOKE ALL ON FUNCTION public\.is_caretaker_for_patient\(UUID, UUID\) FROM PUBLIC;/.test(exec007),
    '2.3 PUBLIC EXECUTE is revoked'
  );
  assert(
    !/GRANT[\s\S]{0,80}TO\s+PUBLIC/i.test(exec007),
    '2.4 no GRANT is given to PUBLIC'
  );
  assert(
    /GRANT EXECUTE ON FUNCTION public\.is_caretaker_for_patient\(UUID, UUID\) TO authenticated/.test(exec007) &&
      /GRANT EXECUTE ON FUNCTION public\.is_caretaker_for_patient\(UUID, UUID\) TO anon/.test(exec007),
    '2.5 EXECUTE kept exactly for authenticated and anon (RLS evaluation)'
  );
  assert(
    !/GRANT\s+(ALL|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER)\b/i.test(exec007),
    '2.6 no non-EXECUTE privilege is granted on the function'
  );
  assert(
    !/GRANT EXECUTE[^;]*TO\s+service_role/i.test(exec007) &&
      !/TO\s+PUBLIC/i.test(exec007),
    '2.7 no extra EXECUTE grantee beyond anon/authenticated'
  );

  // Call sites: every RLS policy passes auth.uid(), so the new guard matches them.
  const sql001 = readMigration('001_initial_schema.sql');
  const policyCalls = sql001.match(/is_caretaker_for_patient\(auth\.uid\(\),\s*[^)]*\)/g) || [];
  assert(
    policyCalls.length > 0 && policyCalls.every(c => /is_caretaker_for_patient\(auth\.uid\(\),/.test(c)),
    '2.8 all RLS call sites pass auth.uid() as check_caretaker_id',
    `${policyCalls.length} call(s)`
  );
  const allTsFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) allTsFiles.push(full);
    }
  };
  walk(path.resolve(BACKEND_DIR, 'src'));
  const nonTestTsFiles = allTsFiles.filter(f => !/test-|test\.ts$/.test(path.basename(f)));
  const rpcCallSites = nonTestTsFiles.filter(f =>
    /\.rpc\(\s*['"`]is_caretaker_for_patient/.test(fs.readFileSync(f, 'utf-8'))
  );
  assert(
    rpcCallSites.length === 0,
    '2.9 no backend RPC call invokes the function directly (RLS policies only)',
    rpcCallSites.map(f => path.basename(f)).join(', ')
  );

  // ---------------------------------------------------------------
  // 3. Manual migration instructions include 001-007 in order
  // ---------------------------------------------------------------
  const migrateSource = fs.readFileSync(MIGRATE_TS, 'utf-8');
  const instructionLines = migrateSource
    .split('\n')
    .map(l => l.trim())
    .filter(l => /^console\.log\('\d+\.\s+Run backend\/migrations\//.test(l));
  const instructedFiles = instructionLines.map(l => {
    const m = /backend\/migrations\/([0-9]{3}_[A-Za-z0-9_]+\.sql)/.exec(l);
    return m ? m[1] : '';
  });
  const expectedFiles = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter(f => /^[0-9]{3}_.*\.sql$/.test(f))
    .sort();
  assert(
    instructedFiles.join(',') === expectedFiles.join(','),
    '3.1 manual instructions list every migration file in ascending order',
    `got=${instructedFiles.join(',')}, expected=${expectedFiles.join(',')}`
  );
  assert(
    instructedFiles.includes(SECURITY_DEFINER_HARDENING_MIGRATION.file) &&
      instructedFiles[instructedFiles.length - 1] === SECURITY_DEFINER_HARDENING_MIGRATION.file,
    '3.2 manual instructions end with 007 and let it run last'
  );

  // ---------------------------------------------------------------
  // 4. Baseline repair ledger protection
  // ---------------------------------------------------------------
  assert(
    /REVOKE ALL ON TABLE public\.schema_migrations FROM PUBLIC;/.test(SCHEMA_MIGRATIONS_PROTECTION_DDL),
    '4.1 protection revokes PUBLIC on public.schema_migrations'
  );
  assert(
    /FROM anon/.test(SCHEMA_MIGRATIONS_PROTECTION_DDL) &&
      /FROM authenticated/.test(SCHEMA_MIGRATIONS_PROTECTION_DDL),
    '4.2 protection revokes anon and authenticated'
  );
  assert(
    /ALTER TABLE public\.schema_migrations ENABLE ROW LEVEL SECURITY;/.test(SCHEMA_MIGRATIONS_PROTECTION_DDL),
    '4.3 protection enables RLS'
  );
  assert(
    !/CREATE\s+POLICY/i.test(SCHEMA_MIGRATIONS_PROTECTION_DDL),
    '4.4 protection creates zero RLS policies (default deny)'
  );
  assert(
    !/GRANT\b/i.test(SCHEMA_MIGRATIONS_PROTECTION_DDL),
    '4.5 protection grants nothing (owner keeps owner rights)'
  );
  assert(
    !/\bBEGIN;|\bCOMMIT;/i.test(SCHEMA_MIGRATIONS_PROTECTION_DDL),
    '4.6 protection has no transaction control, so it runs inside the caller transaction'
  );
  assert(
    SCHEMA_MIGRATIONS_LEDGER_DDL.includes(SCHEMA_MIGRATIONS_PROTECTION_DDL.trim()) &&
      /\bBEGIN;/.test(SCHEMA_MIGRATIONS_LEDGER_DDL) &&
      /\bCOMMIT;/.test(SCHEMA_MIGRATIONS_LEDGER_DDL),
    '4.7 runner ledger DDL creates and protects the ledger in one transaction'
  );

  const protectionClientQueries: string[] = [];
  await withStagingEnv(
    () =>
      protectSchemaMigrationsTable({
        query: async (sql: string) => {
          protectionClientQueries.push(sql);
          return { rowCount: 0, rows: [] };
        },
      }),
    { TEST_EXECUTION_AUTHORIZED: 'true' }
  );
  assert(
    protectionClientQueries.length === 1 &&
      protectionClientQueries[0].includes('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC') &&
      protectionClientQueries[0].includes('ENABLE ROW LEVEL SECURITY'),
    '4.8 protectSchemaMigrationsTable sends the protection DDL once'
  );

  withStagingEnv(() => {
    const plan = buildBaselineRepairSqlPlan(MIGRATIONS_DIR);
    const beginIdx = plan.indexOf('BEGIN;');
    const createIdx = plan.indexOf('CREATE TABLE IF NOT EXISTS public.schema_migrations');
    const revokeIdx = plan.indexOf('REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;');
    const rlsIdx = plan.indexOf('ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;');
    const commitIdx = plan.lastIndexOf('COMMIT;');
    assert(
      beginIdx >= 0 && createIdx > beginIdx && revokeIdx > createIdx && rlsIdx > revokeIdx && commitIdx > rlsIdx,
      '4.9 baseline repair plan protects an existing OR new ledger inside BEGIN ... COMMIT',
      `begin=${beginIdx}, create=${createIdx}, revoke=${revokeIdx}, rls=${rlsIdx}, commit=${commitIdx}`
    );
    assert(
      !/CREATE\s+POLICY/i.test(plan) && !/GRANT\b/i.test(plan),
      '4.10 baseline repair plan creates no ledger policy and grants nothing'
    );
  });

  const baselineSource = fs.readFileSync(path.resolve(__dirname, 'baselineRepair.ts'), 'utf-8');
  assert(
    /await\s+protectSchemaMigrationsTable\(client\)/.test(baselineSource),
    '4.11 baseline repair calls the shared protection helper'
  );
  assert(
    baselineSource.indexOf('protectSchemaMigrationsTable(client)') >
      baselineSource.indexOf('CREATE TABLE public.schema_migrations'),
    '4.12 ledger protection runs after ledger creation in the same code path'
  );

  // Parity must compare the live function with the 007 definition, not 001.
  const { expectedFunctionBodies } = validateLocalBaselineMigrations(MIGRATIONS_DIR);
  const parityBody = expectedFunctionBodies.get(FUNCTION_NAME) || '';
  assert(
    parityBody.replace(/\s+/g, ' ').includes('auth.uid() IS NULL') &&
      parityBody.replace(/\s+/g, ' ').includes('IS DISTINCT FROM auth.uid()'),
    '4.13 baseline parity expects the hardened 007 function body',
    parityBody.slice(0, 160)
  );
  const originalParityBody = extractFunctionBodySql(readMigration('001_initial_schema.sql'), FUNCTION_NAME)
    .replace(/\r\n/g, '\n')
    .trim();
  assert(
    parityBody.length > 0 && parityBody !== originalParityBody,
    '4.14 parity body is taken from the 007 file, not the historical 001 body'
  );

  // ---------------------------------------------------------------
  // 5. Checksums
  // ---------------------------------------------------------------
  for (const [index, spec] of HISTORICAL_BASELINE_MIGRATIONS.entries()) {
    const actual = sha256File(path.join(MIGRATIONS_DIR, spec.file));
    assert(
      actual === spec.expectedSha256,
      `5.${index + 1} historical ${spec.version} checksum unchanged (${spec.file})`,
      `actual=${actual}, expected=${spec.expectedSha256}`
    );
  }
  const actual006 = sha256File(path.join(MIGRATIONS_DIR, EXPECTED_MIGRATION_006.file));
  assert(actual006 === EXPECTED_MIGRATION_006.sha256, '5.6 006 checksum unchanged', `actual=${actual006}`);

  const actual007 = sha256File(path.join(MIGRATIONS_DIR, SECURITY_DEFINER_HARDENING_MIGRATION.file));
  assert(
    actual007 === SECURITY_DEFINER_HARDENING_MIGRATION.expectedSha256,
    '5.7 007 checksum matches the newly recorded Phase 5.1.1 value',
    `actual=${actual007}, expected=${SECURITY_DEFINER_HARDENING_MIGRATION.expectedSha256}`
  );
  assert(
    actual007 !== '1e1efd2871d57dbc9d3145b331412b3b67e842d24dc5a3e62fa9f42ffbd26806',
    '5.8 007 checksum changed (old Phase 5.1 value is not reused)'
  );
  const body001 = extractFunctionBodySql(readMigration('001_initial_schema.sql'), FUNCTION_NAME);
  assert(
    body001.length > 0 &&
      !/auth\.uid\(\)\s+IS\s+NULL/i.test(body001) &&
      !/IS\s+DISTINCT\s+FROM\s+auth\.uid\(\)/i.test(body001),
    '5.9 001 still holds the original unguarded definition (historical file untouched)'
  );

  console.log('\n========================================================================');
  console.log(` OFFLINE PHASE 5.1.1 RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log(' LIMITATION: SQL text, parsed SQL logic, checksums and runner code only.');
  console.log(' Live grants, RLS enforcement, auth.uid() and lock contention were NOT verified.');
  console.log('========================================================================');
  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal Phase 5.1.1 offline test error:', err);
  process.exit(1);
});
