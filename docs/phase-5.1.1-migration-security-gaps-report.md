# MediTrack Phase 5.1.1 — Remaining Migration Security Gaps

Scope: source-code hardening and offline verification only. No database was contacted. No SQL was
executed anywhere. No migration was run.

---

## 1. Files changed

| File | Change |
| --- | --- |
| `backend/migrations/007_security_definer_hardening.sql` | Function body now has `auth.uid()` identity guards. Signature, `SECURITY DEFINER`, pinned `search_path` and the `anon` / `authenticated` EXECUTE grants are unchanged. Checksum changed on purpose. |
| `backend/src/scripts/migrate.ts` | Ledger protection extracted to `SCHEMA_MIGRATIONS_PROTECTION_DDL` + `protectSchemaMigrationsTable()`. Runner ledger DDL still runs create + protect in one transaction. Manual fallback instructions now list 001–007 in order. |
| `backend/src/scripts/baselineRepair.ts` | Imports and applies the shared ledger protection inside its own transaction (new and existing ledgers). Plan SQL also shows the protection. Parity now compares the live function with the hardened 007 definition. New `SECURITY_DEFINER_HARDENING_MIGRATION` pin. |
| `backend/src/scripts/test-phase-5.1.1-hardening-offline.ts` | NEW offline suite, 48 checks, including a small interpreter that parses and executes the function's SQL body. |
| `backend/src/scripts/test-phase-5.1-hardening-offline.ts` | 007 checksum updated; the "body equals 001" check replaced by "body redefines the function". |
| `backend/src/scripts/test-baseline-repair-offline.ts` | Mock accepts the protection DDL; asserts protection runs inside `BEGIN … COMMIT`; plan test checks the protection statements. |
| `backend/package.json` | Adds `test:phase-5.1.1:offline`. |
| `docs/phase-5.1-migration-runner-security-hardening-report.md` | Points the two open risks at this phase and records the new 007 checksum. |

Migrations 001–006 were not edited. No `.env`, `.env.staging`, credential or authorization flag was
changed.

---

## 2. Security behavior before and after

### 2.1 `public.is_caretaker_for_patient` (migration 007)

Before (Phase 5.1):

```sql
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.patient_caretaker_relationships
        WHERE caretaker_id = check_caretaker_id
          AND patient_id = check_patient_id
          AND status = 'accepted'
    );
END;
```

- Any caller with EXECUTE (`anon`, `authenticated`) could pass two arbitrary UUIDs.
- A direct RPC call answered "does this caretaker–patient pair exist and is it accepted?".
- This is a relationship oracle: it discloses links the caller may not see.

After (Phase 5.1.1):

```sql
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    IF check_caretaker_id IS DISTINCT FROM auth.uid() THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1 FROM public.patient_caretaker_relationships
        WHERE caretaker_id = check_caretaker_id
          AND patient_id = check_patient_id
          AND status = 'accepted'
    );
END;
```

- Anonymous callers (`auth.uid()` NULL) always get FALSE.
- A signed-in caller can only ask about its own caretaker id. Impersonating another caretaker id
  returns FALSE before any row is read.
- The accepted-relationship lookup runs last, after both identity checks.
- `SECURITY DEFINER` and `SET search_path = public, pg_temp` are kept.
- Signature stays `is_caretaker_for_patient(check_caretaker_id UUID, check_patient_id UUID)`.
- No RLS policy is changed. Every policy call site passes `auth.uid()` as
  `check_caretaker_id`, so policy results are identical for signed-in users. An anonymous request
  already returned no rows before; it still does, now through the FALSE guard.

Grants:

- `REVOKE ALL … FROM PUBLIC`
- `EXECUTE` to `anon` (kept on purpose: revoking it makes policy evaluation error instead of
  returning no rows)
- `EXECUTE` to `authenticated`

### 2.2 Manual migration instructions (`migrate.ts`)

Before: the "direct PostgreSQL credentials missing" fallback listed 001–006. After: it lists
001–007 in ascending order and ends with a note that 007 must not be skipped. A test asserts the
listed files equal the migration files on disk, in order.

### 2.3 Baseline-repair ledger (`baselineRepair.ts`)

Before: `executeBaselineRepair()` created `public.schema_migrations` when absent, and left an
existing ledger untouched. No REVOKE, no RLS. A ledger created by this path kept default
`PUBLIC` privileges, so `anon` / `authenticated` could read or write migration history through
PostgREST.

After: inside the same `BEGIN … COMMIT` transaction, after the ledger is created (or confirmed), the
repair sends the shared protection DDL:

```sql
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
-- role-guarded REVOKE for anon and authenticated
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
```

- Creation, protection and rows go in one transaction. If protection fails, the whole repair rolls
  back.
- Existing ledgers receive the same protection.
- Zero policies: default deny for every non-owner role.
- The repair owner (staging `postgres`) is the table owner and bypasses RLS, so the preflight
  `SELECT … FOR UPDATE`, the `INSERT`s and the post-insert verification still work.
- The rollback, advisory-lock, checksum, parity and read-only protections are unchanged.
- The documented SQL plan (`buildBaselineRepairSqlPlan`) shows the same protection between `BEGIN`
  and `COMMIT`.

---

## 3. Migration checksums

