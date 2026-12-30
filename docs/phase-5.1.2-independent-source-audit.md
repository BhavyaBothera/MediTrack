# MediTrack — Phase 5.1.2: Independent Security Audit & Staging Migration Readiness

**Audit Type:** Source-only independent security and readiness audit (after Phase 5.1.1)  
**Audit Date:** 2026-12-30  
**Target Staging Project:** `douesccdmjudcpmtvqfd`  
**Prohibited Production Project:** `zadepztpubocvhjivlvj` (confirmed main production; never touched)  
**Database Connections / SQL Executions / Mutations Performed:** **0 (NONE)**

---

## 1. Repository State at Audit

- **HEAD Commit SHA:** `152f6c19494f9b6d90424506f88902efcda8fd05`
- **Branch:** `main` (`[origin/main]`, synced prior to creating this report)
- **Working Tree Before Writing Report:** Clean (zero modified, staged, or untracked source files; `backend/.env`, `backend/.env.staging`, and `backend/dist` gitignored and unmodified).
- **Working Tree After Writing Report:** Uncommitted new deliverable `docs/phase-5.1.2-independent-source-audit.md` only; zero code, migration, `.env`, `.env.staging`, or authorization-flag changes were made, and no Git commit was created per audit rules.

---

## 2. Files Inspected

### SQL Migrations (`backend/migrations/`)
- `backend/migrations/001_initial_schema.sql` (lines 1–502)
- `backend/migrations/002_outbox_idempotency.sql` (lines 1–19)
- `backend/migrations/003_overdue_alert_reliability.sql` (lines 1–54)
- `backend/migrations/004_overdue_dispatch_atomic_fencing.sql` (lines 1–116)
- `backend/migrations/005_notification_creation_idempotency.sql` (lines 1–309)
- `backend/migrations/006_enable_overdue_dispatches_rls.sql` (lines 1–25)
- `backend/migrations/007_security_definer_hardening.sql` (lines 1–68)

### Runner, Guards, Config & App Access Paths
- `backend/src/scripts/migrate.ts` (lines 1–886)
- `backend/src/scripts/baselineRepair.ts` (lines 1–1338)
- `backend/src/scripts/baselineSchemaManifest.ts` (lines 1–390)
- `backend/src/scripts/staging-preflight.ts` (lines 1–655)
- `backend/src/config/database.ts` (lines 1–461)
- `backend/src/config/loadEnv.ts` (lines 1–152)
- `backend/src/config/stagingEnvBootstrap.ts` (lines 1–14)
- `backend/src/config/supabase.ts` (lines 1–88)
- `backend/src/utils/environmentGuard.ts` (lines 1–461)
- `backend/src/controllers/authController.ts` (lines 1–140)
- `backend/src/middleware/auth.ts` (lines 1–51)
- `backend/src/middleware/rbac.ts` (lines 1–89)
- Grep across `backend/src/` (and verification that no `frontend/` directory exists in repo) for `.rpc(`, `is_caretaker_for_patient`, `fenced_update_overdue_dispatch`, `create_or_get_idempotent_notification`, `claim_or_create_in_app_delivery`, `overdue_alert_dispatches`, `schema_migrations`, `supabasePublic`, `role === 'admin'`.

### Offline Test Sources Inspected
- `backend/src/scripts/test-phase-5.1.1-hardening-offline.ts` (lines 1–543)
- `backend/src/scripts/test-phase-5.1-hardening-offline.ts` (lines 1–361)
- `backend/src/scripts/test-migration-006-offline.ts` (lines 1–510)
- `backend/src/scripts/test-baseline-repair-offline.ts` (lines 1–1139, core mock/test blocks)
- `backend/src/scripts/test-production-protection-offline.ts` (lines 1–408)
- `backend/src/scripts/test-migration-safety.ts` (lines 600–1030, 1580–1760, 2200–2400)
- Entry imports of `test-outbox-offline.ts`, `test-scheduler-offline.ts`, `test-notification-idempotency-offline.ts`, `test-notification-isolation.ts` (lines 1–45 each)

### Prior Docs Reviewed (Reported Evidence Only)
- `docs/phase-4.8-staging-establishment-report.md` (lines 1–60)
- `docs/phase-4.9-rls-gap-correction-report.md` (lines 1–60)
- `docs/phase-5.0-staging-provisioning-report.md` (lines 1–60)
- `docs/phase-5.1-migration-runner-security-hardening-report.md` (lines 1–60)
- `docs/phase-5.1.1-migration-security-gaps-report.md` (lines 1–60)

---

## 3. Ranked Security & Reliability Findings

| ID | Severity | Area | Summary |
|---|---|---|---|
| **C-01** | **CRITICAL** | RLS / App RBAC | `public.profiles` RLS allows authenticated self-escalation to `role = 'admin'`, granting universal cross-patient access |
| **H-01** | **HIGH** | Migration Runner | Exported runner/audit functions (`runMigrations`, `auditRemoteMigrationsPg`, `ensureSchemaMigrationsTable`) bypass env/target guards; `runMigrations` ignores ledger filename mismatches and extra/missing ledger rows |
| **H-02** | **HIGH** | Concurrency / Pooler | Advisory lock key mismatch between `migrate.ts` `(472026, 2)` and `baselineRepair.ts` `(472026, 1)`; `database.ts` permits Transaction Pooler port `6543` despite session-level locks |
| **H-03** | **HIGH** | Baseline Repair | `baselineRepair.ts` omits `search_path` and `PUBLIC`/`anon`/`authenticated` `EXECUTE` checks on `is_caretaker_for_patient`, silently falls back to `001` if `007` is absent, and enforces a `006`/`007` prerequisite catch-22 |
| **H-04** | **HIGH** | Caretaker RLS | `001` caretaker `UPDATE` policies on `medicines` and `scheduled_doses` query zero-policy RLS tables (`caretaker_permissions`, `patient_caretaker_relationships`) |
| **M-01** | **MEDIUM** | Migration SQL Safety | `001` triggers (`11`) lack idempotency guards; `storage.objects` SELECT policy has unguarded `::uuid` cast; redundant unique index pair on `notification_delivery_logs.idempotency_key` |
| **M-02** | **MEDIUM** | Remote Audit / Rollback | `auditRemoteMigrationsPg` still checks only `001`–`005` (ignores `006`, `007`, and `schema_migrations` RLS/REVOKE) and omits `BEGIN TRANSACTION READ ONLY`; unguarded `ROLLBACK` in `runMigrationsWithLockHeld` catch |
| **M-03** | **MEDIUM** | Env Isolation | `loadBackendEnv` (`override: true`) leaves omitted/commented `.env.staging` keys (such as `DATABASE_URL`) inherited from the outer shell; `test:migration:offline` is coupled to non-hermetic `.env` guard at module import |
| **M-04** | **MEDIUM** | Offline Test Coverage | Offline suites rely on mock clients (`MockPgClient`, JS advisory lock, circular manifest-derived schema state, regex SQL body interpreter) and establish zero live PostgreSQL/PostgREST/Auth/RLS correctness |
| **L-01** | **LOW** | Defense-in-Depth & Hygiene | `update_updated_at_column()` lacks pinned `search_path`; `is_caretaker_for_patient` permits `authenticated` self-UID patient enumeration; `baselineRepair` assumes Supabase roles and ignores extra policies outside `overdue_alert_dispatches`; Phase 5.1.1 report filename typo |

