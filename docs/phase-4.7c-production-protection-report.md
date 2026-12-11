# MediTrack Phase 4.7C — Production Protection and Staging Separation

Status: inspection, code hardening, and offline tests complete.
Database writes/migrations executed: **none**.
Production project touched: **none** (no connection was opened).

Confirmed production identity: `zadepztpubocvhjivlvj` (`main PRODUCTION`, per the
Supabase dashboard).

---

## 1. Production protection audit

### 1.1 Critical finding: the old baseline-repair target WAS production

Before this phase, `backend/src/scripts/baselineRepair.ts` contained:

```ts
export const APPROVED_BASELINE_REPAIR_PROJECT_REF = 'zadepztpubocvhjivlvj';
```

The tool therefore treated the production project as the one approved,
non-production repair target. `backend/.env.example` additionally set:

```dotenv
APPROVED_TEST_PROJECT_REF=zadepztpubocvhjivlvj
```

and did not enable `PRODUCTION_PROJECT_REF`. The guard only classified a project
as production when it appeared in `PRODUCTION_PROJECT_REF`. Because that variable
was unset, the following paths could treat production as an approved test/staging
target:

- `npm run migrate` (would apply 001–005)
- `npm run migrate -- --audit-remote` (read-only, but still production)
- `npm run migrate -- --preflight-005`
- `npm run migrate -- --repair-baseline --execute`
- `npm run clean-slate`
- `npm run seed`
- every destructive/live `test:*` script using `assertSafeExecutionEnvironment`
- `assertBaselineRepairProjectIdentity()` itself

This was a **fail-open configuration default**, not merely a documentation issue.

### 1.2 Execution paths reviewed

| Path | Entry point | Old production behavior |
|---|---|---|
| Migration runner | `run()` in `migrate.ts` | production allowed when `PRODUCTION_PROJECT_REF` unset |
| Remote audit | `runRemoteMigrationAudit()` | same |
| 005 preflight | `runReadOnlyPreflight005()` | same |
| Baseline plan | `runBaselineRepairCli()` + `--plan-baseline-repair` | only `NODE_ENV` checked; printed production as target |
| Baseline execute | `runBaselineRepairCli()` + `--execute` | hardcoded production target |
| Library execute | `executeBaselineRepair()` | hardcoded production target |
| DB resolver | `resolveDatabaseConfig()` | production only denied when listed in `PRODUCTION_PROJECT_REF` |
| App URL guard | `validateAndExtractSupabaseUrl()` | non-production denied production only if listed in `PRODUCTION_PROJECT_REF` |
| Seed / clean-slate / tests | `assertSafeExecutionEnvironment()` | same list-dependent gap |

### 1.3 Bypass review

- Alternate CLI flags: `--authorized`, `ALLOW_TEST_MUTATIONS`, and arbitrary argv
  values are not consulted by `assertSafeExecutionEnvironment()`. Only
  `TEST_EXECUTION_AUTHORIZED=true` satisfies authorization. Baseline repair adds a
  second independent gate, `BASELINE_REPAIR_AUTHORIZED=true`, plus `--execute`.
- Environment overrides: `loadBackendEnv()` uses `dotenv.config()`, so shell
  variables take precedence over `backend/.env`. This is now safe for the
  production identity because the guard evaluates the **final values** and a
  hardcoded production identity cannot be reclassified by any variable.
- Fallbacks: `resolveDatabaseConfig()` deliberately has no Direct Connection
  fallback; a missing host fails closed. `resolveBaselineRepairProjectRef()` now
  has no default and no fallback to `APPROVED_TEST_PROJECT_REF`.
- TLS: `resolvePgSslOptions()` rejects `DB_SSL_INSECURE_ALLOW_UNVERIFIED=true`,
  `ssl: false`, and `rejectUnauthorized: false`. No change was made.
- JWT claims: baseline repair already checked `ref` claims. The general
  destructive/test guard now also rejects a `SUPABASE_SERVICE_ROLE_KEY`,
  `SUPABASE_ANON_KEY`, or `SUPABASE_SECRET_KEY` whose `ref` claim differs from
  `SUPABASE_URL`.

