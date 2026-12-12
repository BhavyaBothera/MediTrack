# MediTrack Phase 4.8 — Staging Environment Establishment

**Status:** planning + offline verification complete. **No database/network connection, migration, baseline repair, seed, or credential configuration was performed.** Execution is intentionally stopped before external resource creation.

**Confirmed production project:** `zadepztpubocvhjivlvj` (`main PRODUCTION`, Supabase dashboard).
**Staging project:** not yet created by the operator. No staging reference is assumed anywhere in this document.

---

## 1. Deliverable 1 — Offline verification report (Phase A)

### 1.1 Commands run and results

| # | Command | Result | Detail |
|---|---------|--------|--------|
| 1 | `npx tsc --noEmit` | **PASS** | exit 0, no diagnostics |
| 2 | `npm run test:cors` | **PASS** | 29 passed, 0 failed (server started with a synthetic staging-only env: placeholder project, non-JWT placeholder keys, no production URL) |
| 3 | `npm run test:production-protection:offline` | **PASS** | 23 passed, 0 failed |
| 4 | `npm run test:baseline-repair:offline` | **PASS** | 16 passed, 0 failed |
| 5 | `npm run test:migration:offline` | **PASS (offline scope)** | 75 passed, 0 failed, **9 INCOMPLETE** (live Supabase checks skipped by `--offline`, explicitly marked NOT LIVE-VERIFIED) |
| 6 | `npm run test:db-config` | **PASS** | 19 passed, 0 failed |
| 7 | `npm run test:outbox:offline` | **PASS** | 13 passed, 0 failed |
| 8 | `npm run test:scheduler:offline` | **PASS** | 24 passed, 0 failed |
| 9 | `npm run test:idempotency:offline` | **PASS** | 24 passed, 0 failed |
| 10 | `npm run test:staging-preflight:offline` | **PASS (new)** | 39 passed, 0 failed |

**Offline totals: 262 passed assertions, 0 failed, 9 live checks intentionally INCOMPLETE.**
Only `--offline` suites were executed. No suite opened a PostgreSQL or Supabase connection. The CORS suite's live HTTP traffic went to a local Express server whose Supabase URL was a non-existent staging placeholder and whose API keys were placeholders, so the login rate-limit probes could not reach any real project.

### 1.2 Test-count reconciliation (required by Phase A item 4)

Two suites were **environment-dependent** and reported counts that varied with the operator's `backend/.env`:

1. `test-production-protection:offline` — case 3.2 ("production runtime without `PRODUCTION_PROJECT_REF` fails closed") observed **PASSED=22, FAILED=1** when `backend/.env` contained `PRODUCTION_PROJECT_REF=zadepztpubocvhjivlvj`. The guard correctly read the `.env` snapshot as the configured production ref, so the expected "strictly required" error did not occur. The suite now clears the `env` module snapshot inside `withEnv()`; it is hermetic and reports **23/0** with or without the local `.env` values.
2. `test:migration:offline` — "URL Guard 1.14b" had the same fallback and reported **FAILED=1**. It now clears `env.PRODUCTION_PROJECT_REF`/`env.SUPABASE_PROJECT_REF` for that case and restores them; the suite reports **75 passed / 0 failed / 9 incomplete**.

These were test-hermeticity defects, not guard regressions: the guard rejected every production target in both cases. The Phase 4.7C report's figure of 23 is reproducible and is now independent of local `.env` content.

### 1.3 Migration checksum immutability (Phase A item 5)

`sha256sum backend/migrations/*.sql` matches the immutable constants in `backend/src/scripts/baselineRepair.ts` exactly:

| File | SHA-256 (first 12 … last 6) | Status |
|------|------------------------------|--------|
| `001_initial_schema.sql` | `eb2d45847985…a860fd` | MATCH |
| `002_outbox_idempotency.sql` | `1194d9ba77a1…b5099a` | MATCH |
| `003_overdue_alert_reliability.sql` | `8ce3c2d69048…d951b1` | MATCH |
| `004_overdue_dispatch_atomic_fencing.sql` | `239057130ec6…1b2323` | MATCH |
| `005_notification_creation_idempotency.sql` | `ec88c84028fb…e8e8e0` | MATCH |