---

## 4. Detailed Findings

### CRITICAL

#### C-01 — Self-Service Privilege Escalation to Universal `admin` Role via `public.profiles` RLS and Public Registration
- **Files & Lines:**
  - `backend/migrations/001_initial_schema.sql`: lines 439–446 (`"Users can update own profile"`, `"Users can insert own profile"`)
  - `backend/src/middleware/auth.ts`: lines 33–44
  - `backend/src/middleware/rbac.ts`: lines 45–47
  - `backend/src/controllers/authController.ts`: lines 18, 75, 119
- **Evidence:**
  1. `authController.ts` returns the Supabase Auth `session` (containing a valid `authenticated` user JWT) on both `register()` (line 75) and `login()` (line 119), and even permits public registration with `role = 'admin'` (`const assignedRole = role === 'caretaker' || role === 'admin' ? role : 'patient'` at line 18).
  2. `middleware/auth.ts` (lines 33–42) populates `req.user.role` directly from `public.profiles.role`.
  3. `middleware/rbac.ts` (lines 45–47) treats `user.role === 'admin'` as unconditional cross-patient access (`if (user.role === 'admin') { return true; }`).
  4. Migration `001` lines 442–446 define `"Users can update own profile"` (`FOR UPDATE USING (auth.uid() = id)`) and `"Users can insert own profile"` (`FOR INSERT WITH CHECK (auth.uid() = id)`) with no `WITH CHECK` constraint preventing changes to `role` or `is_active`, no column-level `REVOKE UPDATE (role)`, and no trigger blocking non-service-role `role` mutations.
- **Impact:** Any authenticated user holding their own Supabase JWT and public anon key can send `PATCH /rest/v1/profiles?id=eq.<their_uuid>` setting `{"role": "admin"}` directly against Supabase PostgREST (or pass `"role": "admin"` to `/api/auth/register`), bypassing every patient/caretaker boundary in the API and gaining read/write access to all patients' clinical data.
- **Remediation:** Add a forward migration (`008`) that prevents `anon`/`authenticated` sessions from setting or modifying `profiles.role` (and `is_active`) via RLS `WITH CHECK` / column `REVOKE UPDATE` + `BEFORE UPDATE` trigger, AND restrict `authController.ts` `register()` so public sign-up cannot assign `'admin'`.

---

### HIGH

#### H-01 — Exported Runner Functions Bypass Environment Guards, and Ledger Verification Ignores Filenames and Extra/Missing Rows
- **Files & Lines:**
  - `backend/src/scripts/migrate.ts`: lines 328–332 (`ensureSchemaMigrationsTable`), 386–412 (`runMigrations`), 449–481 (`runMigrationsWithLockHeld`), 608–830 (`auditRemoteMigrationsPg`)
- **Evidence:**
  1. Only CLI wrapper entry points (`run()`, `runReadOnlyPreflight005()`, `runRemoteMigrationAudit()`) call `assertSafeExecutionEnvironment()`. Exported library functions `runMigrations(client, migrationsDir)`, `ensureSchemaMigrationsTable(client)`, and `auditRemoteMigrationsPg(client, migrationsDir)` execute DDL/SQL directly on any passed `{ query }` client with zero environment, authorization, or production-ref checks (unlike `baselineRepair.ts` `executeBaselineRepair()`, which enforces both `assertBaselineRepairAuthorization` and `assertBaselineRepairProjectIdentity` inside the exported function itself).
  2. Inside `runMigrationsWithLockHeld()` (lines 449–481), when `appliedMap.has(version)` is true, only `checksum` presence, 64-hex format, and SHA-256 equality are verified. The runner never verifies `existing.name === file`, never detects remote `schema_migrations` versions whose local `.sql` file is missing, and never rejects unrecognized extra rows in `schema_migrations`.
  3. Line 483 executes `assertMigration005PreflightCleanPg(client)` prior to `BEGIN` rather than inside the migration transaction.
- **Impact:** Direct programmatic callers of `runMigrations()` lack fail-closed production protection. Ledger drift (renamed migration scripts, deleted local files, or rogue ledger entries) passes silently as skipped.
- **Remediation:** Move or duplicate target/environment safety validation inside `runMigrations()` (or gate it behind an explicit validated context), fail closed on filename mismatches and unexpected/orphaned ledger versions, and execute the migration 005 duplicate preflight inside the `005` `BEGIN ... COMMIT` block.

#### H-02 — Advisory Lock Key Mismatch Between Runner and Baseline Repair, Plus Transaction Pooler Port Allowed
- **Files & Lines:**
  - `backend/src/scripts/migrate.ts`: lines 257–260, 390–396
  - `backend/src/scripts/baselineRepair.ts`: lines 69–70, 1211–1214
  - `backend/src/config/database.ts`: lines 244–250, 298–314
