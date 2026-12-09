import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  resolveDatabaseConfig,
  resolvePgSslOptions,
  buildPgClientOptions,
  createPostgresClient,
  ValidatedDatabaseConfig,
} from '../config/database';
import { BACKEND_ENV_FILE, BACKEND_ROOT, loadBackendEnv } from '../config/loadEnv';

/**
 * Offline regression tests for MediTrack's canonical PostgreSQL connection
 * configuration. No network access, no database credentials and no live
 * PostgreSQL connections are used.
 */

const APPROVED_REF = 'abcdefghijklmnopqrst';
const POOLER_HOST = 'aws-1-ap-southeast-2.pooler.supabase.com';
const POOLER_USER = `postgres.${APPROVED_REF}`;

const MANAGED_ENV_KEYS = [
  'DATABASE_URL',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_NAME',
  'DB_PASSWORD',
  'DB_SSL_CA',
  'DB_SSL_INSECURE_ALLOW_UNVERIFIED',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGDATABASE',
  'PGPASSWORD',
  'SUPABASE_DB_PASSWORD',
  'SUPABASE_URL',
  'APPROVED_TEST_PROJECT_REF',
  'PRODUCTION_PROJECT_REF',
];

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed++;
    console.log(`[PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`[FAIL] ${name} -> ${err?.message || String(err)}`);
  }
}

function assert(condition: any, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertThrows(fn: () => void, fragment: string, name: string): Error {
  try {
    fn();
  } catch (err: any) {
    const message = err?.message || String(err);
    assert(message.includes(fragment), `${name}: expected "${fragment}" in "${message}"`);
    return err;
  }
  throw new Error(`${name}: expected an error containing "${fragment}" but no error was thrown`);
}

/** Runs `fn` with only the supplied DB-related environment variables set. */
function withEnv(overrides: Record<string, string>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of MANAGED_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  Object.assign(process.env, overrides);
  try {
    fn();
  } finally {
    for (const key of MANAGED_ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function baseResolverOptions(extra: Record<string, any> = {}) {
  return { approvedProjectRef: APPROVED_REF, ...extra } as any;
}

function poolerUrl(password: string, user = POOLER_USER, port = 5432, database = 'postgres'): string {
  return `postgresql://${user}:${password}@${POOLER_HOST}:${port}/${database}`;
}

function expectConfig(extra: Record<string, any> = {}, env: Record<string, string> = {}): ValidatedDatabaseConfig {
  let config: ValidatedDatabaseConfig | null = null;
  withEnv(env, () => {
    config = resolveDatabaseConfig(baseResolverOptions(extra));
  });
  if (!config) throw new Error('configuration was not resolved');
  return config;
}