No migration file was modified in this phase.

### 1.4 Execution-path audit (Phase A item 6) and one finding

| Path / CLI alias | Entry | Guard |
|---|---|---|
| `npm run migrate` | `migrate.ts#run` | `assertSafeExecutionEnvironment('Database Migration')` before target resolution/connect |
| `npm run migrate -- --audit-remote` | `runRemoteMigrationAudit` | `assertSafeExecutionEnvironment` first, then `resolveDatabaseConfig` (production host/ref denied) |
| `npm run migrate -- --preflight-005` | `runReadOnlyPreflight005` | `assertSafeExecutionEnvironment` first |
| `npm run migrate -- --repair-baseline` / `--plan-baseline-repair` | `runBaselineRepairCli` | `resolveBaselineRepairProjectRef()` + `assertBaselineRepairProjectIdentity()` + `resolveDatabaseConfig` |
| `npm run clean-slate` | `clean-slate.ts` | `assertSafeExecutionEnvironment('Clean Slate Wipe')` before the first query |
| `npm run seed` | `seed.ts` | `assertSafeExecutionEnvironment('Database Seed')` before the first write |
| `npm run test:scheduler`, `test:uat`, `test:concurrency`, `test:api-concurrency`, `test:isolation`, `test:idempotency:live`, `test:browser`, `test:outbox` | live suites | `assertSafeExecutionEnvironment` present |
| **`npm run test:e2e`** | `test-e2e.ts` | **FAIL (found & fixed):** created auth users and inserted/deleted rows with **no** environment guard. Now calls `assertSafeExecutionEnvironment('End-to-End Integration Test Suite')` before the first write. |
| `npm test` (aggregate alias) | chains `test-scheduler`, `test-e2e`, `test-uat`, `test-concurrency`, `test-api-concurrency` | every member is guarded after the fix |

Production identity enforcement is unchanged and remains: hardcoded `KNOWN_PRODUCTION_PROJECT_REFS = ['zadepztpubocvhjivlvj']`, unioned with configured `PRODUCTION_PROJECT_REF`, applied to URL validation (`migration_test` and non-production `application`), database host/username validation, baseline-repair identity, and JWT `ref` claims.

---

## 2. Deliverable 2 — Staging environment template (Phase B)

Created: **`backend/staging.env.example`** (committable; `.env.*` is git-ignored, `*.env.example` is allow-listed).

It contains placeholders only and explicitly separates every required variable:

| Variable | Purpose | Production value | Staging value |
|---|---|---|---|
| `SUPABASE_URL` | API surface | `https://zadepztpubocvhjivlvj.supabase.co` | `https://<STAGING_PROJECT_REF>.supabase.co` |
| `SUPABASE_PROJECT_REF` | Non-secret project identity | production ref | staging ref |
| `APPROVED_TEST_PROJECT_REF` | Only project allowed for test/migration execution | must never be production | staging ref |
| `BASELINE_REPAIR_PROJECT_REF` | Separate gate for ledger repair | not used | staging ref (gate closed) |
| `PRODUCTION_PROJECT_REF` | Auditable denylist | production ref | `zadepztpubocvhjivlvj` (hardcoded identity is authoritative) |
| `TEST_EXECUTION_AUTHORIZED` | Test/destructive gate | `false` | `false` by default |
| `BASELINE_REPAIR_AUTHORIZED` | Repair gate | `false` | `false` |
| `DATABASE_URL` | Session Pooler connection | production URL | staging URL, `postgres.<staging_ref>` |
| `DB_HOST` / `DB_PORT` | Discrete connection | production pooler | staging pooler |
| `DB_USER` | Project-qualified user | `postgres.<prod_ref>` | `postgres.<staging_ref>` |
| `DB_PASSWORD` | Secret | production password | staging password |
| `DB_SSL_CA` | CA certificate path | `certs/prod-ca-2021.crt` | same Supabase CA path |
| `DB_SSL_INSECURE_ALLOW_UNVERIFIED` | Must stay unset/false | unset | unset |
| `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEY` | API keys | production keys | staging keys (JWT `ref` must equal staging ref) |

JWT note: MediTrack has no local `JWT_SECRET` (Supabase issues and verifies tokens). The only JWT configuration that matters here is the `ref` claim inside the three API keys, which is compared with the URL project before any client exists.