| Version | SHA-256 | Status |
| --- | --- | --- |
| 001 | `eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd` | Unchanged |
| 002 | `1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a` | Unchanged |
| 003 | `8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1` | Unchanged |
| 004 | `239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323` | Unchanged |
| 005 | `ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0` | Unchanged |
| 006 | `f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb` | Unchanged |
| 007 | `6a0e5b6272a3b1499bf3ad2f6da56025c47e09bb871da05013c0e6c51067f47d` | **Changed on purpose** (was `1e1efd2871d57dbc9d3145b331412b3b67e842d24dc5a3e62fa9f42ffbd26806`) |

The new 007 value is recorded in `SECURITY_DEFINER_HARDENING_MIGRATION` and in the test suites. No
historical checksum expectation was rewritten.

If a database already applied the old Phase 5.1 007 file, the runner will stop with
`[MIGRATION CHECKSUM MISMATCH]`. Do not edit `schema_migrations` and do not rewrite history: add a
new migration that repeats the hardened function instead. No migration was run in Phase 5.1 or
5.1.1, so this report makes no claim about the live staging ledger (`douesccdmjudcpmtvqfd`). Check
`schema_migrations` before the run.

---

## 4. Test commands and actual results

All commands ran in `backend/`. No database was connected.

| Command | Result |
| --- | --- |
| `npx tsc --noEmit -p tsconfig.json` | Exit 0 |
| `npm run test:phase-5.1.1:offline` | **PASSED=48, FAILED=0** |
| `npm run test:phase-5.1:offline` | **PASSED=48, FAILED=0** |
| `npm run test:baseline-repair:offline` | **PASSED=16, FAILED=0** |
| `npm run test:rls:offline` | **PASSED=76, FAILED=0** |
| `npm run test:migration:offline` | **Could not run** (see below) |

`test:migration:offline` stops before any test because that suite requires
`TEST_EXECUTION_AUTHORIZED=true`. This phase is not allowed to change authorization flags, so the
flag was not set and the suite was not run. A plain run also fails earlier on the production
`SUPABASE_URL` guard in `backend/.env`. Both are pre-existing environment conditions, not caused by
this change, and no connection is attempted.

What the new 48-check suite proves offline:

- it parses the 007 function body into its two guards and its `EXISTS` filter, then **executes** that
  parsed logic:
  - anonymous caller (`auth.uid()` NULL) → FALSE, even when a real accepted relationship exists;
  - own caretaker id + accepted relationship → TRUE;
  - other caretaker id + accepted relationship → FALSE (impersonation blocked);
  - own caretaker id + pending relationship → FALSE;
  - own caretaker id + no row → FALSE;
  - empty relationship table → FALSE;
- guard order: NULL guard, then identity guard, then the relationship lookup;
- signature, `RETURNS BOOLEAN`, `SECURITY DEFINER`, pinned `search_path` unchanged;
- PUBLIC revoked, no grant to PUBLIC, EXECUTE kept only for `anon` and `authenticated`, no other
  privilege granted;
- all RLS call sites pass `auth.uid()`, and no backend code calls the function with `.rpc(...)`;
- the manual fallback lists every migration file, 001–007, in order, with 007 last;
- the protection DDL has no `BEGIN`/`COMMIT`, revokes PUBLIC/`anon`/`authenticated`, enables RLS,
  creates no policy and grants nothing;
- the runner ledger DDL contains that protection inside one transaction;
- the baseline repair plan protects new and existing ledgers inside `BEGIN … COMMIT`, and the code
  calls the shared helper after ledger creation;
- baseline parity compares the live function with the 007 body, not the 001 body;
- checksums 001–006 unchanged, 007 equal to the new recorded value, 001 still unguarded.

`test:phase-5.1:offline` was updated for the new 007 checksum and now asserts the body changed
instead of asserting it matched 001.

---

## 5. Remaining unverified live PostgreSQL checks

These were **not** verified. Offline tests only read SQL text and run a JS model of the SQL logic.

1. Live grants on `public.is_caretaker_for_patient` after 007 (`proacl`): PUBLIC absent, `anon` and
   `authenticated` EXECUTE only.
2. Live `pg_proc.proconfig` for 007: `search_path=public, pg_temp`.
3. That `anon` and `authenticated` can still evaluate the RLS policies without
   "permission denied for function".
4. That an anonymous PostgREST call with a direct `rpc/is_caretaker_for_patient` gets FALSE, and an
   authenticated call with another caretaker id gets FALSE.
5. Live ledger state: `relrowsecurity = true`, zero rows in `pg_policies` for
   `public.schema_migrations`, and no `anon` / `authenticated` privileges in `information_schema`
   / `has_table_privilege`.
6. That the baseline-repair owner can still write the ledger while RLS is enabled (owner bypass).
7. Advisory-lock contention between two real sessions.
8. `audit:staging` showing `MATCH` for 001–007.

### Behavior change to plan for

Baseline repair now compares the live `is_caretaker_for_patient` with the 007 definition. On a
database where 007 is **not** applied yet, the repair preflight fails closed ("Modified function
body detected") and writes nothing. This is safe but new. On staging the runner applies 001–007, so
baseline repair is not needed there; normal repair use stays gated by the Phase 4.7B identity and
authorization checks.

---

## 6. Explicit no-operation statement

In this phase:

- no database connection was opened;
- no SQL was executed, locally or remotely;
- no migration was applied (`migrate:staging`, `audit:staging` and `repair-baseline:staging` were not
  run);
- no `.env`, `.env.staging`, credential or secret was read, changed or created;
- no environment authorization flag was changed;
- only source files were edited and only offline TypeScript suites were run.

The staging run is still gated by the Phase 5.0 procedure. Do not run it until the live checks in
section 5 are planned as post-run verification.
