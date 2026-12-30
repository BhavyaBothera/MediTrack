# MediTrack — Phase 5.1.4: Migration Runner Hardening Report (Source-Only)

**Phase Scope:** Source-code remediation and offline verification of Phase 5.1.2 findings **H-01** and **H-02** only.  
**Date:** 2026-12-30  
**HEAD Commit SHA:** `152f6c19494f9b6d90424506f88902efcda8fd05` (`main`, no commit or push performed)  
**Database Connections / SQL Executions / Remote Writes:** **0 (NONE)**

---

## 1. H-01 / H-02 Finding and Remediation Mapping

| Audit Finding | Defect Identified (Phase 5.1.2) | Phase 5.1.4 Remediation | Status |
|---|---|---|---|
| **H-01a** | Exported functions in `migrate.ts` (`runMigrations`, `ensureSchemaMigrationsTable`, `auditRemoteMigrationsPg`, etc.) executed without internal environment/authorization/production guards (only CLI wrappers checked them). | Added centralized `assertMigrationExecutionGuard(mode, operationName)` and `assertClientConnectionBoundary(client, mode, operationName)` enforced at the boundary of every exported DB-facing function in `migrate.ts` (and `assertClientConnectionBoundary` inside `baselineRepair.ts` `executeBaselineRepair()`). | Remediated at source level (offline-verified) |
| **H-01b** | `runMigrationsWithLockHeld()` checked only version + checksum, ignoring filename mismatches, missing/out-of-order historical migrations, orphaned/extra remote rows, duplicate versions/filenames, and invalid version/filename formats. | Added pure shared classifier `verifyMigrationLedgerState()` used by both `runMigrationsWithLockHeld()` and `auditRemoteMigrationsPg()`, backed by non-deduplicating `getAppliedMigrationRowsInternal()`. Write mode aborts before any DDL/transaction on blocking drift; audit mode separates `blockingErrors` from `warnings`. | Remediated at source level (offline-verified) |
| **H-01c / M-02 (partial)** | `ROLLBACK` in `runMigrationsWithLockHeld()` ran outside a nested `try/catch`, risking masking the original migration error on disconnect; `runRemoteMigrationAudit()` did not open `BEGIN TRANSACTION READ ONLY`. | Wrapped `ROLLBACK` in nested `try/catch` (preserving original error), warned on `pg_advisory_unlock` returning `false`, and wrapped `auditRemoteMigrationsPg()` inside `BEGIN TRANSACTION READ ONLY ... COMMIT` (`ROLLBACK` on error) in `runRemoteMigrationAudit()`. | Remediated at source level (offline-verified) |
| **H-02a** | `migrate.ts` used advisory lock `(472026, 2)` while `baselineRepair.ts` used `(472026, 1)`, failing to mutually exclude concurrent migration and baseline-repair runs. | Defined single canonical constant pair `MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1 = 472026` and `MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2 = 1` in `backend/src/config/database.ts`. Re-exported `MIGRATION_ADVISORY_LOCK_KEY1/2` (`migrate.ts`) and `BASELINE_ADVISORY_LOCK_KEY1/2` (`baselineRepair.ts`) directly from that single source. | Remediated at source level (offline-verified) |
| **H-02b** | `database.ts` `validateTarget()` permitted Transaction Pooler port `6543` and non-5432 pooler ports even for session-level advisory lock operations. | Added `assertSessionAffinityConnection()` and `requireSessionAffinity?: boolean` to `database.ts` `resolveDatabaseConfig()`. Enforced in `migrate.ts` `run()`, `assertClientConnectionBoundary()` (`migration_write` mode), `baselineRepair.ts`, and `staging-preflight.ts` check `S8`. Generic non-lock callers retain explicit port flexibility (no silent rewrite or direct-host fallback). | Remediated at source level (offline-verified) |

---

## 2. Files Modified and Added

