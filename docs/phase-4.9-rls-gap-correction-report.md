# MediTrack Phase 4.9 — RLS Gap Correction and Staging Readiness

**Status:** source audit + offline verification complete. **No database connection, migration execution, production change, or credential configuration was performed.** Execution stops before any external action.

**Production project:** `zadepztpubocvhjivlvj` (dashboard-confirmed MAIN PRODUCTION).
**Staging project:** not yet created by the operator; no reference is assumed in this report.

---

## 1. Source-level access-path audit

### 1.1 How the gap arose

| Object | Source | Finding |
|---|---|---|
| `public.overdue_alert_dispatches` | `backend/migrations/003_overdue_alert_reliability.sql` | `CREATE TABLE IF NOT EXISTS` only. Migration 003 enables no RLS, creates no policy, and grants nothing. |
| 16 tables from migration 001 | `backend/migrations/001_initial_schema.sql` | All 16 explicitly `ENABLE ROW LEVEL SECURITY`. |
| 17th table | — | No migration (001–005) enables RLS on `overdue_alert_dispatches`. |

Because Supabase's initial project setup grants table privileges in `public` to `anon` and `authenticated` by default, and RLS was the only gate, the table was reachable through PostgREST for those roles before this correction. No `GRANT`/`REVOKE` in migrations 001–005 names this table, so the exposure came from inherited default privileges, not explicit grants.

### 1.2 Application queries against the table

All application access is in `backend/src/schedulers/medicationScheduler.ts`:

| Access | Path |
|---|---|
| Select existing dispatch rows | `this.client.from('overdue_alert_dispatches').select('*').eq('dose_id', dose.id)` |
| Insert pending dispatch row | `this.client.from('overdue_alert_dispatches').insert({...}).select('*').single()` |
| Fetch on unique conflict | `this.client.from('overdue_alert_dispatches').select('*')...single()` |
| Update state | `this.client.rpc('fenced_update_overdue_dispatch', ...)` (migration 004 RPC) |

`this.client` is initialized as `deps?.client || supabaseAdmin` in `MedicationScheduler`. `supabaseAdmin` is created in `backend/src/config/supabase.ts` with `SUPABASE_SERVICE_ROLE_KEY` (never the anon key). `syntheticTestBoundary.ts` also deletes rows through the test's injected admin client. There are **zero** frontend references to `overdue_alert_dispatches`; no Express route or controller queries it directly.

### 1.3 Database role used at runtime

- Backend service-role connection: `supabaseAdmin` → PostgREST with `service_role`.
- End-user client: `supabasePublic` (anon key) is used only for authentication, never this table.
- Migration/admin connection: direct PostgreSQL as the project-qualified `postgres.<ref>` role.

`service_role` in Supabase has `BYPASSRLS`. The 004 RPC is `SECURITY DEFINER`, owned by the migration role (table owner, which bypasses RLS unless `FORCE ROW LEVEL SECURITY`), and is explicitly revoked from `PUBLIC`, `anon`, `authenticated` and granted only to `service_role`. Therefore enabling RLS with zero policies does not break the scheduler or the RPC.

### 1.4 Existing grants

No migration contains `GRANT ... ON TABLE public.overdue_alert_dispatches`. The migration runner's non-destructive guard is unaffected. Live grants cannot be verified offline; they must be inspected on staging with the read-only query in §7.

### 1.5 Manifest and tests already expected default-deny

- `backend/src/scripts/baselineRepair.ts` already fails closed when `overdue_alert_dispatches` has RLS disabled and when it has any policy; it classifies the healthy state as `preserved_default_deny_zero_policies`.
- `backend/src/scripts/test-baseline-repair-offline.ts` case 11 already asserts that RLS-enabled + zero policies passes, disabled RLS fails, and any added policy fails.
- `backend/src/scripts/baselineSchemaManifest.ts` already expects 12 policies, none on this table.