---

## 3. Deliverable 3 — Staging identity preflight (Phase C)

Created: **`backend/src/scripts/staging-preflight.ts`**, runnable as `npm run preflight:staging`.
Offline tests: **`backend/src/scripts/test-staging-preflight-offline.ts`** (`npm run test:staging-preflight:offline`, 39 assertions, 0 failures).

Properties: **zero connections, zero writes, no secret output.** It reads configuration only (plus the local CA file) and prints project refs, host, username and paths — never passwords or key values.

Checks (any failure blocks; exit code 1):

| ID | Check |
|---|---|
| S1 | Runtime is not `production` |
| S2 | Production denylist is active (hardcoded + configured) |
| S3 | `SUPABASE_URL` is a valid HTTPS `<ref>.supabase.co` URL (no credentials, port, path, query, fragment) |
| S4 | Target project is denied as production |
| S5 | `APPROVED_TEST_PROJECT_REF` matches the URL project |
| S6 | Staging ref is not listed as `PRODUCTION_PROJECT_REF` |
| S7 | `DATABASE_URL` is a valid staging connection string |
| S8 | Database host + username resolve to the same staging project (direct, dedicated pooler, shared pooler with `postgres.<ref>`; localhost and production hosts denied) |
| S9 | `DATABASE_URL` agrees with discrete `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_NAME` when both are set |
| S10 | Database credentials are present (presence only) |
| S11 | Every Supabase key JWT `ref` claim matches staging (production claim = hard fail) |
| S12 | TLS verification remains enabled (`DB_SSL_INSECURE_ALLOW_UNVERIFIED` rejected; CA file must parse as X.509 PEM) |
| S13 | `BASELINE_REPAIR_PROJECT_REF`, if set, is non-production and equals staging; emits the "never baseline repair an empty DB" warning |
| S14 | Override isolation: approved-ref override naming production, `PRODUCTION_PROJECT_REF` unset, all flags set → the real guard still rejects with `[CRITICAL DATABASE GUARD REJECTION]` |

### 3.1 Preflight result against the current local `.env`

`npm run preflight:staging` → **BLOCKED, PASSED=12, FAILED=2**:

- **S4 FAIL** — `APPROVED_TEST_PROJECT_REF` and `SUPABASE_URL` both point at `zadepztpubocvhjivlvj` (production).
- **S11 FAIL** — service-role and anon keys carry `ref = zadepztpubocvhjivlvj` (production).

S14 still passes: even with those settings, a mutation path is rejected by the hardcoded production identity. This is the expected pre-staging state and confirms fail-closed behavior; it will clear only when the operator supplies the staging project's own values.

---

## 4. Deliverable 4 — Migration execution plan (Phase D)

**Never use baseline repair on the empty staging project.** Baseline repair only backfills `public.schema_migrations` on a production-shaped catalog and will fail/misbehave on an empty database. The normal runner is the only supported path.

### 4.1 Ordered execution

1. **Identity gate (read-only).** `npm --prefix backend run preflight:staging` must report `PASSED=14, FAILED=0`.
2. **Authorize for this run only.** Set `TEST_EXECUTION_AUTHORIZED=true` in the staging env file (or inline for the command). Keep `BASELINE_REPAIR_AUTHORIZED=false`.
3. **Apply migrations in order.** `npm --prefix backend run migrate`.
   - Runner sorts `migrations/*.sql` by filename: 001 → 002 → 003 → 004 → 005.
   - Creates `public.schema_migrations (version, name, checksum, applied_at)` if absent.
   - Rejects destructive SQL (`DROP DATABASE/SCHEMA/TABLE`, `TRUNCATE`, `DROP ROLE/USER`).
   - Runs migration 005's duplicate `(notification_id, channel)` preflight before applying 005.
   - Each migration is applied in a transaction with its SHA-256 recorded.
4. **Verify the ledger.** `npm --prefix backend run migrate -- --audit-remote`.
   - Expect `schemaMigrationsExists: true`, five rows, and `status: "MATCH"` for 001–005 with the immutable checksums in §1.3.