| File | Action | Purpose |
|---|---|---|
| `backend/src/config/database.ts` | Modified | Added canonical `MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1/2`, `PoolMode`, `SessionAffinityTarget`, `assertSessionAffinityConnection()`, URL `pgbouncer` / `pool_mode` / `pooler_mode` parsing, and optional `requireSessionAffinity` flag on `resolveDatabaseConfig()`. |
| `backend/src/scripts/migrate.ts` | Modified | Added `assertMigrationExecutionGuard()`, `assertClientConnectionBoundary()`, private unexported internal helpers for trusted orchestration, `verifyMigrationLedgerState()`, `formatMigrationLedgerBlockingError()`, `readLocalMigrationEntries()`, raw-array `getAppliedMigrationRowsInternal()`, guarded all 9 exported DB-facing functions, aliased `MIGRATION_ADVISORY_LOCK_KEY1/2`, passed `requireSessionAffinity: true` in `run()`, wrapped `ROLLBACK` in `try/catch`, checked `pg_advisory_unlock` return value, wrapped `runRemoteMigrationAudit()` in `BEGIN TRANSACTION READ ONLY`, and extended `RemoteMigrationAuditReport` with `ledgerIssues`, `blockingErrors`, and `warnings`. |
| `backend/src/scripts/baselineRepair.ts` | Modified | Replaced hardcoded lock literals with aliases to `MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1/2`, passed `requireSessionAffinity: true` in `assertBaselineRepairProjectIdentity()` and `resolveBaselineRepairDbConfig()`, and called `assertClientConnectionBoundary()` in `executeBaselineRepair()`. |
| `backend/src/scripts/staging-preflight.ts` | Modified | Parsed `pgbouncer` / `pool_mode` / `pooler_mode` in `tryParseDatabaseUrl()` and enforced `assertSessionAffinityConnection()` in check `S8`. |
| `backend/src/scripts/test-phase-5.1-hardening-offline.ts` | Modified | Wrapped runner calls (`ensureSchemaMigrationsTable`, `runMigrations`) inside synthetic hermetic `withStagingEnv()` (including clearing `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_SECRET_KEY`) so new function-boundary guards are exercised rather than bypassed. |
| `backend/src/scripts/test-phase-5.1.1-hardening-offline.ts` | Modified | Wrapped `protectSchemaMigrationsTable()` call inside synthetic hermetic `withStagingEnv()` with `TEST_EXECUTION_AUTHORIZED='true'` and cleared `SUPABASE_*` key variables. |
| `backend/src/scripts/test-phase-5.1.4-migration-runner-offline.ts` | Added | New 75-assertion offline regression suite covering H-01 guards, full ledger verification, shared advisory locks, pooler rejection, and error preservation. |
| `backend/package.json` | Modified | Added `"test:phase-5.1.4:offline": "ts-node src/scripts/test-phase-5.1.4-migration-runner-offline.ts"`. |
| `docs/phase-5.1.4-migration-runner-hardening-report.md` | Added | This Phase 5.1.4 report. |

Migrations `001`–`007` were **not** modified. `.env`, `.env.staging`, credentials, and authorization flags were **not** modified.

---

## 3. Guard Design & Trust Boundary

1. **Centralized Guard (`assertMigrationExecutionGuard(mode, operationName)`):**
   - Invokes `assertSafeExecutionEnvironment(operationName)` unconditionally: rejects `NODE_ENV=production`, requires `TEST_EXECUTION_AUTHORIZED=true`, requires explicit non-empty `APPROVED_TEST_PROJECT_REF`, validates `SUPABASE_URL` strictly under `migration_test` policy (unconditionally rejecting `KNOWN_PRODUCTION_PROJECT_REFS` including `zadepztpubocvhjivlvj` and any `PRODUCTION_PROJECT_REF`), and rejects mismatched Supabase API-key JWT `ref` claims.
   - Distinguishes `'migration_write'` vs `'read_only_audit'`: when `MEDITRACK_READ_ONLY_AUDIT === 'true'`, every `'migration_write'` export throws `[MODE REJECTION]` while `'read_only_audit'` (`auditRemoteMigrationsPg`, `getAppliedMigrationVersions`, `inspectMigration005DuplicatePreflightPg`, `assertMigration005PreflightCleanPg`) remains usable.
   - Ignores caller-supplied booleans/objects (there is no `skipGuard`, `authorized`, or caller-overridable mode parameter).
2. **Client Connection Metadata Boundary (`assertClientConnectionBoundary(client, mode, operationName)`):**
   - Requires a client with a `query()` method.
   - Inspects optional `host`, `port`, `user`, `connectionString`, `poolMode`, `pgbouncer`, and `client.connectionParameters` metadata when present: rejects localhost/loopback (`[DATABASE TARGET REJECTION]`), production project references in host or username (`[CRITICAL DATABASE GUARD REJECTION]`), project mismatches vs `APPROVED_TEST_PROJECT_REF` (`[DATABASE TARGET MISMATCH]`), and non-session-affine poolers in `'migration_write'` mode (`[SESSION AFFINITY REJECTION]`).
   - Note: mock clients without connection properties still pass `assertClientConnectionBoundary` *only after* `assertMigrationExecutionGuard` succeeds.