The missing piece was a migration that actually produces the state the manifest and repair tool already required. On a fresh staging build, 001–005 left RLS disabled, so baseline parity would fail even though `schema_migrations` had no 006 row.

### 1.6 Conclusion

**Default-deny RLS with zero policies is consistent with the intended access model.** Only the backend service role (and the table owner / SECURITY DEFINER RPC) needs access. Enabling RLS alone is not proof of security: it must be verified together with zero policies, no explicit role grants, live role attributes (`BYPASSRLS`), and staging-only execution.

---

## 2. Proposed migration 006 SQL

File: `backend/migrations/006_enable_overdue_dispatches_rls.sql`

```sql
-- ====================================================================
-- MediTrack - Database Migration 006: Enable RLS on overdue_alert_dispatches
-- ====================================================================
-- Purpose:
-- Migration 003 created public.overdue_alert_dispatches without enabling RLS,
-- leaving the table reachable through PostgREST by anon/authenticated subject
-- only to inherited table grants. The table is backend-internal delivery state
-- written exclusively by the scheduler through Supabase's service_role client
-- (migrations 003 and 004) and must not be exposed to end-user roles.
--
-- This migration enables RLS and deliberately adds ZERO policies, producing a
-- default-deny table for anon/authenticated. The backend keeps working because:
--   1. Supabase's service_role has BYPASSRLS, and supabaseAdmin uses it.
--   2. The only RPC touching this table, fenced_update_overdue_dispatch, is
--      SECURITY DEFINER and granted to service_role only (migration 004).
--
-- Idempotency:
-- ALTER TABLE ... ENABLE ROW LEVEL SECURITY is a no-op when RLS is already
-- enabled. The migration runner additionally records version 006 with a
-- SHA-256 checksum and skips this file on subsequent runs.
--
-- DO NOT add policies here. Default-deny is the intended access model.
-- ====================================================================

ALTER TABLE public.overdue_alert_dispatches ENABLE ROW LEVEL SECURITY;
```

Properties:

- Additive only; migrations 001–005 untouched.
- No policy, no grant/revoke, no data change, no unrelated object.
- Idempotent at the PostgreSQL statement level; additionally skipped by the runner once ledgered.
- Fails loudly if the table is absent (no silent success).

---

## 3. Migration checksum

```
SHA-256  006_enable_overdue_dispatches_rls.sql
         f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb
```

Historical migrations remain byte-for-byte unchanged:

```
001 eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd
002 1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a
003 8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1
004 239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323
005 ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0
```

These match the immutable constants in `HISTORICAL_BASELINE_MIGRATIONS` exactly. All migration files are LF in the working tree, and the new `.gitattributes` (`*.sql text eol=lf`) prevents `core.autocrlf=true` Windows checkouts from changing the hashed bytes.

---

## 4. Updated schema manifest

`backend/src/scripts/baselineSchemaManifest.ts` now exports:

| Export | Contents |
|---|---|
| `EXPECTED_MIGRATION_006` | `{ version: '006', file: '006_enable_overdue_dispatches_rls.sql', sha256: 'f1c0…77cb' }` |
| `EXPECTED_RLS_ENABLED_TABLES` | All 17 application tables, including `overdue_alert_dispatches` |
| `EXPECTED_DEFAULT_DENY_TABLES` | `['overdue_alert_dispatches']` |

`EXPECTED_RLS_POLICIES` still contains 12 policies and **zero** for this table. `HISTORICAL_BASELINE_MIGRATIONS` intentionally still contains only 001–005, so baseline ledger repair cannot mark 006 as applied. The manifest's RLS table list is asserted equal to `EXPECTED_ALL_TABLES` by the new test, preventing drift.

The manual SQL-editor instruction list in `backend/src/scripts/migrate.ts` now includes step 8 for 006.

---

## 5. Offline test results

All commands were run with synthetic non-production environment values, no network connection and no database execution.