5. **Verify full schema parity** with the read-only SQL pack in §4.3 (Supabase SQL editor or `psql` over the staging Session Pooler). Compare against the expected inventory in §4.2. **Expect Finding F-1 to surface** (`overdue_alert_dispatches` RLS disabled); resolve it before loading the application.
5a. **Do not apply a hand-written fix in the staging SQL editor** unless the operator explicitly chooses out-of-band DDL and records it. The recommended fix is an additive migration `006_enable_overdue_dispatches_rls.sql` (`ALTER TABLE public.overdue_alert_dispatches ENABLE ROW LEVEL SECURITY;`) with 001–005 left untouched, then re-run steps 3–6 so the recorded checksum set is reproducible. This requires explicit authorization because it changes the immutable migration set (additively) and must later be applied to production through the same guarded runner.
6. **Verify rerun safety.** Run `npm --prefix backend run migrate` a second time.
   - Expect `applied: 0`, `skipped: 5`, and one "matching checksum … Skipping" line per version.
   - Any checksum mismatch must abort (`[MIGRATION CHECKSUM MISMATCH]`); do not "fix" by editing files or `schema_migrations`.
7. **Live verification (optional, authorized staging only).** `npm --prefix backend run test:migration` runs the live release gate (ledger, required columns, unique constraints, RPC fencing, 005 preflight). Do not run `test:e2e`, `test:uat`, `test:concurrency`, `test:api-concurrency`, `test:isolation`, `test:idempotency:live`, `test:browser`, `test:outbox`, `seed`, or `clean-slate` until the staging schema and synthetic-data policy are reviewed.
8. **Close the gate.** Set `TEST_EXECUTION_AUTHORIZED=false` again.

### 4.2 Expected schema inventory (from migrations 001–005)

| Object | Count | Notes |
|---|---|---|
| `public` tables | 17 | 16 in 001 (profiles, doctors, medicines, medication_schedules, scheduled_doses, medication_logs, patient_caretaker_relationships, caretaker_permissions, prescriptions, prescription_revisions, medicine_inventory, inventory_transactions, notifications, notification_preferences, notification_delivery_logs, audit_logs) + `overdue_alert_dispatches` in 003; 002/005 add columns, indexes, constraints and functions only |
| RLS enablement | **16 of 17** | 001 enables RLS on 16 tables. **`overdue_alert_dispatches` (003) has no `ENABLE ROW LEVEL SECURITY`**, while `baselineRepair`/`baselineSchemaManifest` expect 17/17 with default-deny (0 policies) — see Finding F-1 |
| Policies | 12 | includes `storage.objects` prescription policies |
| Indexes | 22 | includes partial/unique idempotency indexes |
| Triggers | 12 | `update_*_modtime` plus overdue/dispatch triggers |
| Functions | 5 | includes `SECURITY DEFINER` RPCs with `search_path=public, pg_temp` |
| Unique constraints | 14 | includes `uq_overdue_dose_recipient_role`, 005 idempotency uniques |
| Grants | 3 | privilege statements in the migration set |
| Storage | bucket `prescriptions` (private) + 2 policies | created by 001 |

The canonical expected definitions live in `backend/src/scripts/baselineSchemaManifest.ts` (`EXPECTED_CONSTRAINTS`, `EXPECTED_INDEXES`, `EXPECTED_TRIGGERS`, `EXPECTED_RLS_POLICIES`, `EXPECTED_COLUMN_COMMENTS`, column extraction from the migration SQL). Use it as the source of truth when reviewing §4.3 output.

### 4.3 Read-only parity SQL pack

Run each query and compare with the manifest. All statements are `SELECT`-only.