// ---------------------------------------------------------------------------
// Test fixture: synthetic, self-signed CA certificate (public material only).
// ---------------------------------------------------------------------------
const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDGzCCAgOgAwIBAgIUOtp20rGKCP+dPwyLI1YEIqw5mRswDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRTWVkaVRyYWNrIFRlc3QgQ0EwIBcNMjYxMjA5MTE0MjQz
WhgPMjEyNjExMTUxMTQyNDNaMBwxGjAYBgNVBAMMEU1lZGlUcmFjayBUZXN0IENB
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAihjyR3Jx0qKn67nccgSv
VqiJ2jAg0CICXYG1uHKZb4TlvppSVgV8U+jBO26eq2DTwuWwkiXsb8D0406IV5SQ
cOYMlKAvwhmHFC8jjcvMSC2zEoI/1609E7w+K/OU4LvbolOQgc0NrH1+3OJVK2CU
hbYDF4GS5MuYYqBzuIXAGhIxcqYI62Vt4RUAXqI4ePc0iWxgKIl7emrRNl4Vq2N0
EkpQx+jzy1l/pkzZIhQZ5/icMlEqllCFUo+EfDBH40tu1qqdPiPQ3lkAUJQvNbqt
2bS2L/1I9ga3IkL/nh8JM5rzCHa2HRGcLZQ9dtn/Ofx2zPgTkVcy9Dfd0N3f3UZm
cwIDAQABo1MwUTAdBgNVHQ4EFgQUPui8HjIICreGR4frFQBDbUIMMP0wHwYDVR0j
BBgwFoAUPui8HjIICreGR4frFQBDbUIMMP0wDwYDVR0TAQH/BAUwAwEB/zANBgkq
hkiG9w0BAQsFAAOCAQEAbMMR361QUHkpAZrueIsHnyM4KvIp9HmdagLD2Mzb/XT9
398Fyd3jDt5VNq9gCPvfE2kD7BmzUJ5gSv2aupa2r3PSgxvZhQ4D9E/vcvEmwzFs
fz21JXhkWJe7JY6u5lperoMNzJHY1fg2pDhOaor+uVJjhvzTzEzWzACmWIwvpu0e
rTtSH4Vi2rcbCeMyLFwOPvgz+gO/0aJPJvRNMusNWUa05FNlKexDH4AnAH3vDsH0
2v0mGcw4oA8y1Qxpz6YMwmXECItadEX/nMhZC7acYMN6URNcWpxQ+9c02seo2Gmo
fpo/gaAXH40cABVJjo1Vv/ygZvQo2Sy3QmVf54me2A==
-----END CERTIFICATE-----`;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meditrack-db-config-'));
const validCaPath = path.join(tempDir, 'test-ca.crt');
const invalidPemPath = path.join(tempDir, 'not-a-cert.pem');
fs.writeFileSync(validCaPath, TEST_CA_PEM, 'utf-8');
fs.writeFileSync(invalidPemPath, 'this is not a certificate', 'utf-8');

console.log('--- MediTrack PostgreSQL Connection Configuration Regression Tests ---');

// 1. Session Pooler hostname is selected from DATABASE_URL
check('DB config 1: Session Pooler hostname is selected from DATABASE_URL', () => {
  const config = expectConfig({ connectionString: poolerUrl('test-password') });
  assert(config.host === POOLER_HOST, `unexpected host: ${config.host}`);
  assert(config.source === 'connection_string', `unexpected source: ${config.source}`);
});

// 2. Session Pooler port is selected (default 5432 and explicit override)
check('DB config 2: Session Pooler port defaults to 5432 and honours explicit ports', () => {
  const defaultPort = expectConfig({ connectionString: poolerUrl('test-password') });
  assert(defaultPort.port === 5432, `unexpected default port: ${defaultPort.port}`);
  const customPort = expectConfig({ connectionString: poolerUrl('test-password', POOLER_USER, 6543) });
  assert(customPort.port === 6543, `unexpected custom port: ${customPort.port}`);
});

// 3. Database name is selected
check('DB config 3: Database name is selected from DATABASE_URL', () => {
  const config = expectConfig({ connectionString: poolerUrl('test-password', POOLER_USER, 5432, 'meditrack') });
  assert(config.database === 'meditrack', `unexpected database: ${config.database}`);
});

// 4. Session Pooler username is preserved exactly
check('DB config 4: Project-qualified Session Pooler username is preserved', () => {
  const config = expectConfig({ connectionString: poolerUrl('test-password') });
  assert(config.user === POOLER_USER, `unexpected user: ${config.user}`);
  assert(config.sanitizedTarget.startsWith(`${POOLER_USER}@${POOLER_HOST}:5432/`), config.sanitizedTarget);
});

// 5. DATABASE_URL takes precedence over conflicting DB_* values
check('DB config 5: DATABASE_URL takes precedence over conflicting DB_* variables', () => {
  const config = expectConfig(
    { connectionString: poolerUrl('url-password') },
    {
      DATABASE_URL: poolerUrl('url-password'),
      DB_HOST: `db.${APPROVED_REF}.supabase.co`,
      DB_USER: 'postgres',
      DB_PASSWORD: 'stale-password',
    }
  );
  assert(config.host === POOLER_HOST, `DATABASE_URL did not win: ${config.host}`);
  assert(config.user === POOLER_USER, `username not preserved: ${config.user}`);
  assert(config.password === 'url-password', 'DATABASE_URL password was not used');
});

check('DB config 5b: Explicit programmatic options take precedence over DATABASE_URL', () => {
  const config = expectConfig(
    { host: 'aws-0-eu-west-1.pooler.supabase.com', user: POOLER_USER, password: 'explicit-password' },
    { DATABASE_URL: poolerUrl('url-password') }
  );
  assert(config.host === 'aws-0-eu-west-1.pooler.supabase.com', `explicit host did not win: ${config.host}`);
  assert(config.password === 'explicit-password', 'explicit password was not used');
});

// 6. Percent-encoded special characters in credentials
check('DB config 6: Percent-encoded @ # / : % are decoded correctly', () => {
  const encodedPassword = 'p%40ss%23w%2Frd%3A100%25';
  const config = expectConfig({ connectionString: poolerUrl(encodedPassword) });
  assert(
    config.password === 'p@ss#w/rd:100%',
    'percent-encoded password was not decoded to the expected value'
  );
  const encodedUser = `postgres.${APPROVED_REF}`;
  const encodedUserUrl = `postgresql://${encodedUser}:p%40ss@${POOLER_HOST}:5432/postgres`;
  const userConfig = expectConfig({ connectionString: encodedUserUrl });
  assert(userConfig.user === encodedUser, `encoded username mismatch: ${userConfig.user}`);
});