| Suite | Command | Result |
|---|---|---|
| New Phase 4.9 suite | `npm --prefix backend run test:rls:offline` | **75 passed, 0 failed** |
| Migration safety | `npm --prefix backend run test:migration:offline` | **76 passed, 0 failed, 9 live checks correctly INCOMPLETE** |
| Baseline repair | `npm --prefix backend run test:baseline-repair:offline` | **16 passed, 0 failed** |
| TypeScript | `npx tsc --noEmit` | **PASS** |

New coverage in `backend/src/scripts/test-migration-006-offline.ts`:

1. 006 executes exactly one RLS-enable statement; no unsupported `IF NOT EXISTS`.
2. No policy, grant, revoke, disable, force, or `anon`/`authenticated`/`PUBLIC` role directive.
3. Manifest and file checksum match, 64-char hex.
4. 001–005 checksums unchanged; 006 absent from the baseline ledger.
5. Baseline plan includes historical checksums and excludes 006.
6. Baseline repair still rejects disabled RLS and unexpected policies.
7. Manifest expects 17/17 RLS and default-deny on the 17th table.
8. No migration creates a policy or table grant for this table.
9. Scheduler uses `supabaseAdmin`; 004 RPC is service_role-only.
10. Production project rejected in production mode and in development with a production URL.
11. Runner applies 001–006 in order, records the exact 006 checksum, then reruns with 0 applied / 6 skipped and does not re-execute 006 DDL.
12. 006 alters only this table and performs no data change.

Baseline-repair suite case 1 was extended: repair still inserts only 001–005, then the migration runner applies 006 and records it. This proves the “006 is not treated as applied” requirement.

**Limitation:** these are offline assertions over SQL text, manifest data, runner bookkeeping and source code. They do **not** prove live PostgreSQL RLS behavior, live role privileges, BYPASSRLS, or PostgREST denial.

---

## 6. Migration runner ordering review

`runMigrations()` in `backend/src/scripts/migrate.ts`:

1. Ensures `public.schema_migrations`.
2. Reads all `.sql` files with `readdirSync().filter(...).sort()`.
3. Parses the numeric prefix as `version`. `006_enable_overdue_dispatches_rls.sql` → `006`, sorted immediately after `005`.
4. Applies non-destructive SQL guard, then computes SHA-256 over the exact file bytes.
5. If ledgered, validates the stored checksum is present, 64-hex and equal, then skips.
6. Applies each unapplied migration inside `BEGIN`/`COMMIT`, inserting `(version, name, checksum, applied_at)` in the same transaction.
7. Migration 005's read-only duplicate preflight is scoped to `version === '005'`; 006 needs no preflight.
8. No special-casing of 006 is required. Repeated manual execution is safe because `ENABLE ROW LEVEL SECURITY` is idempotent.

Ordering observed offline: `001,002,003,004,005,006`.

---

## 7. Exact staging execution plan (NOT EXECUTED)

Preconditions: the operator has created a separate staging Supabase project, populated a **staging-only** env file from `backend/staging.env.example`, and set `NODE_ENV=development`, `TEST_EXECUTION_AUTHORIZED=true`, matching `APPROVED_TEST_PROJECT_REF` / `SUPABASE_URL` / `DATABASE_URL`, and confirmed the production ref remains in `PRODUCTION_PROJECT_REF`.

1. **Offline gates (no DB):**
   ```
   npm --prefix backend run test:rls:offline
   npm --prefix backend run test:migration:offline
   npm --prefix backend run test:baseline-repair:offline
   npm --prefix backend run test:staging-preflight:offline
   ```
2. **Identity preflight (read-only):**
   ```
   npm --prefix backend run preflight:staging
   ```
   All S1–S14 checks must pass; any production identity is rejected before connecting.