```sql
-- Tables
SELECT table_name FROM information_schema.tables
WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1;

-- Columns, defaults, nullability, types
SELECT table_name, column_name, data_type, udt_name, is_nullable,
       column_default, character_maximum_length, numeric_precision, numeric_scale
FROM information_schema.columns
WHERE table_schema='public' ORDER BY table_name, ordinal_position;

-- Constraints (PK/FK/UNIQUE/CHECK + definitions)
SELECT c.conname, c.contype, rel.relname AS table_name,
       pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
JOIN pg_class rel ON rel.oid = c.conrelid
JOIN pg_namespace n ON n.oid = rel.relnamespace
WHERE n.nspname='public' ORDER BY 1;

-- Indexes
SELECT tablename, indexname, indexdef FROM pg_indexes
WHERE schemaname='public' ORDER BY 1,2;

-- Triggers
SELECT event_object_table, trigger_name, action_timing, event_manipulation,
       action_statement
FROM information_schema.triggers
WHERE trigger_schema='public' ORDER BY 1,2;

-- Functions: security definer + search_path
SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args,
       p.prosecdef AS security_definer, p.proconfig
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' ORDER BY 1;

-- RLS enabled per table + policies
SELECT relname, relrowsecurity, relforcerowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relkind='r' ORDER BY 1;

SELECT schemaname, tablename, policyname, permissive, roles, cmd,
       qual, with_check
FROM pg_policies WHERE schemaname IN ('public','storage') ORDER BY 1,2,3;

-- Storage bucket + object policies
SELECT id, name, public FROM storage.buckets WHERE id='prescriptions';
SELECT policyname FROM pg_policies
WHERE schemaname='storage' AND tablename='objects' ORDER BY 1;

-- Migration ledger
SELECT version, name, checksum, applied_at
FROM public.schema_migrations ORDER BY version;
```

Expected ledger checksums: 001 `eb2d4584…a860fd`, 002 `1194d9ba…b5099a`, 003 `8ce3c2d6…d951b1`, 004 `23905713…1b2323`, 005 `ec88c840…e8e8e0`.

### 4.4 Required permissions

Migrations run as the Session Pooler `postgres.<staging_ref>` role, which owns the schema. Verify that the application roles (`anon`, `authenticated`, `service_role`) retain their default Supabase grants and that RLS is the only access barrier; do not add `GRANT ALL` to `anon`. The three `GRANT` statements in the migration set must be present exactly as written.

### 4.5 Data policy

Staging starts empty. Seed only synthetic fixtures; never copy production rows, storage objects, or auth users. `npm run seed` is guarded and requires staging authorization.

---

## 5. Deliverable 5 — Production rejection results

| Scenario | Result | Evidence |
|---|---|---|
| Production URL + `APPROVED_TEST_PROJECT_REF=production` + `PRODUCTION_PROJECT_REF` unset | REJECTED | `test-production-protection` 1.x/4.1, preflight S14 |
| Production URL under `NODE_ENV=development` with all flags | REJECTED | `test:cors` 3.1b/3.2, production-protection 4.x |
| Production named via `APPROVED_TEST_PROJECT_REF` | REJECTED | production-protection, `test:migration` URL guards |
| Production via `DATABASE_URL` username/host | REJECTED | production-protection 7.x, `test:db-config` |
| Production via `DB_HOST`/`DB_USER` discrete vars | REJECTED | production-protection 7.x |
| Production API key JWT `ref` alongside a staging URL | REJECTED | production-protection 5.x, preflight S11 |
| Production as baseline-repair target (no env fallback) | REJECTED | production-protection 9.1/9.2, baseline-repair 16/0 |
| `--repair-baseline`, `--plan-baseline-repair`, `--audit-remote`, `--preflight-005` aliases | All routed through guarded functions; production rejected before any client | audit §1.4 |
| Unguarded mutation path | **One found (`test:e2e`) and fixed** | §1.4 |
| `NODE_ENV=production` for destructive scripts | REJECTED regardless of flags | `test:cors` 3.5 |

Totals: production-protection **23/0**, preflight **39/0**, CORS **29/0**, baseline-repair **16/0**.

---

## 6. Deliverable 6 — Exact commands the operator must run manually

Everything below happens **after** the staging project exists and its non-secret reference is known. No command in this list targets production.