- **Evidence:**
  1. `migrate.ts` acquires `pg_try_advisory_lock(472026, 2)` and states in its lock error (`line 393`): `"Another migration or baseline-repair runner holds the MediTrack advisory lock (472026, 2)"`. However, `baselineRepair.ts` acquires `pg_advisory_xact_lock(472026, 1)` (a different lock key `(472026, 1)`).
  2. `database.ts` `validateTarget()` permits any port `1..65535` on `aws-*.pooler.supabase.com` — including port `6543` (Supabase Transaction Pooler). Because `runMigrations()` relies on session-level `pg_try_advisory_lock` across multiple per-migration transactions, running via Transaction Pooler can route queries across different PostgreSQL backend sessions and orphan or break session advisory locks.
- **Impact:** Concurrent invocation of `migrate` and `--repair-baseline` will not block each other on the advisory lock and can race on `public.schema_migrations` creation/writes. Port `6543` misconfiguration silently breaks session advisory lock guarantees.
- **Remediation:** Synchronize lock coordination so both tools contend on the same lock key (with `baselineRepair` acquiring non-blocking or blocking lock before ledger creation), and reject port `6543` (or non-5432 pooler ports) in `database.ts` / `staging-preflight.ts` for session-lock operations.

#### H-03 — `baselineRepair.ts` Fails to Verify `is_caretaker_for_patient` `search_path`/Grants, Falls Back to Unhardened `001`, and Has `006`/`007` Prerequisite Conflict
- **Files & Lines:**
  - `backend/src/scripts/baselineRepair.ts`: lines 90–116, 308–345, 961–989
- **Evidence:**
  1. In `verifyBaselineRepairInvariantsPg()` (lines 961–989), the 3 restricted RPCs (`fenced_update_overdue_dispatch`, `create_or_get_idempotent_notification`, `claim_or_create_in_app_delivery`) are checked for `security_definer === true`, `proconfig` containing `search_path=public,pg_temp`, and exact `public`/`anon`/`authenticated`/`service_role` privileges. By contrast, lines 984–988 for `is_caretaker_for_patient` check **only** `row.security_definer !== true` — leaving `search_path`, `REVOKE FROM PUBLIC`, and `anon`/`authenticated` `EXECUTE` grants completely unverified.
  2. In `validateLocalBaselineMigrations()` (lines 308–332), `if (fs.existsSync(hardeningPath))` silently falls back to `contentsByVersion.get('001')` if `007_security_definer_hardening.sql` is absent from `migrationsDir`.
  3. `HISTORICAL_BASELINE_MIGRATIONS` inserts only `001`–`005`, yet `verifyBaselineRepairInvariantsPg()` requires `overdue_alert_dispatches` RLS enabled (applied by `006`) and `is_caretaker_for_patient` matching `007`'s body.
- **Impact:** Baseline repair would approve a database whose `is_caretaker_for_patient` had `search_path` reset or `GRANT EXECUTE ... TO PUBLIC`, or if `007` were missing locally. Meanwhile, baseline repair cannot be used on an unrepaired `001`–`005` database unless `006` and `007` were already manually applied without ledger entries. *(Note: a fresh empty staging database should use `migrate:staging`, not `--repair-baseline`.)*
- **Remediation:** Verify `proconfig` (`search_path=public,pg_temp`), `public_execute === false`, `anon_execute === true`, and `authenticated_execute === true` on `is_caretaker_for_patient`; fail closed if `007` is missing; separate pre-006/007 baseline expectations or document/enforce `migrate:staging` exclusively for fresh DBs.

#### H-04 — Caretaker `UPDATE` RLS Policies Query Default-Deny Tables (`caretaker_permissions`, `patient_caretaker_relationships`)
- **Files & Lines:**
  - `backend/migrations/001_initial_schema.sql`: lines 414–415, 455–463 (`medicines`), 469–477 (`scheduled_doses`)
- **Evidence:**
  1. `public.patient_caretaker_relationships` and `public.caretaker_permissions` both have `ENABLE ROW LEVEL SECURITY` (lines 414–415) and **zero RLS policies**.
  2. `"Patients and caretakers with permission can update medicines"` (lines 455–463) and `"Update scheduled doses"` (lines 469–477) perform direct `EXISTS (SELECT 1 FROM public.caretaker_permissions cp JOIN public.patient_caretaker_relationships r ...)` subqueries inside the RLS `USING` expression without `SECURITY DEFINER`.