3. **Read-only remote audit:**
   ```
   npm --prefix backend run migrate -- --audit-remote
   ```
   Confirm target project, absence/presence of ledger, and that no unexpected 006 row exists.
4. **Fresh staging only — apply all migrations 001–006:**
   ```
   npm --prefix backend run migrate
   ```
   Expected: `006_enable_overdue_dispatches_rls.sql` applied last with checksum `f1c0…77cb`.
   Do **not** use baseline repair on an empty database (Phase 4.8 rule).
5. **Post-migration read-only verification:**
   ```sql
   SELECT c.relrowsecurity AS rls_enabled,
          c.relforcerowsecurity AS rls_forced,
          (SELECT count(*) FROM pg_policies p
            WHERE p.schemaname = 'public'
              AND p.tablename = 'overdue_alert_dispatches') AS policy_count
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'overdue_alert_dispatches';
   -- Expect: rls_enabled = true, rls_forced = false, policy_count = 0

   SELECT version, name, checksum
   FROM public.schema_migrations
   WHERE version = '006';
   -- Expect: checksum = f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb
   ```
6. **Role verification (authorized staging only):**
   - With the staging anon key, a PostgREST `select`/`insert` against `overdue_alert_dispatches` must return no rows/deny, not data.
   - With the staging service-role key, the scheduler read/insert and `fenced_update_overdue_dispatch` must succeed.
   - Confirm `service_role` has `rolbypassrls = true`; confirm `anon` and `authenticated` do not.
7. **Application smoke:** run one synthetic overdue dispatch cycle in staging and confirm dispatch rows are written and notifications are produced.

**Legacy-catalog exception:** if a non-empty catalog already has 001–005 DDL but no ledger, baseline repair will now fail closed because RLS is not yet enabled. In that case, after explicit authorization, apply the 006 statement first (it is idempotent), run baseline repair for 001–005, then run `npm run migrate` so 006 is ledgered with its checksum. Never baseline repair an empty database.

---

## 8. Remaining blockers

1. **No staging project/credentials exist.** No connection or execution is authorized; project creation and secret population remain operator actions.
2. **Live RLS behavior is unverified.** Offline tests prove intent only. The queries in §7 must be run on staging before any security claim; `BYPASSRLS`, live grants and PostgREST denial are not proven here.
3. **Ambient `backend/.env` currently resolves to a production project.** Protected suites abort at import under that configuration. Offline suites were run with explicit synthetic non-production overrides. Do not copy or edit production env values into staging; populate the staging file separately.
4. **Legacy-catalog sequencing.** Baseline repair requires RLS enabled while 006 is intentionally not baseline-ledgered. A pre-006 catalog must have 006 applied out of band before repair, then be ledgered by the runner (§7 exception).
5. **`FORCE ROW LEVEL SECURITY` is not enabled.** The table owner / direct `postgres` connection bypasses RLS by design. This does not expose the table to `anon`/`authenticated`; it is noted for completeness.
6. **No CI gate yet.** The new suite is available as `test:rls:offline` but is not wired into a CI workflow in this phase.

---

## 9. Files changed

| File | Change |
|---|---|
| `backend/migrations/006_enable_overdue_dispatches_rls.sql` | **New** additive migration. |
| `backend/src/scripts/baselineSchemaManifest.ts` | Added 006 spec, 17-table RLS list, default-deny list. |
| `backend/src/scripts/test-migration-006-offline.ts` | **New** offline suite (75 assertions). |
| `backend/src/scripts/test-baseline-repair-offline.ts` | Runner mock understands 006; proves repair leaves 006 unapplied. |
| `backend/src/scripts/migrate.ts` | Manual SQL-editor instructions include 006. |
| `backend/package.json` | Added `test:rls:offline`. |
| `.gitattributes` | **New** — pins `*.sql` to LF so checksums survive Windows checkouts. |

No migration 001–005 content was modified. No database connection, migration execution, production change, secret output, or weakening of identity guards occurred.
