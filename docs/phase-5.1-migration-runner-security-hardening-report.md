# Phase 5.1 — Migration Runner Security Hardening Report

Status: **source changes complete, offline checks passed, not executed against any database.**

Target project: staging `douesccdmjudcpmtvqfd`. No database connection was made. No SQL was
executed remotely. No migration was run. No environment file or credential was changed.

---

## 1. Files changed

| File | Change |
| --- | --- |
| `backend/src/scripts/migrate.ts` | Protected ledger DDL, session-level advisory lock, lock acquire/release helpers. |
| `backend/migrations/007_security_definer_hardening.sql` | NEW. Pins `search_path` and restricts EXECUTE on `public.is_caretaker_for_patient`. |
| `backend/src/scripts/test-phase-5.1-hardening-offline.ts` | NEW. 48 offline regression checks. |
| `backend/src/scripts/test-migration-006-offline.ts` | Mock handles the advisory lock; ordering assertion now allows 007. |
| `backend/src/scripts/test-baseline-repair-offline.ts` | Mock handles the advisory lock and 007; repair now expects 006+007 to be applied by the runner. |
| `backend/src/scripts/test-migration-safety.ts` | Mock handles the advisory lock. |
| `backend/package.json` | Adds `test:phase-5.1:offline`. |
| `docs/phase-5.1-migration-runner-security-hardening-report.md` | This report. |

Migrations 001–006 were **not modified**.

---

## 2. Implemented fixes

### 2.1 Migration ledger protection (highest priority)

The ledger is created by the runner (`ensureSchemaMigrationsTable`), not by a migration. The
protection is therefore part of the runner's own DDL, so it applies **when the ledger is created**
and needs no manual post-migration step.

`SCHEMA_MIGRATIONS_LEDGER_DDL` is sent as **one multi-statement query**. PostgreSQL runs a
multi-statement simple query in one implicit transaction, so the ledger is never exposed between
`CREATE TABLE` and the `REVOKE` / RLS statements. The explicit `BEGIN; … COMMIT;` makes the
atomicity visible.

```sql
BEGIN;

CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version VARCHAR(50) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  checksum VARCHAR(64) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.schema_migrations FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.schema_migrations FROM authenticated';
  END IF;
END
$$;

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

COMMIT;
```

Why this is correct:

- `REVOKE ALL … FROM PUBLIC` removes the default PUBLIC grant.
- `anon` / `authenticated` are revoked **only if they exist**, so the DDL also runs on plain
  PostgreSQL and in offline mocks.
- RLS with **zero policies** is defence in depth: PostgREST cannot read or write the ledger even if
  a grant is added later.
- The staging `postgres` role owns the table. Owners bypass RLS, so the runner can still `SELECT`
  and `INSERT`. No `GRANT` is needed.
- Re-running the runner re-applies the protection to an existing ledger (idempotent).

### 2.2 Migration concurrency

The runner uses a **session-level** advisory lock, not the transaction-level variant:

```ts
export const MIGRATION_ADVISORY_LOCK_KEY1 = 472026;
export const MIGRATION_ADVISORY_LOCK_KEY2 = 2;
```

```ts
SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired
...
SELECT pg_advisory_unlock($1::int4, $2::int4)
```

Why the lock cannot be released prematurely:

- The runner opens one transaction **per migration file** and commits it.
  `pg_advisory_xact_lock` would be released at each of those `COMMIT`s, so a second runner could
  enter between files and interleave DDL.
- A session-level lock is tied to the connection, not the transaction. `COMMIT` / `ROLLBACK` do not
  release it. It is released only by `pg_advisory_unlock`, connection close, or connection loss.
- `pg_try_advisory_lock` fails fast instead of blocking. If another runner holds the lock, the run
  stops with `[MIGRATION LOCK BUSY]` before the ledger DDL and before any migration.
- Release happens in a `finally` block, so it also runs after a failed migration. If the explicit
  release fails, the runner logs a warning and the lock still ends when the connection closes.
- The key pair `(472026, 2)` is distinct from the baseline-repair lock `(472026, 1)`.

### 2.3 SECURITY DEFINER hardening (migration 007)

Migration 001 is already applied in some databases. Editing it would break its checksum and the
baseline manifest. Migration 007 is the forward fix:

```sql
CREATE OR REPLACE FUNCTION public.is_caretaker_for_patient(check_caretaker_id UUID, check_patient_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$ ... body with auth.uid() identity guards (Phase 5.1.1) ... $$;

REVOKE ALL ON FUNCTION public.is_caretaker_for_patient(UUID, UUID) FROM PUBLIC;
-- role-guarded revoke + grant for anon and authenticated
```

- **Phase 5.1.1 update:** the body is no longer byte-equivalent to 001. It now returns FALSE when
  `auth.uid()` is NULL and unless `check_caretaker_id = auth.uid()`, so it cannot be used as a
  relationship oracle. See `docs/phase-5.1.1-migration-security-gaps-report.md`.
- `SET search_path = public, pg_temp` matches the 004/005 convention and blocks search_path
  hijacking.
- EXECUTE is revoked from PUBLIC and kept for `anon` and `authenticated`. Both roles evaluate the
  RLS policies. Revoking from `anon` would make policy evaluation fail with
  "permission denied for function" instead of returning no rows, so `anon` is kept on purpose.
  New/unexpected roles no longer inherit access through PUBLIC.
- Restricting the helper to `auth.uid()` (so a caller cannot probe arbitrary UUID pairs) was a
  recommendation in Phase 5.1. **Phase 5.1.1 implements it** in migration 007 with no signature
  change; all RLS call sites already pass `auth.uid()` as the first argument.

### 2.4 Migration 003 / 006 RLS

Decision: **do not modify migration 003.**