### 1.4 Commands prohibited against production

Never run any of the following with production configuration:

```text
npm run migrate
npm run migrate -- --audit-remote
npm run migrate -- --preflight-005
npm run migrate -- --repair-baseline
npm run migrate -- --repair-baseline --execute
npm run migrate -- --plan-baseline-repair
npm run clean-slate
npm run seed
npm run test
npm run test:scheduler
npm run test:scheduler:offline
npm run test:e2e
npm run test:uat
npm run test:browser
npm run test:concurrency
npm run test:api-concurrency
npm run test:migration
npm run test:outbox
npm run test:outbox:offline
npm run test:idempotency:live
npm run test:isolation
npm run test:database-config
npm run test:cors
npm run test:baseline-repair:offline
```

Also prohibited against production:

- running `001_initial_schema.sql` … `005_notification_creation_idempotency.sql`
  in the Supabase SQL editor;
- `CREATE TABLE`, `ALTER TABLE`, `DROP`, `TRUNCATE`, `INSERT`, `UPDATE`, `DELETE`
  against production;
- creating or modifying `public.schema_migrations`;
- Supabase CLI `db push`, `db reset`, `migration up`, or any equivalent;
- concurrency, locking, scheduler, notification stress, or mutation suites.

Offline-only exception: `npm run test:production-protection:offline` makes zero
connections and is safe everywhere.

### 1.5 Protection now established in source

`backend/src/utils/environmentGuard.ts` now contains:

```ts
export const KNOWN_PRODUCTION_PROJECT_REFS: readonly string[] = ['zadepztpubocvhjivlvj'];
```

`getProductionProjectRefs()` returns the union of that hardcoded list and any
configured `PRODUCTION_PROJECT_REF`. Every guard uses that union. Consequences:

- Production is rejected even when `PRODUCTION_PROJECT_REF` is unset.
- Production is rejected even when named by `APPROVED_TEST_PROJECT_REF`,
  `SUPABASE_PROJECT_REF`, `BASELINE_REPAIR_PROJECT_REF`, `SUPABASE_URL`,
  `DATABASE_URL`, `DB_HOST`, `DB_USER`, or a JWT `ref` claim.
- `NODE_ENV=development` cannot reclassify production.
- Application runtime in `NODE_ENV=production` still accepts the production URL
  when `PRODUCTION_PROJECT_REF` explicitly matches, so production service is not
  broken.

---

## 2. Staging setup instructions

Do not automate project creation or credential entry from this repository.

1. In the Supabase dashboard, create a **new, separate** project for staging.
   Do not clone the production project's credentials.
2. Record the staging project reference (`<staging-ref>`), API keys, and Session
   Pooler connection string.
3. Give staging its own `backend/.env` in a separate checkout, worktree, CI
   environment, or secret store. Never share the production `.env`.
