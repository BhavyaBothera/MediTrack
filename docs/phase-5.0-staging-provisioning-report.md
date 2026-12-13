# MediTrack Phase 5.0 — Staging Provisioning and First Connection Gate

Status: **PREPARED — BLOCKED AT STAGING PROJECT REFERENCE**

No database connection was opened. No SQL was executed. No secret value was
printed. Production `zadepztpubocvhjivlvj` was not contacted.

---

## 1. Local implementation verification

| Requirement | Result | Evidence |
|---|---|---|
| Staging preflight implementation inspected | PASS | `backend/src/scripts/staging-preflight.ts` (14 read-only checks, no client imports) |
| Environment-loading mechanism inspected | PASS | `backend/src/config/loadEnv.ts`, `backend/src/config/env.ts` |
| Staging values come from a dedicated staging env file | **FIXED** | New `MEDITRACK_ENV_TARGET=staging` path loads only `backend/.env.staging` |
| Production values cannot override staging | PASS | Staging file is loaded with `override: true`; `backend/.env` is never loaded for staging; `backend/.env` is rejected as a staging file |
| Production denylist checks active | PASS | `KNOWN_PRODUCTION_PROJECT_REFS = ['zadepztpubocvhjivlvj']`; preflight S2/S4/S6/S14 plus `environmentGuard` |
| Migration 006 in normal ordering | PASS | Runner sorts `*.sql`; offline runner test applies 001→006 and records the 006 ledger row |
| Migrations 001–005 unchanged | PASS | `git diff --exit-code` on all five files returned empty |
| Migration 006 checksum | PASS | `f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb` (file and manifest agree) |

### Change made in Phase 5.0

- `backend/src/config/loadEnv.ts`
  - Added `STAGING_ENV_FILE` (`backend/.env.staging`).
  - Added `MEDITRACK_ENV_TARGET=staging` selection.
  - Staging loads only the dedicated file, with `override: true`.
  - A staging target that resolves to `backend/.env` is rejected.
  - A missing staging file is rejected before any client import.
- `backend/src/config/stagingEnvBootstrap.ts` (new)
  - Loaded with `ts-node --require` before staging entry points.
- `backend/package.json`
  - `preflight:staging` now uses the staging bootstrap.
  - Added `migrate:staging`, `audit:staging`, `repair-baseline:staging` (all bootstrap-loaded).
- `backend/staging.env.example`
  - Now instructs copying to `backend/.env.staging`, not `backend/.env`.

### Checks run

| Check | Result |
|---|---|
| `npx tsc --noEmit` | PASS |
| `test:staging-preflight:offline` | PASSED=39, FAILED=0 |
| `test:rls:offline` | PASSED=75, FAILED=0 |
| `test:baseline-repair:offline` | PASSED=16, FAILED=0 |
| `test:migration:offline` (synthetic env) | PASSED=76, FAILED=0, 9 live checks INCOMPLETE |
| Dedicated-file preflight with synthetic values | PASSED=14, FAILED=0 |
| Shell production override with staging file present | PASSED=14 (staging values won) |
| Staging target pointed at `backend/.env` | Rejected by `[ENVIRONMENT REJECTION]` |
| Missing `backend/.env.staging` | Rejected by `[ENVIRONMENT REJECTION]` |

The synthetic preflight run used project ref `stagingrefphase50` and placeholder
keys. It proves the 14-check flow and env isolation. It is **not** a live staging
verification.

---

## 2. Staging identity — supplied by the user

Create the staging Supabase project manually. Then create the local file:

```
cp backend/staging.env.example backend/.env.staging
```

Fill every `<...>` value with the staging project's own values. Do not copy
production values. Do not commit this file (`.env.*` is git-ignored).

Values that must all name the same new project reference:

- `SUPABASE_URL` — `https://<ref>.supabase.co`
- `SUPABASE_PROJECT_REF`
- `APPROVED_TEST_PROJECT_REF`
- `BASELINE_REPAIR_PROJECT_REF`
- `DATABASE_URL` username — `postgres.<ref>` on the shared pooler
- JWT `ref` claims in `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (or `SUPABASE_SECRET_KEY`)

`PRODUCTION_PROJECT_REF` stays `zadepztpubocvhjivlvj`.

TLS: `DB_SSL_CA=certs/prod-ca-2021.crt` and leave
`DB_SSL_INSECURE_ALLOW_UNVERIFIED` unset.

---

## 3. Preflight gate

```
npm --prefix backend run preflight:staging
```

Required result:

```
STAGING PREFLIGHT RESULTS: PASSED=14, FAILED=0
```

If any check fails, stop. Do not weaken the check.

---

## 4. First database connection (read-only, NOT YET AUTHORIZED)

After the user supplies the staging project reference and fills
`backend/.env.staging`, the first connection command is:

```
# Set TEST_EXECUTION_AUTHORIZED=true in backend/.env.staging for this audited run only.
npm --prefix backend run audit:staging
```

This runs `migrate.ts --audit-remote`: read-only catalog and ledger queries. It
does not apply migrations and does not write.

Expected results on an **empty** staging database:

- Connection succeeds with TLS verification.
- `public.schema_migrations exists (to_regclass): false`
- Migration comparison rows for 001–006 report `SCHEMA_MIGRATIONS_ABSENT`.
- DDL checks report the tables/columns/indexes/functions as missing.
- 005 duplicate preflight reports zero rows.
- No row, DDL object, or ledger entry is created.

If the ledger already exists, the command must report exact checksum comparisons
and must not modify them. Investigate any `MISMATCH` before proceeding.

**This command has not been run. It waits for explicit authorization.**

---

## 5. Migration plan (NOT YET AUTHORIZED)

Use baseline repair **only** for an already production-shaped database. Do not
use it on a fresh empty staging project.

For an empty staging database, after separate authorization:

1. Confirm `npm --prefix backend run preflight:staging` reports `PASSED=14, FAILED=0`.
2. Confirm the read-only audit in section 4 shows an absent/empty ledger.
3. Set `TEST_EXECUTION_AUTHORIZED=true` in `backend/.env.staging`.
4. Run the normal runner:

   ```
   npm --prefix backend run migrate:staging
   ```

5. The runner applies, in filename order, inside one transaction per version:
   - `001_initial_schema.sql`
   - `002_outbox_idempotency.sql`
   - `003_overdue_alert_reliability.sql`
   - `004_overdue_dispatch_atomic_fencing.sql`
   - `005_notification_creation_idempotency.sql`
   - `006_enable_overdue_dispatches_rls.sql`
6. Verify the ledger read-only:

   ```
   npm --prefix backend run audit:staging
   ```

   Required: versions 001–006 each `MATCH` with the local SHA-256, including
   `006 = f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb`.
7. Run the full schema and RLS parity queries (read-only, SQL editor or an
   authorized audit session):

   ```sql
   -- RLS enabled on all 17 application tables
   SELECT c.relname, c.relrowsecurity
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
   ORDER BY c.relname;

   -- overdue_alert_dispatches must be default-deny: RLS on, zero policies
   SELECT c.relname, c.relrowsecurity, count(p.polname) AS policy_count
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   LEFT JOIN pg_policy p ON p.polrelid = c.oid
   WHERE n.nspname = 'public' AND c.relname = 'overdue_alert_dispatches'
   GROUP BY c.relname, c.relrowsecurity;

   -- Ledger checksums
   SELECT version, name, checksum
   FROM public.schema_migrations
   ORDER BY version;
   ```

   Required: all 17 tables `relrowsecurity = true`; overdue table
   `policy_count = 0`; six ledger rows with matching checksums.

8. Only then run application-level staging tests, against staging only.

After a successful run, set `TEST_EXECUTION_AUTHORIZED=false` again.

---

## 6. Restrictions honored

- No production database access.
- No production writes.
- No live tests against production.
- No credentials printed.
- No TLS verification bypass.
- No real patient data copied into staging.
- No migration executed.
- No database connection opened.

---

## 7. Remaining blockers

1. The staging project reference has not been supplied.
2. `backend/.env.staging` does not exist yet.
3. Live RLS, grants, and `BYPASSRLS` behavior remain unverified until the
   authorized staging audit and migration run.
4. `FORCE ROW LEVEL SECURITY` is not enabled; a table owner or direct `postgres`
   session still bypasses RLS by design. Application access uses `service_role`.

Stop here until the staging project reference is supplied and the user
explicitly authorizes the first database connection.