- Migration 003 creates `public.overdue_alert_dispatches` without RLS. Migration 006 enables RLS
  with zero policies in the same runner execution, seconds later. The table is empty during
  provisioning and the application is not running yet.
- Changing 003 would break its checksum on already-migrated databases (baseline repair hard-codes
  the 001–005 hashes) and would need a checksum-history strategy. It gives no benefit for a fresh
  staging project.
- Migration 006 is kept as a harmless, idempotent historical safety migration. On an existing
  database it is the forward fix; on a fresh database it is a no-op after 003.
- Future clean-slate baselines (a new squashed 001) should enable RLS inside the `CREATE TABLE`
  migration. That is a versioning decision, not a fix for this run.

### 2.5 Redundant unique index

Finding: `public.notification_delivery_logs.idempotency_key` has two identical unique indexes:

1. the implicit unique-constraint index `notification_delivery_logs_idempotency_key_key`
   (from `idempotency_key TEXT UNIQUE` in 001), and
2. `idx_deliv_logs_idempotency` (explicit `CREATE UNIQUE INDEX` in 001 and 002).

Decision: **no change.** 001 and 002 stay byte-identical. Dropping the constraint also drops a
constraint the live schema manifest and baseline repair verify. Safe plan for a later phase:

1. On a live database, list both indexes and confirm both are valid and identical
   (`pg_index`, `pg_get_indexdef`).
2. Confirm no dependency on the specific index name.
3. Add a **new** migration that drops only `idx_deliv_logs_idempotency` and keeps the UNIQUE
   constraint (or the reverse), never edit 001/002.
4. Update `EXPECTED_INDEXES`, baseline repair counts and the parity tests in the same change.
5. Re-run preflight and audit after the change.

Do not drop any index before step 1 is done on the live staging database.

---

## 3. Migration checksums — before and after

| Version | Before (Phase 5.0) | After (Phase 5.1) | Changed |
| --- | --- | --- | --- |
| 001 | `eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd` | same | No |
| 002 | `1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a` | same | No |
| 003 | `8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1` | same | No |
| 004 | `239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323` | same | No |
| 005 | `ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0` | same | No |
| 006 | `f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb` | same | No |
| 007 | — (absent) | `1e1efd2871d57dbc9d3145b331412b3b67e842d24dc5a3e62fa9f42ffbd26806` | New (Phase 5.1) |
| 007 | `1e1efd…d26806` | `6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d` | Yes (Phase 5.1.1 identity guards) |

---

## 4. Test results (offline only, no database)

| Check | Result |
| --- | --- |
| `npx tsc --noEmit -p tsconfig.json` | Exit 0 |
| `npm run test:phase-5.1:offline` | PASSED=48, FAILED=0 |
| `npm run test:rls:offline` (migration 006 suite) | PASSED=76, FAILED=0 |
| `npm run test:baseline-repair:offline` | PASSED=16, FAILED=0 |
| `npm run test:migration:offline` | **Could not run in this environment** (see below) |

`test:migration:offline` imports `supabaseAdmin` and `backend/.env` points at the production
project ref. The guard rejects it before any test runs, and overriding the shell variables makes
other tests in that suite fail on hard-coded environment assumptions. This is pre-existing and
environment-dependent; it is not caused by these changes, and it made no database connection.
The same checksum, ordering and ledger behavior is covered by the new 48-check suite.

Covered by the new suite:

- ledger DDL is one atomic query with create + revoke + RLS and zero policies;
- lock is acquired before ledger bootstrap, released after all writes, and never uses
  `pg_advisory_xact_lock`;
- busy lock fails with `[MIGRATION LOCK BUSY]` before any write;
- lock is released and the transaction rolled back when a migration fails;
- 007 pins `search_path`, revokes PUBLIC and keeps `anon`/`authenticated` (Phase 5.1.1 also adds
  `auth.uid()` identity guards to the body);
- migrations 001–006 checksums are unchanged, 007 matches its recorded checksum;
- no migration drops the duplicate index.

---

## 5. Remaining risks and unverified live behavior

Not verified, because this phase did not connect to a database:

- Actual ledger grants, RLS enforcement, and PostgREST behavior on staging.
- Actual advisory-lock contention between two real connections.
- Actual `pg_proc.proconfig` and grants after 007 is applied.
- Whether `anon`/`authenticated` can still evaluate the RLS policies after the 007 revoke.

Known, accepted risks:

- ~~`baselineRepair.ts` creates its ledger without the REVOKE/RLS statements.~~ **Resolved in Phase
  5.1.1:** baseline repair now applies the shared protection DDL inside its own transaction, for new
  and existing ledgers.
- `savepoint`-style nesting is not used. The ledger DDL assumes it is not called inside another
  transaction. The runner is the only caller.
- ~~The function body still trusts its UUID arguments.~~ **Resolved in Phase 5.1.1:** migration 007
  now binds the check to `auth.uid()` and returns FALSE for anonymous or mismatched callers. The
  migration checksum changed for that intended edit; see the Phase 5.1.1 report.

---

## 6. Is the staging migration safe to execute now?

**Yes for source readiness, with the normal Phase 5.0 gates.** Nothing in this change makes the
run less safe. The run still needs:

1. `npm --prefix backend run preflight:staging` → `PASSED=14, FAILED=0`.
2. `TEST_EXECUTION_AUTHORIZED=true` set only for the run, then reset to `false`.
3. `npm --prefix backend run migrate:staging` once — now applies 001–007 and protects the ledger
   before the first migration.
4. `npm --prefix backend run audit:staging` — expect `MATCH` for 001–007.
5. After the run, verify live: ledger privileges, RLS flag, 007 `proconfig`, and `anon` /
   `authenticated` policy access.

No remote database operation was performed in this phase.