```bash
# 0. Create the staging Supabase project in the dashboard (separate from production).
#    Record only its non-secret project ref: <STAGING_PROJECT_REF>.

# 1. Create backend/.env from the staging template and fill placeholders.
#    (Do this yourself; never paste secrets into chat.)
cp backend/staging.env.example backend/.env
#    Set SUPABASE_URL, SUPABASE_PROJECT_REF, APPROVED_TEST_PROJECT_REF,
#    BASELINE_REPAIR_PROJECT_REF, DATABASE_URL or DB_* , DB_PASSWORD,
#    DB_SSL_CA, and the three Supabase keys from the STAGING project.

# 2. Read-only identity gate — must print PASSED=14, FAILED=0.
npm --prefix backend run preflight:staging

# 3. Offline regression gate before touching any database.
npx --prefix backend tsc --noEmit
npm --prefix backend run test:production-protection:offline
npm --prefix backend run test:staging-preflight:offline
npm --prefix backend run test:baseline-repair:offline
npm --prefix backend run test:migration:offline

# 4. Apply migrations 001–005 in order (requires TEST_EXECUTION_AUTHORIZED=true).
#    Set it in backend/.env for this step only.
npm --prefix backend run migrate

# 5. Verify ledger + stored checksums (read-only).
npm --prefix backend run migrate -- --audit-remote

# 6. Verify rerun safety: applied=0, skipped=5, checksums matched.
npm --prefix backend run migrate

# 7. Run the read-only parity SQL pack from §4.3 and compare with §4.2.

# 8. Optional live release gate (staging only, authorized).
npm --prefix backend run test:migration

# 9. Re-close the gate.
#    Set TEST_EXECUTION_AUTHORIZED=false in backend/.env.
```

Do **not** run: `npm run migrate -- --repair-baseline`, `--plan-baseline-repair`, `clean-slate`, `seed`, `test:e2e`, `test:uat`, `test:concurrency`, `test:api-concurrency`, `test:isolation`, `test:idempotency:live`, `test:browser`, `test:outbox`, or the Supabase CLI `db push`/`db reset` against production, and never apply 001–005 through a production SQL editor.

---

## 7. Deliverable 7 — Remaining blockers

1. **Finding F-1 — RLS gap on `overdue_alert_dispatches`.** Migration 003 creates the table but never enables RLS, and no later migration does. Supabase grants `anon`/`authenticated` table privileges by default, so on a freshly migrated project this table is readable/writable through PostgREST without RLS; `baselineRepair` separately requires 17/17 RLS flags with default-deny on this table, so a fresh staging build will fail parity at step 5. Migration files must stay immutable, so the fix is an additive, explicitly authorized migration 006 (see §4.1 step 5a) or a documented out-of-band DDL decision. No migration was edited in this phase.
2. **No staging project exists.** Its reference, keys, database password and CA path cannot be assumed; creating the project and setting credentials are outside this phase's authorization.
3. **`backend/.env` still identifies production.** Preflight fails S4 and S11. Do not edit it in place from here: it contains production secrets and requires operator-supplied staging values. Create the staging file first, then swap.
4. **No staging verification has been performed.** Every result above is offline-only; the 9 live migration checks and all schema parity checks remain unverified until the project exists.
5. **CA certificate assumption.** `backend/certs/prod-ca-2021.crt` is present and valid; confirm the staging project uses the same Supabase CA after creation (S12 re-checks the file, not the live handshake).
6. **`test:cors` needs a running local server.** It was run against a server started with placeholder staging config; repeat it on staging configuration before release sign-off.
7. **Production RLS state is unverified.** Whether production actually has RLS enabled on `overdue_alert_dispatches` (out-of-band DDL) can only be confirmed by a read-only audit, which is prohibited in this phase. Treat production's catalog as unverified until `--audit-remote` is authorized against it or parity is compared offline from a trusted dump.

## 8. Local code changes in this phase (uncommitted)

| File | Change |
|---|---|
| `backend/src/scripts/staging-preflight.ts` | NEW — read-only S1–S14 identity preflight, zero connections |
| `backend/src/scripts/test-staging-preflight-offline.ts` | NEW — 39 offline assertions |
| `backend/staging.env.example` | NEW — complete staging template, placeholders only |
| `backend/src/scripts/test-e2e.ts` | **Fix:** added missing `assertSafeExecutionEnvironment` before mutating writes |
| `backend/src/scripts/test-production-protection-offline.ts` | Hermetic `env` snapshot handling (fixes 22/1 vs 23/0 drift) |
| `backend/src/scripts/test-migration-safety.ts` | Hermetic `PRODUCTION_PROJECT_REF` handling for URL Guard 1.14b |
| `backend/package.json` | Added `preflight:staging` and `test:staging-preflight:offline` |

No production configuration, database, migration file, or credential was modified.