check('DB config 6b: Malformed percent-encoding produces a safe error', () => {
  const err = assertThrows(
    () => expectConfig({ connectionString: poolerUrl('bad%zzpass') }),
    'invalid percent-encoding',
    'malformed encoding'
  );
  assert(!err.message.includes('bad%zzpass'), 'error leaked the password');
});

// 7. Missing password produces a safe error
check('DB config 7: Missing password produces a safe [CONFIGURATION REQUIRED] error', () => {
  const urlWithoutPassword = `postgresql://${POOLER_USER}@${POOLER_HOST}:5432/postgres`;
  const err = assertThrows(
    () => expectConfig({ connectionString: urlWithoutPassword }),
    '[CONFIGURATION REQUIRED]',
    'missing URL password'
  );
  assert(!err.message.includes('undefined'), 'error leaked "undefined"');

  const discreteErr = assertThrows(
    () =>
      expectConfig(
        {},
        { DB_HOST: POOLER_HOST, DB_USER: POOLER_USER, DB_SSL_CA: '' }
      ),
    '[CONFIGURATION REQUIRED]',
    'missing DB_PASSWORD'
  );
  assert(!discreteErr.message.includes('undefined'), 'error leaked "undefined"');
});

// 8. Missing hostname produces a safe error (and no Direct Connection fallback)
check('DB config 8: Missing hostname fails closed without a Direct Connection fallback', () => {
  const err = assertThrows(
    () => expectConfig({ user: POOLER_USER, password: 'test-password' }),
    'host is not configured',
    'missing host'
  );
  assert(!err.message.includes('.supabase.co'), `error implies a fallback host: ${err.message}`);
});

// 9. Missing certificate produces a safe error
check('DB config 9: Missing CA certificate produces a safe error', () => {
  const err = assertThrows(
    () => expectConfig({ connectionString: poolerUrl('test-password'), caPath: 'certs/does-not-exist.crt' }),
    'DB_SSL_CA',
    'missing certificate'
  );
  assert(!err.message.includes('test-password'), 'error leaked the password');
});

// 10. Invalid certificate path / contents produce safe errors
check('DB config 10: Invalid certificate contents are rejected', () => {
  assertThrows(
    () => expectConfig({ connectionString: poolerUrl('test-password'), caPath: invalidPemPath }),
    'PEM certificate',
    'invalid PEM'
  );
});

// 11. Valid CA certificate is resolved and passed to pg.Client
check('DB config 11: Valid CA certificate is loaded and passed to the PostgreSQL client', () => {
  const config = expectConfig({ connectionString: poolerUrl('test-password'), caPath: validCaPath });
  assert(config.ssl.rejectUnauthorized === true, 'TLS verification is not enabled');
  assert(typeof config.ssl.ca === 'string' && config.ssl.ca.includes('BEGIN CERTIFICATE'), 'CA was not loaded');
  assert(config.caPath === path.normalize(validCaPath), `unexpected CA path: ${config.caPath}`);

  const clientOptions = buildPgClientOptions(config);
  assert(clientOptions.ssl === config.ssl, 'client options do not carry the validated TLS options');
  assert(clientOptions.ssl.ca === config.ssl.ca, 'client options do not carry the CA certificate');
  assert(clientOptions.host === POOLER_HOST && clientOptions.user === POOLER_USER, 'client options target mismatch');

  const client = createPostgresClient(config);
  assert(Boolean(client), 'client was not created');
});