4. Populate it using `backend/.env.example` as the template:
   - `SUPABASE_URL=https://<staging-ref>.supabase.co`
   - `SUPABASE_PROJECT_REF=<staging-ref>`
   - `APPROVED_TEST_PROJECT_REF=<staging-ref>`
   - `BASELINE_REPAIR_PROJECT_REF=<staging-ref>`
   - `PRODUCTION_PROJECT_REF=zadepztpubocvhjivlvj` (denylist, not a target)
   - staging-only `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
     `SUPABASE_SECRET_KEY`
   - `DATABASE_URL=postgresql://postgres.<staging-ref>:<encoded-password>@aws-<region>.pooler.supabase.com:5432/postgres`
     or discrete `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_NAME` / `DB_PASSWORD`
   - `DB_SSL_CA=certs/prod-ca-2021.crt` (Supabase's shared CA also covers staging)
   - `TEST_EXECUTION_AUTHORIZED=false` and `BASELINE_REPAIR_AUTHORIZED=false`
     until a gate explicitly authorizes an operation.
5. Keep `NODE_ENV=development` for staging. Do not set `NODE_ENV=production`.
6. Verify the staging file contains no production API key, no production database
   password, and no production project ref except `PRODUCTION_PROJECT_REF`.

`loadBackendEnv()` always reads `backend/.env`, so a separate checkout or CI
environment is the safest separation mechanism. If the same checkout is used,
swap the whole file atomically, never merge values line by line.

---

## 3. Environment-variable separation matrix

| Variable | Production | Staging | Guard rule |
|---|---|---|---|
| `NODE_ENV` | `production` | `development` | `production` blocks all destructive/test paths |
| `SUPABASE_URL` | `https://zadepztpubocvhjivlvj.supabase.co` | `https://<staging-ref>.supabase.co` | must match staging ref exactly |
| `SUPABASE_PROJECT_REF` | production ref (optional) | staging ref | if set, must equal target |
| `APPROVED_TEST_PROJECT_REF` | unset | staging ref | must equal `BASELINE_REPAIR_PROJECT_REF` and URL |
| `BASELINE_REPAIR_PROJECT_REF` | unset | staging ref | required for baseline repair; no default |
| `PRODUCTION_PROJECT_REF` | production ref | production ref (denylist) | unioned with hardcoded production list |
| `SUPABASE_ANON_KEY` | production anon key | staging anon key | JWT `ref` must equal URL project |
| `SUPABASE_SERVICE_ROLE_KEY` | production service key | staging service key | JWT `ref` must equal URL project |
| `SUPABASE_SECRET_KEY` | production secret | staging secret | JWT `ref` must equal URL project |
| `DATABASE_URL` | production Session Pooler URL | staging Session Pooler URL | host/user must match staging ref |
| `DB_HOST` | production pooler host | staging pooler host | host must not contain production ref |
| `DB_USER` | `postgres.<prod-ref>` | `postgres.<staging-ref>` | project-qualified user must match staging ref |
| `DB_NAME` | `postgres` | `postgres` | database name checked as `postgres` by preflight |
| `DB_PASSWORD` | production DB password | staging DB password | required when no URL |
| `DB_SSL_CA` | CA path if used | same CA path | TLS verification mandatory |
| `TEST_EXECUTION_AUTHORIZED` | `false` | `false` by default; `true` per gate | exact string `true` required |
| `BASELINE_REPAIR_AUTHORIZED` | `false` | `false` by default; `true` per gate | exact string `true` required |
| `ALLOW_LOCAL_SUPABASE` | must not be set | only for local emulator | local URLs rejected in production |
| `ALLOW_TEST_MUTATIONS` | ignored | ignored | cannot authorize anything |
| `SMTP_*`, `WHATSAPP_*`, `SMS_*`, `VAPID_*` | production gateways | staging sandbox/test gateways | use separate credentials |
| `PORT`, `FRONTEND_URL`, `ALLOWED_ORIGINS`, `TRUST_PROXY` | production values | staging values | no database effect |

Consistency invariant enforced by `assertBaselineRepairProjectIdentity()`:

```text
BASELINE_REPAIR_PROJECT_REF
  === APPROVED_TEST_PROJECT_REF
  === SUPABASE_PROJECT_REF (if set)
  === project ref in SUPABASE_URL
  === project ref in DATABASE_URL / DB_HOST / DB_USER
  === JWT ref in API keys (if present)
  NOT IN PRODUCTION_PROJECT_REF
  NOT IN KNOWN_PRODUCTION_PROJECT_REFS
```

Process-environment overrides cannot bypass this: the guard inspects the final
resolved values, and production values fail regardless of their source.

---

## 4. Code changes applied (local only, no production deployment)

| File | Change |
|---|---|
| `backend/src/utils/environmentGuard.ts` | Added `KNOWN_PRODUCTION_PROJECT_REFS` (`zadepztpubocvhjivlvj`), `normalizeProjectRef()`, `getProductionProjectRefs()`, `isKnownProductionProjectRef()`, `extractJwtProjectRef()`. Union of hardcoded + configured production refs now drives every rejection. Added JWT `ref` consistency check to `assertSafeExecutionEnvironment()`. |
| `backend/src/config/database.ts` | `resolveApprovedProjectRef()` and `validateTarget()` now use `getProductionProjectRefs()`, so a hardcoded production target is rejected even if `PRODUCTION_PROJECT_REF` is unset. |
| `backend/src/scripts/baselineRepair.ts` | Removed the hardcoded production repair target. Added `resolveBaselineRepairProjectRef()` requiring explicit `BASELINE_REPAIR_PROJECT_REF`, rejecting malformed values and any production identity. Identity check, DB resolver, SQL plan, and preflight report all use it. `--plan-baseline-repair` now fails closed unless a staging target is configured. |
| `backend/package.json` | Added `test:production-protection:offline`. |
| `backend/.env.example` | No longer designates production as `APPROVED_TEST_PROJECT_REF`. Added `BASELINE_REPAIR_PROJECT_REF`, `BASELINE_REPAIR_AUTHORIZED`, explicit `PRODUCTION_PROJECT_REF`, and staging placeholders. |
| `backend/src/scripts/test-production-protection-offline.ts` | New zero-connection suite covering every execution path. |
| `backend/src/scripts/test-baseline-repair-offline.ts` | Fixtures moved to a synthetic staging identity; added explicit known-production and missing-staging-target rejection cases. |
| `backend/src/scripts/test-cors-security.ts` | No longer treats production as an approved test target; added a known-production rejection case; clears real API keys during the isolation section. |
| `backend/src/scripts/test-migration-safety.ts` | Fallback fixture ref is staging, never production. |
| `backend/src/scripts/test-notification-idempotency-live.ts` | Removed the production fallback project ref; empty value now fails closed. |

Migration files 001–005 were **not modified**. Their historical SHA-256 values
remain unchanged:

```text
001 eb2d458479851ad89d883d05b5b4a5268e747777814f0cff49d76fa344a860fd
002 1194d9ba77a14f0ef1901a4543ce3a22815666f9d838f4bc9215c037eeb5099a
003 8ce3c2d69048e48f45f34a25250fe4d93f5d99583681e6123109578b64d951b1
004 239057130ec648118f1aa09665105693d905940400770ba814330c6e841b2323
005 ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0
```

No credentials or secrets were read, printed, or committed. `backend/.env` was
not modified.

---

## 5. Baseline-repair portability to staging

Assumptions tied to the old production project:

1. **Hardcoded project ref** — removed; now `BASELINE_REPAIR_PROJECT_REF`.
2. **Database name** — preflight requires `current_database() = 'postgres'`.
   Supabase staging defaults to `postgres`.
3. **Full production-shaped catalog** — preflight requires 17 tables, 223 columns,
   85 constraints, 51 indexes, 12 triggers, 5 functions/grants, 12 policies, the
   `uuid-ossp` and `pgcrypto` extensions, and the private `prescriptions` storage
   bucket. A freshly created empty staging project will **fail preflight**; that
   is correct. Baseline repair only records already-applied 001–005 in
   `schema_migrations`; it never re-runs DDL. For an empty staging project, use
   the migration runner instead (Section 6, Gate 8).
4. **Advisory lock keys** — fixed pair `(472026, 1)`, portable across projects.
5. **Pooler hostname** — `aws-*.pooler.supabase.com` and
   `db.<ref>.supabase.co` are both supported if the username matches the staging
   ref.
6. **TLS CA** — Supabase's shared `prod-ca-2021.crt` is valid for staging too.
   The file is gitignored and must exist locally.
7. **Checksums** — immutable; staging must use the same committed 001–005 files
   and exact historical SHA-256 values.

Safety checks were strengthened, not weakened: the production identity is now
rejected unconditionally, and the repair target cannot be inherited from
`APPROVED_TEST_PROJECT_REF`.

---

## 6. Staging-only execution plan with authorization gates

No step below was executed in this phase.

| Gate | Action | Required authorization | Expected result |
|---|---|---|---|
| G0 | Human creates a separate Supabase staging project | dashboard access | staging ref + credentials exist |
| G1 | Human writes a separate staging `backend/.env` | none | no production secrets present |
| G2 | Run `npm run test:production-protection:offline` | none (offline) | 23/23 pass, zero queries |
| G3 | Run `npx tsc --noEmit` | none | clean |
| G4 | Written approval to perform read-only staging inspection | named approver | approval recorded |
| G5 | `TEST_EXECUTION_AUTHORIZED=true` + `APPROVED_TEST_PROJECT_REF=<staging-ref>` and run `npm run migrate -- --audit-remote` | G4 | read-only audit of staging only |
| G6 | For an existing production-shaped staging DB only: `npm run migrate -- --plan-baseline-repair` | `BASELINE_REPAIR_PROJECT_REF=<staging-ref>` | SQL plan printed; no connection |
| G7 | Written approval for ledger write on staging | named approver | approval recorded |
| G8 | `TEST_EXECUTION_AUTHORIZED=true` + `BASELINE_REPAIR_AUTHORIZED=true` + `--repair-baseline --execute` | G7 | ledger repair on staging only |
| G9 | Post-repair read-only verification (`--audit-remote`) | G4 | checksums match |
| G10 | For an empty staging DB: `TEST_EXECUTION_AUTHORIZED=true` and `npm run migrate` | G4 + separate migration approval | 001–005 applied to staging only |

Stop immediately if any command reports `[CRITICAL DATABASE GUARD REJECTION]` or
`[BASELINE PROJECT IDENTITY REJECTION]`. That means the target is production or
the staging identity is inconsistent; do not weaken the guard.

---

## 7. Test evidence

Commands actually run (offline, zero database connections):

```text
npx tsc --noEmit
  -> exit 0

npm run test:production-protection:offline
  -> PASSED=23, FAILED=0

npm run test:baseline-repair:offline
  -> PASSED=16, FAILED=0
```

`test:production-protection:offline` proves rejection on:

1. `validateAndExtractSupabaseUrl` under `migration_test`, with
   `PRODUCTION_PROJECT_REF` unset and with it matching.
2. `validateAndExtractSupabaseUrl` under `application` in development, and in
   production without an explicit `PRODUCTION_PROJECT_REF`.
3. Legitimate production application runtime still accepted (no outage).
4. `assertSafeExecutionEnvironment` with every flag/allowlist set.
5. `resolveDatabaseConfig` via `DATABASE_URL`, `DB_HOST`, and `DB_USER`.
6. `resolveBaselineRepairProjectRef`, `assertBaselineRepairProjectIdentity`,
   `buildBaselineRepairSqlPlan`, and `executeBaselineRepair` (zero SQL issued).
7. CLI `--plan-baseline-repair` and `--repair-baseline --execute`.
8. Migration runner `run()`, `runRemoteMigrationAudit()`, and
   `runReadOnlyPreflight005()`.
9. Missing `BASELINE_REPAIR_PROJECT_REF`, including no fallback to a production
   `APPROVED_TEST_PROJECT_REF`.
10. A production JWT `ref` claim alongside a staging URL.

Not run:

- `test:cors` (starts a local HTTP server; superseded here by the dedicated
  offline suite for the guard assertions).
- Live Supabase suites (require staging credentials and would connect to a DB).
- `npm run test:migration:offline` with the current `backend/.env`: that file
  still names a production test ref and does not set
  `BASELINE_REPAIR_PROJECT_REF`. The hardened guard now fails closed at startup.
  This is the intended behavior; reconfigure staging before running it.

---

## 8. Residual risks and limitations

- No production catalog was inspected; this report makes no claim about the
  current production schema or ledger state.
- The protection is application-layer. A person with repository write access can
  edit `KNOWN_PRODUCTION_PROJECT_REFS` or remove a guard; that is a code-review
  control, not something this change can prevent.
- JWT signatures are not verified locally; only the unverified `ref` claim is
  compared with the URL project. Supabase validates signatures server-side.
- Process environment values still take precedence over `backend/.env` by
  `dotenv` design; safety comes from evaluating final values, not from preventing
  overrides.
- `loadBackendEnv()` loads once per process. Changing `.env` in a running process
  requires a restart.
- The staging project, credentials, branch protection, and CI secret scoping
  remain human/operations tasks.