3. **Internal Trusted Orchestration:**
   - Guarded exports delegate to module-private (unexported) helpers (`ensureSchemaMigrationsTableInternal`, `acquireMigrationAdvisoryLockInternal`, `releaseMigrationAdvisoryLockInternal`, `getAppliedMigrationRowsInternal`, `inspectMigration005DuplicatePreflightPgInternal`, `assertMigration005PreflightCleanPgInternal`).
   - Inside `runMigrations()`, guard checks execute once at entry; cleanup in `finally` calls `releaseMigrationAdvisoryLockInternal()` so a mid-run env mutation cannot strand an acquired session lock.
4. **Guarded Exports (`9` DB-facing functions + `3` CLI entry points):**
   - Write mode: `runMigrations`, `ensureSchemaMigrationsTable`, `protectSchemaMigrationsTable`, `acquireMigrationAdvisoryLock`, `releaseMigrationAdvisoryLock`, `run`.
   - Read-only mode: `auditRemoteMigrationsPg`, `getAppliedMigrationVersions`, `inspectMigration005DuplicatePreflightPg`, `assertMigration005PreflightCleanPg`, `runReadOnlyPreflight005`, `runRemoteMigrationAudit`.

---

## 4. Migration Ledger Verification Behavior

Implemented in `verifyMigrationLedgerState(localEntries, remoteRows, { schemaMigrationsExists })`:

| Condition | Issue Code | Severity | Write Mode (`runMigrations`) | Audit Mode (`auditRemoteMigrationsPg`) |
|---|---|---|---|---|
| Local filename doesn't match `^([0-9]+)_([A-Za-z0-9][A-Za-z0-9._-]*)\.sql$` | `INVALID_LOCAL_FILENAME` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` |
| Local version non-numeric or disagrees with filename prefix | `INVALID_LOCAL_VERSION` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` |
| Duplicate local version (exact or canonical numeric, e.g. `001` & `1`) | `DUPLICATE_LOCAL_VERSION` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` |
| Duplicate local filename (case-insensitive) | `DUPLICATE_LOCAL_FILENAME` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` |
| Remote version empty or non-numeric | `INVALID_REMOTE_VERSION` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` (`INVALID_REMOTE_ENTRY`) |
| Remote name malformed, path traversal, or prefix mismatches version | `INVALID_REMOTE_NAME` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` (`INVALID_REMOTE_ENTRY`) |
| Duplicate remote version (exact or canonical numeric) | `DUPLICATE_REMOTE_VERSION` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` (`DUPLICATE_ENTRY`) |
| Duplicate remote filename (case-insensitive) | `DUPLICATE_REMOTE_FILENAME` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` (`DUPLICATE_ENTRY`) |
| Remote row missing from local directory | `ORPHANED_REMOTE_LEDGER_ENTRY` | `error` | Aborts before any DDL/tx; never deletes/modifies row | Listed in `blockingErrors` (`ORPHANED_REMOTE_ENTRY`) |
| Same version, `remote.name !== local.file` | `FILENAME_MISMATCH` | `error` | Aborts before any DDL/tx | Listed in `blockingErrors` (`FILENAME_MISMATCH`) |
| Missing, empty, or non-64-hex checksum | `CHECKSUM_INVALID` | `error` | Aborts (`[MIGRATION CHECKSUM INVALID]`) | Listed in `blockingErrors` (`INVALID_CHECKSUM`) |
| Checksum SHA-256 differs from local file | `CHECKSUM_MISMATCH` | `error` | Aborts (`[MIGRATION CHECKSUM MISMATCH]`) | Listed in `blockingErrors` (`MISMATCH`) |
| Local file missing from remote, **earlier than** highest applied remote version (gap) | `MISSING_REMOTE_RECORD` | `error` | Aborts before any DDL/tx (blocks out-of-order replay) | Listed in `blockingErrors` (`MISSING_REMOTE_RECORD`) |
| Local file missing from remote, **after** highest applied remote version (pending tail) | `MISSING_REMOTE_RECORD` | `warning` | Allowed and applied in numeric order | Listed in `warnings` (`MISSING_REMOTE_RECORD`) |
| `public.schema_migrations` absent | *(status)* | info | Created & protected atomically, applies `001`–`007` | Reports `SCHEMA_MIGRATIONS_ABSENT` |

Raw remote rows are read into an array (`getAppliedMigrationRowsInternal`) rather than a `Map` before verification so duplicate rows cannot silently overwrite one another. Existing error tags (`[MIGRATION CHECKSUM INVALID]`, `[MIGRATION CHECKSUM MISMATCH]`, `[MIGRATION 005 PREFLIGHT BLOCKED]`) remain preserved. For migration `005`, duplicate preflight still runs immediately prior to `BEGIN` (preserving Phase 4.6 test contract `Preflight 4.10`).

---

## 5. Advisory Lock Key & Pooling Behavior

- **Canonical Key Pair:** `MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY1 = 472026`, `MEDITRACK_MIGRATION_ADVISORY_LOCK_KEY2 = 1` in `backend/src/config/database.ts`.
- **Cross-Tool Mutual Exclusion:**
  - `migrate.ts` acquires session-level `pg_try_advisory_lock(472026, 1)` (surviving per-migration `COMMIT` calls) and aborts immediately with `[MIGRATION LOCK BUSY]` if held.
  - `baselineRepair.ts` acquires transaction-level `pg_advisory_xact_lock(472026, 1)` inside its single `BEGIN ... COMMIT` transaction.
  - Because PostgreSQL session-level and transaction-level advisory locks share the same lock namespace, both tools now contend on `(472026, 1)`.
- **Cleanup & Error Preservation:**
  - `runMigrations()` releases `(472026, 1)` in `finally` using `releaseMigrationAdvisoryLockInternal()`.
  - If `ROLLBACK` throws (e.g., dropped socket), it is caught and logged as a sanitized warning without masking the primary migration error.
  - If `pg_advisory_unlock` throws or returns `false`, it is logged as a sanitized warning without masking the primary migration error or completed summary.
- **Session Affinity / Pooler Rejection (`assertSessionAffinityConnection()`):**
  - Blocks `pgbouncer=true` (URL query or `DB_PGBOUNCER=true`).
  - Blocks `pool_mode=transaction` / `pooler_mode=transaction` (URL query or `DB_POOL_MODE` / `PGPOOLMODE`).
  - Blocks port `6543` unconditionally (Supabase Transaction Pooler default port).
  - Blocks any port other than `5432` on `*.pooler.supabase.com` hosts.
  - Never rewrites ports or falls back silently to `db.<ref>.supabase.co`.

---

## 6. Offline Verification Results (Exact Commands & Outcomes)

All commands executed locally inside the sandbox with zero database or network connections.

### Full Batch Run (First Pass After Source Edits)

| Command | Exit Code | Results |
|---|---:|---|
| `.\backend\node_modules\.bin\tsc.cmd -p backend/tsconfig.json --noEmit` | `0` | Clean, zero diagnostics |
| `npm --prefix backend run test:phase-5.1.4:offline` | `0` | `PASSED=75, FAILED=0` |
| `npm --prefix backend run test:phase-5.1.1:offline` | `1` | Failed at `protectSchemaMigrationsTable` (`[DATABASE TARGET MISMATCH]`: `SUPABASE_SERVICE_ROLE_KEY` from `.env` leaked into synthetic test env — caught by the new guard!) |
| `npm --prefix backend run test:phase-5.1:offline` | `1` | Failed at `ensureSchemaMigrationsTable` (`[DATABASE TARGET MISMATCH]`: same `.env` JWT leak — caught by the new guard!) |
| `npm --prefix backend run test:rls:offline` | `0` | `PASSED=76, FAILED=0` |
| `npm --prefix backend run test:baseline-repair:offline` | `0` | `PASSED=16, FAILED=0` |
| `npm --prefix backend run test:production-protection:offline` | `0` | `PASSED=23, FAILED=0` |
| `npm --prefix backend run test:staging-preflight:offline` | `0` | `PASSED=39, FAILED=0` |
| `npm --prefix backend run test:db-config` | `0` | `19 passed, 0 failed, 19 total` |

### Targeted Re-Run After Making Test Harnesses Hermetic (`SUPABASE_*` Cleared in `withStagingEnv`)

| Command | Exit Code | Results |
|---|---:|---|
| `.\backend\node_modules\.bin\tsc.cmd -p backend/tsconfig.json --noEmit` | `0` | Clean, zero diagnostics |
| `npm --prefix backend run test:phase-5.1.1:offline` | `0` | `PASSED=48, FAILED=0` |
| `npm --prefix backend run test:phase-5.1:offline` | `0` | `PASSED=48, FAILED=0` |
| `npm --prefix backend run test:phase-5.1.4:offline` | `0` | `PASSED=75, FAILED=0` |

### Explicitly NOT Run (Safety Constraints)
- `migrate:staging`, `audit:staging`, `repair-baseline:staging`
- `test:migration`, `test:migration:offline` (top-level `assertSafeExecutionEnvironment()` reads untouched `.env`/auth flags)
- `test:idempotency:live`, `test:outbox`, `test:scheduler`, and any live PostgreSQL / Supabase test

---

## 7. Test Classification (Functional vs Mocked vs Static)

| Suite | Classification | What It Verifies vs Does Not Verify |
|---|---|---|
| `tsc --noEmit` | Static typecheck | Verifies TypeScript compilation only. |
| `test:phase-5.1.4:offline` | **Pure functional** (`verifyMigrationLedgerState`, `assertSessionAffinityConnection`, `resolveDatabaseConfig`, `verifyStagingIdentity`, guard checks) + **mock-based** (`MockRunnerPgClient`, `MockSharedAdvisoryLock`) | Verifies JS/TS control flow, guard enforcement, error preservation, ledger mismatch classification, lock-key sharing, and port/pooler rejections. Does **not** verify live PostgreSQL advisory lock semantics, DDL execution, `pg_roles` grants, or Supabase pooler TCP routing. |
| `test:phase-5.1.1:offline` | **Static SQL/source** + **SQL logic interpreter** + **mock stub** | Verifies SQL text, parsed `007` logic, checksums, and shared ledger protection call. Does **not** verify live `auth.uid()` or PostgreSQL grants. |
| `test:phase-5.1:offline` | **Static SQL/source** + **mock-based** (`MockPgClient`) | Verifies DDL text, query order, busy-lock abort, and `finally` unlock. Does **not** verify real PostgreSQL transactions or locking. |
| `test:rls:offline` | **Static SQL/source** + **mock-based** (`MigrationRunnerMockPgClient`) | Verifies `006` text, manifest, checksums, and runner sequence. Does **not** verify live RLS or `BYPASSRLS`. |
| `test:baseline-repair:offline` | **Mock-based** (`TransactionalMockPgClient`, `MockAdvisoryLockCoordinator`) | Verifies repair control flow, lock-key usage, rollback handling, and manifest-derived parity logic. Does **not** verify real PostgreSQL catalog formatting. |
| `test:production-protection:offline` | **Pure functional / unit** + **spy client** | Verifies production ref rejection across all guarded entry points with 0 queries. |
| `test:staging-preflight:offline` | **Pure functional / unit** | Verifies `verifyStagingIdentity()` checks including new `S8` port `6543` rejection. |
| `test:db-config` | **Pure functional / unit** | Verifies `resolveDatabaseConfig()`, TLS CA handling, URL parsing, and non-lock custom port handling. |

---

## 8. Migration Checksums (001–007 Verified Byte-for-Byte Unchanged)

Computed directly over raw file bytes in `backend/migrations/`:

| File | Bytes | SHA-256 | Matches Phase 5.1.2 Baseline? |
|---|---:|---|---|
| `001_initial_schema.sql` | 23744 | `eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd` | **YES** |
| `002_outbox_idempotency.sql` | 988 | `1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a` | **YES** |
| `003_overdue_alert_reliability.sql` | 2759 | `8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1` | **YES** |
| `004_overdue_dispatch_atomic_fencing.sql` | 3435 | `239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323` | **YES** |
| `005_notification_creation_idempotency.sql` | 10012 | `ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0` | **YES** |
| `006_enable_overdue_dispatches_rls.sql` | 1458 | `f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb` | **YES** |
| `007_security_definer_hardening.sql` | 3082 | `6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d` | **YES** |

`git diff -- backend/migrations/` is empty.

---

## 9. Safety Confirmation

- **Database connections opened:** **0 (NONE)**
- **SQL statements executed against any database:** **0 (NONE)**
- **Migrations / baseline repairs / remote audits executed:** **0 (NONE)**
- **Production project `zadepztpubocvhjivlvj` accessed:** **NO**
- **`.env`, `.env.staging`, credentials, or authorization flags modified:** **NO**

---

## 10. Git Status & Commit Status

- **HEAD:** `152f6c19494f9b6d90424506f88902efcda8fd05` (`main`, zero commits created, nothing pushed)
- **Modified (uncommitted):**
  - `backend/package.json`
  - `backend/src/config/database.ts`
  - `backend/src/scripts/baselineRepair.ts`
  - `backend/src/scripts/migrate.ts`
  - `backend/src/scripts/staging-preflight.ts`
  - `backend/src/scripts/test-phase-5.1-hardening-offline.ts`
  - `backend/src/scripts/test-phase-5.1.1-hardening-offline.ts`
- **Untracked:**
  - `backend/src/scripts/test-phase-5.1.4-migration-runner-offline.ts`
  - `docs/phase-5.1.2-independent-source-audit.md` (prior phase deliverable)
  - `docs/phase-5.1.4-migration-runner-hardening-report.md` (this report)

---

## 11. Remaining Limitations & Out-of-Scope Risks

1. **Out-of-Scope Phase 5.1.2 Findings Still Open:**
   - **C-01 (CRITICAL):** `public.profiles` RLS (`001` L439–446) allows authenticated self-update/insert of `role = 'admin'`, paired with `authController.ts` L18 allowing self-selected `'admin'` registration and `rbac.ts` L45 granting universal cross-patient access. Must be addressed before multi-user staging QA or API testing.
   - **H-03 (HIGH):** `baselineRepair.ts` omits `search_path` and `PUBLIC`/`anon`/`authenticated` `EXECUTE` grant checks on `is_caretaker_for_patient`, silently falls back to `001` when `007` is missing, and requires `006`/`007` state while inserting only `001`–`005`.
   - **H-04 (HIGH):** `001` caretaker `UPDATE` policies on `medicines` and `scheduled_doses` reference zero-policy RLS tables (`caretaker_permissions`, `patient_caretaker_relationships`), blocking direct PostgREST caretaker updates.
   - **M-01 (MEDIUM):** 11 bare `CREATE TRIGGER` statements in `001` are non-idempotent on partial manual retries; unguarded `::uuid` cast in `storage.objects` SELECT policy; redundant unique index pair on `notification_delivery_logs.idempotency_key`.
   - **M-02 (remaining):** `auditRemoteMigrationsPg()` `ddlChecks` still verifies only `001`–`005` objects (does not yet verify `006` RLS, `007` `is_caretaker_for_patient` body/`search_path`/grants, or `schema_migrations` protection).
   - **M-03 (MEDIUM):** `loadBackendEnv()` staging `override: true` does not unset omitted/commented keys (such as `DATABASE_URL`) inherited from the outer shell; `test-migration-safety.ts` top-level guard couples `test:migration:offline` to `.env`.
   - **L-01 (LOW):** `update_updated_at_column()` lacks explicit `search_path`; `is_caretaker_for_patient` allows self-UID arbitrary patient UUID probing (equal to RLS `SELECT` exposure); `baselineRepair.ts` checks Supabase roles unconditionally and ignores extra policies outside `overdue_alert_dispatches`; Phase 5.1.1 report row-5 filename typo.
2. **Phase 5.1.4 Trust-Boundary Caveat:**
   - Guard checks operate in Node.js process space. If a caller intentionally passes an opaque mock or stripped wrapper object lacking `host`/`port`/`user`/`connectionParameters` *after* setting valid staging env vars, `assertClientConnectionBoundary()` cannot introspect the remote TCP endpoint inside PostgreSQL.
   - Live PostgreSQL verification of `pg_try_advisory_lock` + `pg_advisory_xact_lock` contention, `BEGIN TRANSACTION READ ONLY` behavior, `001`–`007` execution on fresh Supabase staging (`douesccdmjudcpmtvqfd`), and pooler session affinity on port `5432` has **not** been performed.
3. **Migration `005` Preflight Ordering:** `assertMigration005PreflightCleanPgInternal()` remains right before `BEGIN` for version `'005'` to preserve existing offline contract `Preflight 4.10` (`uq_deliv_logs_notif_channel` creation inside the transaction still enforces DB-level uniqueness).
4. **Staging Readiness Note:** Resolving H-01 and H-02 improves runner safety, **but overall staging readiness remains `NO-GO`** until **C-01** (and remaining HIGH/audit gaps, plus live staging verification) are addressed.