- **Impact:** Under any direct `authenticated` Supabase/PostgREST request, the subquery runs under the caller's RLS context, reads zero rows from `caretaker_permissions` / `patient_caretaker_relationships`, and denies authorized caretakers. The application currently relies 100% on `supabaseAdmin` (`service_role` `BYPASSRLS`) for caretaker workflows.
- **Remediation:** If direct `authenticated` PostgREST access is ever intended, replace the inline subqueries via a hardened `SECURITY DEFINER` permission helper (mirroring `007`'s `auth.uid()` guard) or narrow `SELECT` RLS policies; otherwise document explicitly that `authenticated` PostgREST writes are unsupported and block them consistently.

---

### MEDIUM

#### M-01 — Non-Idempotent `CREATE TRIGGER` Statements, Unguarded `::uuid` Storage Cast, and Duplicate Unique Index in `001`
- **Files & Lines:**
  - `backend/migrations/001_initial_schema.sql`: lines 37, 58, 91, 116, 150, 195, 218, 247, 283, 340, 362 (`CREATE TRIGGER`); lines 183 (`gen_random_bytes`), 379 & 384 (duplicate unique constraints/indexes); line 499 (`(storage.foldername(name))[1]::uuid`)
- **Evidence:**
  1. All 11 triggers in `001` use bare `CREATE TRIGGER` without `pg_trigger` checks (unlike `003` lines 44–53). Re-running `001` outside an atomic rollback on any partially created schema fails with duplicate trigger errors.
  2. `storage.objects` SELECT policy `"Patients and caretakers can view prescriptions"` (line 499) unconditionally casts `(storage.foldername(name))[1]::uuid`. Any object stored in `prescriptions` without a UUID top-level folder raises `22P02` (`invalid input syntax for type uuid`) when PostgreSQL evaluates that predicate.
  3. `notification_delivery_logs.idempotency_key` defines both column `UNIQUE` (`notification_delivery_logs_idempotency_key_key`, line 379) and `CREATE UNIQUE INDEX IF NOT EXISTS idx_deliv_logs_idempotency` (line 384).
- **Impact:** Partial manual `001` recovery fails on triggers; non-UUID storage paths break PostgREST storage queries; duplicate unique indexes add write overhead.
- **Remediation:** Keep `001` immutable for checksum compatibility; address non-UUID storage regex guard (`~ '^[0-9a-f-]{36}$'`) and redundant index cleanup only in a dedicated future migration after staging baseline validation.

#### M-02 — `auditRemoteMigrationsPg` Audits Only `001`–`005` Objects and Omits `READ ONLY` Transaction Guard; Unguarded `ROLLBACK` in Runner Catch
- **Files & Lines:**
  - `backend/src/scripts/migrate.ts`: lines 500–504, 608–830
- **Evidence:**
  1. `auditRemoteMigrationsPg()` (`npm run audit:staging`) inspects `schema_migrations` checksums for all `*.sql` files, **but** its `ddlChecks` array (lines 691–820) only inspects `001`–`005` tables, columns, indexes, constraints, and 3 functions (`004`/`005`). It does **not** verify migration `006` (`overdue_alert_dispatches` `relrowsecurity = true` and `0` policies), migration `007` (`is_caretaker_for_patient` `proconfig`, normalized `pg_get_functiondef` body, and `PUBLIC`/`anon`/`authenticated` grants), or `schema_migrations` RLS/`REVOKE` status, nor does it wrap queries in `BEGIN TRANSACTION READ ONLY ... COMMIT` (though all issued statements are `SELECT`/`to_regclass`).
  2. Line 501 calls `await client.query('ROLLBACK')` directly inside `catch` without nested `try/catch`; if the PostgreSQL socket dropped mid-migration, `ROLLBACK` fails and masks the original migration error (unlike lines 401–410 which protect `releaseMigrationAdvisoryLock`).
- **Impact:** Running `audit:staging` after `migrate:staging` would report cleanly even if `006` RLS or `007` hardening failed or drifted silently on `is_caretaker_for_patient` / `schema_migrations`.
- **Remediation:** Extend `auditRemoteMigrationsPg()` to verify `006` RLS/zero-policy, `007` `is_caretaker_for_patient` body + `search_path` + grants, and `schema_migrations` protection inside `BEGIN TRANSACTION READ ONLY`, and wrap line 501 `ROLLBACK` in `try/catch`.

#### M-03 — `loadBackendEnv` Staging Override Leaves Commented/Omitted Variables Inherited from Outer Shell
- **Files & Lines:**
  - `backend/src/config/loadEnv.ts`: lines 23–41 (`TRACKED_KEYS`), 101–152 (`loadBackendEnv`)
  - `backend/src/scripts/test-migration-safety.ts`: line 855
- **Evidence:**
  1. `dotenv.config({ path: envFile, override: true })` (line 127) overwrites only keys **explicitly present** in `backend/.env.staging`. In `staging.env.example` (Option B using discrete `DB_*` vars), `DATABASE_URL` is commented out. If the operator's shell already exports `DATABASE_URL`, `loadBackendEnv()` does not clear it, and `resolveDatabaseConfig()` gives `DATABASE_URL` precedence over `backend/.env.staging`'s `DB_HOST`/`DB_USER`! (And `TRACKED_KEYS` omits `SUPABASE_PROJECT_REF`, `BASELINE_REPAIR_PROJECT_REF`, `BASELINE_REPAIR_AUTHORIZED`, and Supabase API keys.)
  2. `test-migration-safety.ts` line 855 runs `assertSafeExecutionEnvironment()` at top level at import time, coupling `test:migration:offline` to whatever `.env` and shell authorization flags happen to exist.
- **Impact:** An inherited shell `DATABASE_URL` or `BASELINE_REPAIR_AUTHORIZED=true` can silently participate in a staging command when `.env.staging` leaves that variable commented out (though cross-project refs still fail `staging-preflight` S9 or `validateTarget`).
- **Remediation:** In staging bootstrap/loader mode, explicitly clear managed DB/Supabase/authorization keys not defined in `.env.staging` before `dotenv.config({ override: true })`, expand `TRACKED_KEYS`, and isolate `test:migration:offline` from `backend/.env`.

#### M-04 — Offline Test Suites Rely on Synthetic Mocks and Custom SQL Regex Evaluators (Zero Live DB Proof)
- **Files & Lines:**
  - `backend/src/scripts/test-phase-5.1.1-hardening-offline.ts`: lines 114–196 (`extractFunctionBodySql`, `parseOracleBody`, `evaluateGuard`, `evaluateExists`), 438–450
  - `backend/src/scripts/test-phase-5.1-hardening-offline.ts`: lines 74–114 (`MockPgClient`)
  - `backend/src/scripts/test-migration-006-offline.ts`: lines 132–188 (`MigrationRunnerMockPgClient`)
  - `backend/src/scripts/test-baseline-repair-offline.ts`: lines 158–282 (`buildHealthyRemoteState`, `MockAdvisoryLockCoordinator`), 284–470 (`TransactionalMockPgClient`)
  - `backend/src/scripts/test-migration-safety.ts`: lines 1647–1705 (`MockPgClient`), 2200–2400 (`createMockSupabaseClient`)
- **Evidence:** See detailed mock gap breakdown in Section 8 below. Most critically:
  1. `test-baseline-repair-offline.ts` constructs its mock "remote database" (`buildHealthyRemoteState()`) from the same local manifest (`extractExpectedColumnsFromMigrations`, `EXPECTED_CONSTRAINTS`, `EXPECTED_INDEXES`, `EXPECTED_TRIGGERS`, `EXPECTED_RLS_POLICIES`) that `baselineRepair.ts` checks against, creating a circular test that never validates PostgreSQL catalog formatting (`format_type`, `pg_get_constraintdef`, `pg_policies`, etc.) produced by fresh `001`–`007` execution.
  2. `test-phase-5.1.1-hardening-offline.ts` evaluates `is_caretaker_for_patient` with a TypeScript regex interpreter limited to 2 `IF` guard forms and simple `AND` equality conjuncts; it cannot validate PostgreSQL `SET search_path = public, pg_temp` resolution against `auth.uid()`, PostgREST JWT claim injection, or real RLS policy interactions.
  3. All advisory lock, transaction rollback, and `REVOKE`/RLS checks run against JS in-memory objects that never parse or enforce SQL DDL, privileges, or `BYPASSRLS`.
- **Impact:** Offline green results do **not** guarantee `001`–`007` compile cleanly in a fresh Supabase instance (e.g., whether `pgcrypto`'s `gen_random_bytes(24)` resolves in `extensions` during `001` DDL, or whether `auth.uid()` succeeds under `SET search_path = public, pg_temp` in `007`).

---

### LOW

#### L-01 — Minor Trigger `search_path`, Self-UID Caretaker Probe, Role Checks, Policy Scope, and Docs Typo
- **Files & Lines:**
  - `backend/migrations/001_initial_schema.sql`: lines 11–17 (`update_updated_at_column` lacks explicit `SET search_path = pg_catalog, pg_temp`; runs `SECURITY INVOKER`).
  - `backend/migrations/007_security_definer_hardening.sql`: lines 31–68 (`service_role` not explicitly granted `EXECUTE` on `is_caretaker_for_patient`, acceptable only while `supabaseAdmin` uses `BYPASSRLS` and never invokes it via RPC; an `authenticated` user can still invoke `/rest/v1/rpc/is_caretaker_for_patient` with their own `auth.uid()` and arbitrary `check_patient_id`, though that matches what RLS `SELECT` on `profiles`/`medicines`/`scheduled_doses` already exposes).
  - `backend/src/scripts/baselineRepair.ts`: lines 906–910 (`has_function_privilege('anon'|'authenticated'|'service_role', ...)` assumes Supabase roles exist, unlike `007` and `migrate.ts` which guard role checks with `pg_roles`); lines 1006–1066 (does not fail on unexpected extra policies on the 16 non-`overdue_alert_dispatches` tables).
  - `docs/phase-5.1.1-migration-security-gaps-report.md`: lines 15–16 (table row 5 says `test-phase-5.1.1-hardening-offline.ts` instead of `test-phase-5.1-hardening-offline.ts`).

---

## 5. Migration Checksum & Integrity Table (Verified Locally)

Exact SHA-256 checksums computed over local `backend/migrations/*.sql` bytes (`crlf=false`, matching UTF-8 digest):

| Version | File | Bytes | Computed Local SHA-256 | Expected Reference SHA-256 | Status vs Code/History | Transaction / Idempotency Notes |
|---|---|---:|---|---|---|---|
| `001` | `001_initial_schema.sql` | 23744 | `eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd` | `eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd` (`HISTORICAL_BASELINE_MIGRATIONS`) | **MATCH (unchanged)** | `BEGIN...COMMIT` compatible; 11 `CREATE TRIGGER` statements NOT idempotent if partially re-run; `storage.buckets` uses `ON CONFLICT DO NOTHING` |
| `002` | `002_outbox_idempotency.sql` | 988 | `1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a` | `1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a` (`HISTORICAL_BASELINE_MIGRATIONS`) | **MATCH (unchanged)** | Idempotent `ADD COLUMN IF NOT EXISTS` / `CREATE UNIQUE INDEX IF NOT EXISTS`; redundant with `001` L379+384 |
| `003` | `003_overdue_alert_reliability.sql` | 2759 | `8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1` | `8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1` (`HISTORICAL_BASELINE_MIGRATIONS`) | **MATCH (unchanged)** | Idempotent `IF NOT EXISTS` + `pg_trigger` check; creates `overdue_alert_dispatches` without RLS (closed by `006`) |
| `004` | `004_overdue_dispatch_atomic_fencing.sql` | 3435 | `239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323` | `239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323` (`HISTORICAL_BASELINE_MIGRATIONS`) | **MATCH (unchanged)** | Idempotent `CREATE OR REPLACE FUNCTION` + `REVOKE`/`GRANT`; tx-safe |
| `005` | `005_notification_creation_idempotency.sql` | 10012 | `ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0` | `ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0` (`HISTORICAL_BASELINE_MIGRATIONS`) | **MATCH (unchanged)** | Idempotent DDL (`DO $$`, `IF NOT EXISTS`, `CREATE OR REPLACE`); `CREATE UNIQUE INDEX uq_deliv_logs_notif_channel` fails if duplicates exist (guarded by `migrate.ts` L483) |
| `006` | `006_enable_overdue_dispatches_rls.sql` | 1458 | `f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb` | `f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb` (`EXPECTED_MIGRATION_006`) | **MATCH (unchanged)** | Idempotent `ENABLE ROW LEVEL SECURITY`; excludes 006 from `HISTORICAL_BASELINE_MIGRATIONS` |
| `007` | `007_security_definer_hardening.sql` | 3082 | `6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d` | `6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d` (`SECURITY_DEFINER_HARDENING_MIGRATION`) | **MATCH (Phase 5.1.1)** | Idempotent `CREATE OR REPLACE` + guarded `REVOKE`/`GRANT`; tx-safe; matches `baselineRepair` expected body |

- **Non-destructive policy:** None of `001`–`007` contain `DROP DATABASE`, `DROP SCHEMA`, `DROP TABLE`, `TRUNCATE`, `DROP ROLE`, or `DROP USER`. All execute sequentially in numeric order (`001` → `007`), with zero `CONCURRENTLY` index statements (so all 7 are `BEGIN ... COMMIT` transaction-compatible).

---

## 6. SECURITY DEFINER Function & Grant Review Table

| Function (Schema & Signature) | Defined / Finalized In | `SECURITY DEFINER` | Pinned `search_path` | `EXECUTE` Grants / Revokes | Caller Authorization & Spoofing Controls | App Call Sites | Baseline Repair Match |
|---|---|---|---|---|---|---|---|
| `public.is_caretaker_for_patient(UUID, UUID)` | `001` L426 → **`007` L31–68** | Yes | `public, pg_temp` (`007` L35) | `REVOKE ALL` from `PUBLIC`; `GRANT EXECUTE` to `anon`, `authenticated` (`007` L55–68); `service_role` not explicitly granted | `auth.uid() IS NULL -> FALSE`; `check_caretaker_id IS DISTINCT FROM auth.uid() -> FALSE` (`007` L38–44). Blocks anonymous probing and cross-caretaker impersonation. Self-UID arbitrary `patient_id` check equals RLS disclosure. | Only RLS policies (`001` L440, 450, 458, 467, 472, 499); 0 TS `.rpc()` calls | Body matches `007` (`L311–345`), **but `baselineRepair` fails to check `proconfig`/grants (`H-03`)** |
| `public.fenced_update_overdue_dispatch(...)` (8 args) | `004` L11–115 | Yes | `public, pg_temp` (`004` L29) | `REVOKE ALL` from `PUBLIC, anon, authenticated`; `GRANT EXECUTE` to `service_role` (`004` L95–115) | Only `service_role`; validates `p_dose_id`, `p_dispatch_id`, `p_status`, non-empty `p_claim_token`, and `FOR UPDATE` row lock verifying `status = 'overdue'` and `overdue_claim_token = p_claim_token`. | `MedicationScheduler.persistOverdueDispatchUpdate()` (`supabaseAdmin`) | Exact body, signature, `proconfig`, and grants verified (`baselineRepair` L961–983) |
| `public.create_or_get_idempotent_notification(...)` (10 args) | `005` L35–140 | Yes | `public, pg_temp` (`005` L54) | `REVOKE ALL` from `PUBLIC, anon, authenticated`; `GRANT EXECUTE` to `service_role` (`005` L294–300) | Only `service_role`; validates required UUIDs + `type`; `ON CONFLICT (idempotency_key) DO NOTHING` preserves original content/recipient without overwrite. | `NotificationManager` (`L552`, `supabaseAdmin`) | Exact body, signature, `proconfig`, and grants verified |
| `public.claim_or_create_in_app_delivery(...)` (7 args) | `005` L142–292 | Yes | `public, pg_temp` (`005` L158) | `REVOKE ALL` from `PUBLIC, anon, authenticated`; `GRANT EXECUTE` to `service_role` (`005` L302–308) | Only `service_role`; validates non-null `notification_id`, non-empty `worker_id` & `claim_token`; locks existing `in_app` row `FOR UPDATE`; enforces channel parity, stall recovery, backoff, and `dead_letter` limit. | `NotificationManager` (`L304`, `supabaseAdmin`) | Exact body, signature, `proconfig`, and grants verified |
| *Note: `public.update_updated_at_column()`* | `001` L11–17 | No (`SECURITY INVOKER`) | None | Default trigger usage | Trigger-only (`NEW.updated_at = NOW()`). | 12 table triggers (`001` + `003`) | Body matches `001` |

---

## 7. RLS & Policy Review Table

All 17 application tables in `public` + runtime `public.schema_migrations` + `storage.objects`:

| Table | RLS Enabled (`Migration`) | Policy Name (`CMD`) | `USING` / `WITH CHECK` Expression | Assessment |
|---|---|---|---|---|
| `public.profiles` | Yes (`001` L408) | `Users can view own profile` (`SELECT`) | `auth.uid() = id OR is_caretaker_for_patient(auth.uid(), id)` | Coherent with `007`; accepted caretakers can read linked patient profile. |
| `public.profiles` | Yes (`001` L408) | `Users can update own profile` (`UPDATE`) | `USING (auth.uid() = id)` (no `WITH CHECK`) | **CRITICAL (`C-01`):** User can set own `role = 'admin'` via PostgREST JWT! |
| `public.profiles` | Yes (`001` L408) | `Users can insert own profile` (`INSERT`) | `WITH CHECK (auth.uid() = id)` | **CRITICAL (`C-01`):** User can insert own profile with `role = 'admin'` if row absent. |
| `public.medicines` | Yes (`001` L410) | `Patients and caretakers can view medicines` (`SELECT`) | `auth.uid() = patient_id OR is_caretaker_for_patient(auth.uid(), patient_id)` | Coherent with `007`. |
| `public.medicines` | Yes (`001` L410) | `Patients can insert medicines` (`INSERT`) | `WITH CHECK (auth.uid() = patient_id)` | Patient-scoped insert. |
| `public.medicines` | Yes (`001` L410) | `Patients and caretakers with permission can update medicines` (`UPDATE`) | `USING (auth.uid() = patient_id OR (is_caretaker_for_patient(auth.uid(), patient_id) AND EXISTS (... caretaker_permissions ... patient_caretaker_relationships ... can_edit_medicines = true)))` | **HIGH (`H-04`):** Subquery reads zero-policy RLS tables → fails closed for direct `authenticated` caretakers; works via `service_role`. |
| `public.scheduled_doses` | Yes (`001` L412) | `View scheduled doses` (`SELECT`) | `auth.uid() = patient_id OR is_caretaker_for_patient(auth.uid(), patient_id)` | Coherent with `007`. |
| `public.scheduled_doses` | Yes (`001` L412) | `Update scheduled doses` (`UPDATE`) | `USING (auth.uid() = patient_id OR (is_caretaker_for_patient(auth.uid(), patient_id) AND EXISTS (... caretaker_permissions ... patient_caretaker_relationships ... can_confirm_doses = true)))` | **HIGH (`H-04`):** Subquery reads zero-policy RLS tables → fails closed for direct `authenticated` caretakers; works via `service_role`. |
| `public.notifications` | Yes (`001` L420) | `Recipients view own notifications` (`SELECT`) | `auth.uid() = recipient_id` | Recipient-scoped read. |
| `public.notifications` | Yes (`001` L420) | `Recipients update own notifications` (`UPDATE`) | `USING (auth.uid() = recipient_id)` | Allows recipient to modify any non-PK column on own notification via PostgREST (`status`, `title`, etc.), cannot reassign `recipient_id`. |
| `public.overdue_alert_dispatches` | Yes (`006` L25) | *(0 policies)* | Default-deny for `anon`/`authenticated` | **Coherent (`006`):** `MedicationScheduler` uses `supabaseAdmin` (`service_role` `BYPASSRLS`) + `004` RPC; zero frontend/public access. |
| Other 12 `public` tables (`doctors`, `medication_schedules`, `medication_logs`, `patient_caretaker_relationships`, `caretaker_permissions`, `prescriptions`, `prescription_revisions`, `medicine_inventory`, `inventory_transactions`, `notification_preferences`, `notification_delivery_logs`, `audit_logs`) | Yes (`001` L409–423) | *(0 policies each)* | Default-deny for `anon`/`authenticated` | Accessed only via backend `supabaseAdmin` (`service_role`). (`supabasePublic` is used strictly in `authController.ts` for `signInWithPassword`.) |
| `public.schema_migrations` | Yes (runner DDL `L288` & `baselineRepair` `L1243`) | *(0 policies)* + `REVOKE ALL` `PUBLIC`/`anon`/`authenticated` | Default-deny + no PostgREST privileges | Protects ledger from PostgREST reads/tampering; migration role owns table (`BYPASSRLS`). |
| `storage.objects` (bucket `prescriptions`, `public = false`) | Managed by Supabase Storage | `Patients can upload prescriptions` (`INSERT`) | `WITH CHECK (bucket_id = 'prescriptions' AND auth.uid()::text = (storage.foldername(name))[1])` | Enforces first folder segment equals uploader UID. |
| `storage.objects` | Managed by Supabase Storage | `Patients and caretakers can view prescriptions` (`SELECT`) | `bucket_id = 'prescriptions' AND (auth.uid()::text = (storage.foldername(name))[1] OR is_caretaker_for_patient(auth.uid(), (storage.foldername(name))[1]::uuid))` | Coherent with `007`, **except unguarded `::uuid` cast risk (`M-01`)** if a non-UUID folder object exists in `prescriptions`. |

---

## 8. Test Evidence & Mock-Quality Assessment

### 8.1 Source-Inspected Limitations (Why Offline Suites Do Not Prove Live Staging Correctness)

1. **`test-phase-5.1.1-hardening-offline.ts` (`48` checks):** Validates migration `007` using regexes and a custom JS interpreter (`parseOracleBody`, `evaluateGuard`, `evaluateExists`) that supports only two `IF ... RETURN FALSE` patterns and flat `AND` equality clauses. It cannot execute real PL/pgSQL (`STABLE`/volatiles, `auth.uid()` under `SET search_path = public, pg_temp`, PostgREST `/rpc/` behavior, or `pg_roles` grants).
2. **`test-phase-5.1-hardening-offline.ts` (`48` checks):** `MockPgClient` stores query strings in an array and returns synthetic rows; `anotherRunnerHoldsLock` is a boolean flag. It never executes `CREATE TABLE`, `REVOKE`, `ENABLE ROW LEVEL SECURITY`, multi-statement implicit transaction semantics, or real two-connection `pg_try_advisory_lock` contention.
3. **`test-migration-006-offline.ts` (`76` checks):** Uses regex scanning on `006_enable_overdue_dispatches_rls.sql`, source text checks on `medicationScheduler.ts`, and `MigrationRunnerMockPgClient` returning empty responses for DDL. Cannot prove PostgreSQL `anon`/`authenticated` denial or `service_role` `BYPASSRLS` at runtime.
4. **`test-baseline-repair-offline.ts` (`16` cases):** `TransactionalMockPgClient` snapshots only `ledgerExists` + `ledgerRows`, uses a single-process Promise queue (`MockAdvisoryLockCoordinator`), and populates expected remote tables/columns/constraints/indexes/triggers/policies from `baselineSchemaManifest.ts` (`buildHealthyRemoteState()`). This is circular regarding schema parity against real PostgreSQL catalog outputs (`format_type`, `pg_get_constraintdef`, `pg_get_indexdef`, `pg_policies`) produced by running `001`–`007`.
5. **`test-production-protection-offline.ts` (`23` checks) & `test-staging-preflight-offline.ts` (`39` checks):** Pure configuration/guard unit tests with `withEnv` and `spyClient` (never connect to Supabase or PostgreSQL).
6. **`test-migration-safety.ts`:** Enforces `assertSafeExecutionEnvironment()` at module top level (line 855), reading `backend/.env` and requiring `TEST_EXECUTION_AUTHORIZED=true`. Not executed during this audit because `.env` and authorization flags must remain untouched.

### 8.2 Reported vs Actually Executed Evidence

| Suite / Command | Source Inspected? | Previously Reported (in `docs/`) | Actually Executed in This Audit (Zero DB Connections) | Latest Observed Outcome |
|---|---|---|---|---|
| `.\backend\node_modules\.bin\tsc.cmd -p backend/tsconfig.json --noEmit` | N/A | `tsc --noEmit` → exit `0` | **Yes** | **Exit `0`** (clean, no emit) |
| `npm --prefix backend run preflight:staging` | **Yes** (`staging-preflight.ts`) | Phase 5.0 failed (`BLOCKED`); not re-run post-`.env.staging` edit | **Yes** (read-only local `.env.staging` + PEM check, 0 DB/net calls) | **Exit `0`: `PASSED=14, FAILED=0`** (`douesccdmjudcpmtvqfd`, `aws-0-ap-northeast-1.pooler.supabase.com`) |
| `npm --prefix backend run test:phase-5.1.1:offline` | **Yes** | Reported `PASSED=48, FAILED=0` | **Yes** | **Exit `0`: `PASSED=48, FAILED=0`** |
| `npm --prefix backend run test:phase-5.1:offline` | **Yes** | Reported `PASSED=48, FAILED=0` | **Yes** | **Exit `0`: `PASSED=48, FAILED=0`** |
| `npm --prefix backend run test:rls:offline` | **Yes** | Reported `PASSED=76, FAILED=0` | **Yes** | **Exit `0`: `PASSED=76, FAILED=0`** |
| `npm --prefix backend run test:baseline-repair:offline` | **Yes** | Reported `PASSED=16, FAILED=0` | **Yes** | **Exit `0`: `PASSED=16, FAILED=0`** |
| `npm --prefix backend run test:production-protection:offline` | **Yes** | Reported `PASSED=23, FAILED=0` | **Yes** | **Exit `0`: `PASSED=23, FAILED=0`** |
| `npm --prefix backend run test:staging-preflight:offline` | Indirect (`preflight` core) | Reported `PASSED=39, FAILED=0` | **Yes** | **Exit `0`: `PASSED=39, FAILED=0`** |
| `npm --prefix backend run test:db-config` | **Yes** (`database.ts`) | Reported `19 passed, 0 failed` | **Yes** | **Exit `0`: `19 passed, 0 failed, 19 total`** |
| `npm --prefix backend run test:migration:offline` | **Yes** (key suites) | Reported `75–76 passed / 9 incomplete` | **Not run** (top-level import guard reads untouched `.env`; changing flags forbidden) | N/A |
| Live PostgreSQL / Supabase tests (`migrate:staging`, `audit:staging`, `test:migration`, `test:idempotency:live`, `test:outbox`, `test:scheduler`) | Audited runner/scripts | Not yet executed on `douesccdmjudcpmtvqfd` | **Not run (prohibited in source-only audit)** | **UNVERIFIED ON LIVE STAGING DB** |

---

## 9. Staging Readiness Decision

### **Decision: `NO-GO`** *(for unguarded staging rollout / multi-user QA); **REMEDIATE BEFORE STAGING MIGRATION***

**Why not `GO` or unconditional `CONDITIONAL GO`:**
1. Offline checks passed cleanly (`269` passing offline assertions across 7 suites + clean `tsc --noEmit` + `14/14` read-only `preflight:staging`), and migrations `001`–`007` are internally non-destructive and checksum-pinned.
2. However, this audit uncovered a **CRITICAL** RLS + RBAC privilege-escalation path (**C-01**: `public.profiles` RLS allows authenticated users to self-promote to `role = 'admin'`, paired with `authController.ts` self-registration as `'admin'`), **four HIGH** defects in the migration runner / baseline repair / caretaker RLS (**H-01** through **H-04**), and **four MEDIUM** operational/audit/mock-coverage gaps (**M-01** through **M-04**).
3. Furthermore, `audit:staging` (`auditRemoteMigrationsPg`) does not currently verify `006`, `007`, or `schema_migrations` locking after migration execution, and **zero** real PostgreSQL execution of `001`–`007` has occurred on `douesccdmjudcpmtvqfd`.

---

## 10. Exact Unresolved Blockers Before Staging Migration

Before authorizing and running `npm --prefix backend run migrate:staging` on `douesccdmjudcpmtvqfd`:

1. **[C-01 — CRITICAL] Close `public.profiles` `role` escalation before multi-user or API testing on staging:** Author migration `008` (or harden `001` ONLY if staging is strictly fresh-empty and baseline repair isn't expected to preserve historical `001` checksum—prefer forward migration `008` so `001` historical SHA-256 remains immutable!) blocking `authenticated`/`anon` from setting/modifying `profiles.role` (and `is_active`) and remove self-selected `'admin'` role assignment from `authController.ts` `register()`.
2. **[H-01 / H-02 / M-02 — HIGH/MEDIUM] Harden `migrate.ts` & `database.ts`:**
   - Guard exported `runMigrations()`, `ensureSchemaMigrationsTable()`, and `auditRemoteMigrationsPg()` against raw production clients.
   - Verify ledger filename parity and reject missing/extra ledger entries in `runMigrationsWithLockHeld()`.
   - Unify advisory lock coordination between `migrate.ts` and `baselineRepair.ts`, reject Transaction Pooler port `6543`, wrap line 501 `ROLLBACK` in `try/catch`, and update `auditRemoteMigrationsPg()` to verify `006` RLS, `007` hardened `is_caretaker_for_patient` (`search_path`, body, grants), and `schema_migrations` protection under `BEGIN TRANSACTION READ ONLY`.
3. **[H-03 — HIGH] Fix `baselineRepair.ts` before ever using `--repair-baseline`:** Add `search_path` + `PUBLIC`/`anon`/`authenticated` grant validation on `is_caretaker_for_patient`, remove silent fallback to `001` when `007` is missing, and resolve the `006`/`007` preflight dependency catch-22 (for an empty staging project `douesccdmjudcpmtvqfd`, keep `BASELINE_REPAIR_AUTHORIZED=false` and use `migrate:staging` only).
4. **[H-04 / M-01 — HIGH/MEDIUM] Address Caretaker RLS vs `service_role` Boundary & Storage `::uuid` Cast:** Fix caretaker `UPDATE` policy subqueries if direct PostgREST access is intended (or block direct PostgREST mutations consistently), and guard `(storage.foldername(name))[1]` against invalid UUID casts.
5. **[M-03 — MEDIUM] Clear Omitted Shell Env Keys in `loadBackendEnv()` Staging Mode:** Ensure commented/omitted variables in `.env.staging` (especially `DATABASE_URL`) cannot be inherited from the caller's shell.
6. **[Operational Gate] Explicitly Authorize and Live-Verify on Staging (`douesccdmjudcpmtvqfd`):**
   - Confirm in Supabase Dashboard that `douesccdmjudcpmtvqfd` is empty/staging and `zadepztpubocvhjivlvj` is untouched.
   - Deliberately authorize `TEST_EXECUTION_AUTHORIZED=true` only for the staging execution window.
   - After `migrate:staging` runs `001`–`007` (and `008` if added), run live PostgreSQL verification testing: `pgcrypto` resolution in `001`, `is_caretaker_for_patient` `search_path` + `auth.uid()` under real `anon`/`authenticated` JWTs, `overdue_alert_dispatches` & `schema_migrations` PostgREST denial, `service_role` `BYPASSRLS`, and two-connection advisory-lock contention.