check('DB config 11b: Relative CA paths resolve against backend/, not the process cwd', () => {
  const relativePath = path.relative(BACKEND_ROOT, validCaPath);
  const config = expectConfig({ connectionString: poolerUrl('test-password'), caPath: relativePath });
  assert(config.caPath === path.normalize(validCaPath), `relative CA path resolved to: ${config.caPath}`);
  assert(config.ssl.ca === TEST_CA_PEM, 'CA contents do not match the fixture');
});

// 12. TLS verification cannot be silently disabled
check('DB config 12: TLS certificate verification cannot be disabled', () => {
  assertThrows(
    () => expectConfig({ connectionString: poolerUrl('test-password'), ssl: false }),
    '[SECURITY REJECTION]',
    'ssl: false'
  );
  assertThrows(
    () =>
      expectConfig({
        connectionString: poolerUrl('test-password'),
        ssl: { rejectUnauthorized: false },
      }),
    '[SECURITY REJECTION]',
    'rejectUnauthorized: false'
  );
  assertThrows(
    () => {
      withEnv({ DB_SSL_INSECURE_ALLOW_UNVERIFIED: 'true' }, () => resolvePgSslOptions());
    },
    '[SECURITY REJECTION]',
    'insecure env flag'
  );

  const defaultConfig = expectConfig({ connectionString: poolerUrl('test-password') });
  assert(defaultConfig.ssl.rejectUnauthorized === true, 'default TLS verification is not enabled');
});

// 13. No silent Direct Connection fallback (including discrete configuration)
check('DB config 13: Configuration never falls back to the Direct Connection hostname', () => {
  const err = assertThrows(
    () => expectConfig({}, { DB_USER: POOLER_USER, DB_PASSWORD: 'test-password' }),
    '[CONFIGURATION REQUIRED]',
    'discrete missing host'
  );
  assert(!err.message.includes(`db.${APPROVED_REF}.supabase.co`), 'error references the Direct Connection hostname');
});

// 14. Environment loading is independent of the process cwd
check('DB config 14: backend/.env is located regardless of the process cwd', () => {
  const originalCwd = process.cwd();
  try {
    process.chdir(path.resolve(BACKEND_ROOT, '..'));
    const result = loadBackendEnv(true);
    assert(result.path === BACKEND_ENV_FILE, `unexpected env path: ${result.path}`);
    assert(BACKEND_ENV_FILE === path.join(BACKEND_ROOT, '.env'), 'BACKEND_ENV_FILE is not backend/.env');
    assert(result.loaded === true, 'backend/.env could not be loaded');
  } finally {
    process.chdir(originalCwd);
  }
});

// 15. Migration audit and live idempotency tests share the same configuration
check('DB config 15: Migration audit and live idempotency tests use the same resolver/client', () => {
  const migrateSource = fs.readFileSync(path.join(__dirname, 'migrate.ts'), 'utf-8');
  const liveSource = fs.readFileSync(path.join(__dirname, 'test-notification-idempotency-live.ts'), 'utf-8');

  assert(migrateSource.includes('resolveDatabaseConfig'), 'migrate.ts does not use resolveDatabaseConfig');
  assert(migrateSource.includes('createPostgresClient'), 'migrate.ts does not use createPostgresClient');
  assert(!migrateSource.includes('new Client({'), 'migrate.ts still constructs pg.Client directly');
  assert(liveSource.includes('deriveAndValidateDatabaseTarget'), 'live test does not use the shared resolver');
  assert(liveSource.includes('createPostgresClient'), 'live test does not use the shared client factory');
  assert(!liveSource.includes('ssl: dbConfig.ssl'), 'live test still assembles connection options ad hoc');
});

// Account for the password never being enumerable (prevents accidental logging)
check('DB config 16: Resolved configuration hides the password from JSON/log serialization', () => {
  const config = expectConfig({ connectionString: poolerUrl('super-secret-password') });
  const serialized = JSON.stringify(config);
  assert(!serialized.includes('super-secret-password'), 'password is enumerable in the resolved config');
  assert(config.password === 'super-secret-password', 'password is not usable by pg');
});

console.log(`\nResults: ${passed} passed, ${failed} failed, ${passed + failed} total.`);
if (failed > 0) {
  process.exit(1);
}
