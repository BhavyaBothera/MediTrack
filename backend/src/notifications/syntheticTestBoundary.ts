import crypto from 'crypto';
import { isProduction } from '../utils/environmentGuard';
import { DeliveryResult, NotificationPayload, NotificationProvider } from './provider.interface';

const TRUSTED_SYNTHETIC_CAPABILITY_SYMBOL = Symbol('MediTrack.TrustedSyntheticCapability');

export interface TrustedSyntheticTestCapability {
  readonly [TRUSTED_SYNTHETIC_CAPABILITY_SYMBOL]: true;
  readonly suiteName: string;
  readonly issuedAt: string;
}

export interface TrustedSyntheticOutboxFlags {
  isSynthetic: true;
  isTestMode: true;
  synthetic_source: 'internal_test_capability';
  synthetic_suite: string;
  synthetic_notification_id: string;
  synthetic_hmac: string;
}

export interface RealProviderTripwireViolation {
  channel: string;
  recipientAddress?: string;
  timestamp: string;
  stack?: string;
}

let activeTripwireSuite: string | null = null;
let tripwireViolations: RealProviderTripwireViolation[] = [];

const FORBIDDEN_SYNTHETIC_KEYS_LOWER = new Set([
  'issynthetic',
  'is_synthetic',
  'istestmode',
  'is_test_mode',
  'syntheticfixture',
  'synthetic_fixture',
  'synthetic_source',
  'syntheticsource',
  'synthetic_hmac',
  'synthetichmac',
  'synthetic_suite',
  'syntheticsuite',
  'synthetic_notification_id',
  'syntheticcapability',
  'trustedsyntheticcapability',
  'duplicateattempt',
]);

export class UntrustedSyntheticControlError extends Error {
  public readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'UntrustedSyntheticControlError';
  }
}

function resolveConfiguredSyntheticHmacSecret(): string | null {
  const candidates = [
    process.env.SYNTHETIC_TEST_HMAC_SECRET,
    process.env.SUPABASE_SECRET_KEY,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
  ];
  for (const candidate of candidates) {
    const trimmed = (candidate || '').trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

function getRequiredSyntheticHmacSecret(): string {
  const secret = resolveConfiguredSyntheticHmacSecret();
  if (!secret) {
    throw new Error(
      '[CONFIGURATION ERROR] A stable HMAC secret (SYNTHETIC_TEST_HMAC_SECRET, SUPABASE_SECRET_KEY, or SUPABASE_SERVICE_ROLE_KEY) ' +
      'is required for persisted synthetic metadata verification. Refusing to rely on an ephemeral key.'
    );
  }
  return secret;
}

/**
 * Issues a non-serializable capability for internal test infrastructure to mark
 * synthetic notifications. Unconditionally refused when NODE_ENV=production or when
 * a stable HMAC secret is unavailable.
 */
export function createTrustedSyntheticCapability(suiteName: string): TrustedSyntheticTestCapability {
  if (isProduction()) {
    throw new Error(
      '[CRITICAL SECURITY REJECTION] Synthetic test capabilities cannot be issued when NODE_ENV=production.'
    );
  }
  getRequiredSyntheticHmacSecret();
  const normalizedSuite = (suiteName || '').trim();
  if (!normalizedSuite) {
    throw new Error('[CONFIGURATION REJECTION] Suite name is required to issue a trusted synthetic capability.');
  }

  return Object.freeze({
    [TRUSTED_SYNTHETIC_CAPABILITY_SYMBOL]: true as const,
    suiteName: normalizedSuite,
    issuedAt: new Date().toISOString(),
  });
}

/**
 * Validates that a capability originated from createTrustedSyntheticCapability() in non-production.
 * Plain JSON objects from API requests or callers cannot satisfy the internal Symbol check.
 */
export function isValidTrustedSyntheticCapability(cap: unknown): cap is TrustedSyntheticTestCapability {
  if (isProduction()) {
    return false;
  }
  if (!cap || typeof cap !== 'object') {
    return false;
  }
  const candidate = cap as Partial<TrustedSyntheticTestCapability>;
  return (
    candidate[TRUSTED_SYNTHETIC_CAPABILITY_SYMBOL] === true &&
    typeof candidate.suiteName === 'string' &&
    candidate.suiteName.trim().length > 0
  );
}

/**
 * Computes an internal HMAC authenticating synthetic metadata across enqueue, claim, retry, and recovery.
 */
export function computeSyntheticOutboxHmac(idempotencyKey: string, notificationId: string): string {
  return crypto
    .createHmac('sha256', getRequiredSyntheticHmacSecret())
    .update(`meditrack:synthetic:v1:${notificationId}:${idempotencyKey}`)
    .digest('hex');
}

/**
 * Builds authenticated synthetic outbox metadata flags from a verified internal capability.
 */
export function buildTrustedSyntheticOutboxFlags(
  idempotencyKey: string,
  notificationId: string,
  capability: TrustedSyntheticTestCapability
): TrustedSyntheticOutboxFlags {
  if (!isValidTrustedSyntheticCapability(capability)) {
    throw new Error(
      '[SECURITY REJECTION] Refusing to mark outbox notification as synthetic without a valid internal synthetic capability.'
    );
  }
  if (!idempotencyKey || !notificationId) {
    throw new Error(
      '[CONFIGURATION REJECTION] idempotencyKey and notificationId are required to build synthetic outbox flags.'
    );
  }

  return {
    isSynthetic: true,
    isTestMode: true,
    synthetic_source: 'internal_test_capability',
    synthetic_suite: capability.suiteName,
    synthetic_notification_id: notificationId,
    synthetic_hmac: computeSyntheticOutboxHmac(idempotencyKey, notificationId),
  };
}

/**
 * Verifies whether persisted outbox metadata carries authentic, untampered internal synthetic classification.
 * Fails closed: returns false in production mode, if no stable HMAC secret is configured, or if HMAC is invalid.
 */
export function verifyTrustedSyntheticOutboxMetadata(meta: any, notificationId?: string): boolean {
  if (isProduction()) {
    return false;
  }
  if (!meta || typeof meta !== 'object') {
    return false;
  }
  if (meta.isSynthetic !== true || meta.synthetic_source !== 'internal_test_capability') {
    return false;
  }
  if (
    typeof meta.idempotency_key !== 'string' ||
    !meta.idempotency_key ||
    typeof meta.synthetic_hmac !== 'string' ||
    !meta.synthetic_hmac
  ) {
    return false;
  }

  const boundNotificationId = notificationId || meta.synthetic_notification_id || '';
  if (!boundNotificationId || (notificationId && meta.synthetic_notification_id && notificationId !== meta.synthetic_notification_id)) {
    return false;
  }

  if (!resolveConfiguredSyntheticHmacSecret()) {
    return false;
  }

  const expectedHmac = computeSyntheticOutboxHmac(meta.idempotency_key, boundNotificationId);
  const actualBuf = Buffer.from(meta.synthetic_hmac, 'hex');
  const expectedBuf = Buffer.from(expectedHmac, 'hex');
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Rejects user-supplied request payloads attempting to set synthetic-control fields.
 */
export function assertNoSyntheticControlFields(
  payload: unknown,
  sourceLabel = 'request body',
  options?: { forbidMetadataObject?: boolean }
): void {
  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return;
  }

  const visited = new Set<unknown>();

  function scan(node: unknown, depth: number, currentPath: string): void {
    if (node === null || node === undefined || typeof node !== 'object' || depth > 8) {
      return;
    }
    if (visited.has(node)) {
      return;
    }
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        scan(node[i], depth + 1, `${currentPath}[${i}]`);
      }
      return;
    }

    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const normalized = key.toLowerCase();
      if (options?.forbidMetadataObject && depth === 0 && normalized === 'metadata') {
        throw new UntrustedSyntheticControlError(
          `[UNTRUSTED SYNTHETIC CONTROL REJECTION] Field "${key}" is not allowed in public API ${sourceLabel}.`
        );
      }
      if (FORBIDDEN_SYNTHETIC_KEYS_LOWER.has(normalized)) {
        throw new UntrustedSyntheticControlError(
          `[UNTRUSTED SYNTHETIC CONTROL REJECTION] Synthetic control field "${currentPath ? `${currentPath}.` : ''}${key}" is not permitted in public API ${sourceLabel}.`
        );
      }
      scan(value, depth + 1, currentPath ? `${currentPath}.${key}` : key);
    }
  }

  scan(payload, 0, '');
}

/**
 * Removes any synthetic control keys from plain metadata objects passed on non-synthetic paths.
 */
export function stripSyntheticControlKeys(metadata?: Record<string, any>): Record<string, any> {
  if (!metadata || typeof metadata !== 'object') {
    return {};
  }
  const sanitized: Record<string, any> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!FORBIDDEN_SYNTHETIC_KEYS_LOWER.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Returns true if the provider represents a real external delivery integration rather than in-app or mock/sandbox.
 */
export function isLiveExternalProvider(provider: NotificationProvider): boolean {
  if (provider.channelName === 'in_app') {
    return false;
  }
  return provider.isMockOrSandbox !== true;
}

/**
 * Installs a fail-closed tripwire causing any invocation of live external provider `.send()` to throw.
 */
export function activateRealProviderTripwire(suiteName: string): void {
  activeTripwireSuite = suiteName;
  tripwireViolations = [];
}

/**
 * Deactivates the real external provider tripwire and returns any recorded violations.
 */
export function deactivateRealProviderTripwire(): RealProviderTripwireViolation[] {
  const captured = [...tripwireViolations];
  activeTripwireSuite = null;
  tripwireViolations = [];
  return captured;
}

/**
 * Returns violations observed while the tripwire is currently active.
 */
export function getRealProviderTripwireViolations(): RealProviderTripwireViolation[] {
  return [...tripwireViolations];
}

/**
 * Called by real external provider implementations before attempting external delivery.
 */
export function recordLiveExternalProviderAttempt(channel: string, recipientAddress?: string): void {
  if (!activeTripwireSuite) {
    return;
  }

  const violation: RealProviderTripwireViolation = {
    channel,
    recipientAddress,
    timestamp: new Date().toISOString(),
    stack: new Error().stack,
  };
  tripwireViolations.push(violation);

  throw new Error(
    `[REAL PROVIDER TRIPWIRE VIOLATION] Suite "${activeTripwireSuite}" attempted to invoke live external provider "${channel}" ` +
    `(destination: ${recipientAddress || 'unspecified'}). Real external providers must never be invoked during tests.`
  );
}

export interface SafeMockProvider extends NotificationProvider {
  readonly isMockOrSandbox: true;
  sentPayloads: NotificationPayload[];
  reset(): void;
}

/**
 * Creates a safe in-memory mock external provider for isolated tests without touching live gateways.
 */
export function createSafeMockExternalProvider(
  channelName: 'email' | 'whatsapp' | 'sms' | 'push',
  options?: { isTestModeResult?: boolean; configured?: boolean }
): SafeMockProvider {
  const sentPayloads: NotificationPayload[] = [];
  const configured = options?.configured ?? true;
  const isTestModeResult = options?.isTestModeResult ?? false;

  return {
    channelName,
    isMockOrSandbox: true,
    sentPayloads,
    isConfigured: () => configured,
    reset: () => {
      sentPayloads.length = 0;
    },
    send: async (payload: NotificationPayload): Promise<DeliveryResult> => {
      sentPayloads.push(payload);
      return {
        channel: channelName,
        success: true,
        isTestMode: isTestModeResult,
        recipientAddress: payload.recipientAddress,
        providerResponse: {
          mode: 'mock_test_provider',
          mockDelivered: true,
          channel: channelName,
        },
      };
    },
  };
}

export interface CleanupPatientSuiteParams {
  client: any;
  userIds?: string[];
  notificationIds?: string[];
  deliveryLogIds?: string[];
  relationshipIds?: string[];
  doseIds?: string[];
}

export interface CleanupPatientSuiteResult {
  success: boolean;
  cleanedOperations: number;
  errors: string[];
}

/**
 * Shared deterministic test fixture cleanup across tables and Supabase Auth users.
 * Executes every delete operation, checks for errors, and attributes failures by resource type.
 */
export async function cleanupSyntheticTestResources(
  params: CleanupPatientSuiteParams
): Promise<CleanupPatientSuiteResult> {
  const { client } = params;
  const errors: string[] = [];
  let cleanedOperations = 0;

  async function runDelete(resourceLabel: string, idLabel: string, op: () => Promise<{ error: any }>): Promise<void> {
    try {
      const { error } = await op();
      if (error) {
        errors.push(`[RESOURCE: ${resourceLabel}] Failed deleting ${idLabel}: ${error.message || JSON.stringify(error)}`);
      } else {
        cleanedOperations++;
      }
    } catch (e: any) {
      errors.push(`[RESOURCE: ${resourceLabel}] Exception deleting ${idLabel}: ${e.message}`);
    }
  }

  for (const doseId of params.doseIds || []) {
    await runDelete('overdue_alert_dispatches', doseId, () =>
      client.from('overdue_alert_dispatches').delete().eq('dose_id', doseId)
    );
  }

  for (const logId of params.deliveryLogIds || []) {
    await runDelete('delivery_log', logId, () =>
      client.from('notification_delivery_logs').delete().eq('id', logId)
    );
  }

  for (const notifId of params.notificationIds || []) {
    await runDelete('delivery_log_by_notification', notifId, () =>
      client.from('notification_delivery_logs').delete().eq('notification_id', notifId)
    );
  }

  for (const notifId of params.notificationIds || []) {
    await runDelete('notification', notifId, () =>
      client.from('notifications').delete().eq('id', notifId)
    );
  }

  for (const relId of params.relationshipIds || []) {
    await runDelete('caretaker_permissions', relId, () =>
      client.from('caretaker_permissions').delete().eq('relationship_id', relId)
    );
    await runDelete('patient_caretaker_relationship', relId, () =>
      client.from('patient_caretaker_relationships').delete().eq('id', relId)
    );
  }

  for (const userId of params.userIds || []) {
    if (!userId) continue;
    await runDelete('notification_recipient', userId, () =>
      client.from('notifications').delete().eq('recipient_id', userId)
    );
    await runDelete('notification_patient', userId, () =>
      client.from('notifications').delete().eq('patient_id', userId)
    );
    await runDelete('notification_preferences', userId, () =>
      client.from('notification_preferences').delete().eq('user_id', userId)
    );
    await runDelete('medication_logs', userId, () =>
      client.from('medication_logs').delete().eq('patient_id', userId)
    );
    await runDelete('inventory_transactions', userId, () =>
      client.from('inventory_transactions').delete().eq('patient_id', userId)
    );
    await runDelete('scheduled_doses', userId, () =>
      client.from('scheduled_doses').delete().eq('patient_id', userId)
    );
    await runDelete('medication_schedules', userId, () =>
      client.from('medication_schedules').delete().eq('patient_id', userId)
    );
    await runDelete('medicine_inventory', userId, () =>
      client.from('medicine_inventory').delete().eq('patient_id', userId)
    );
    await runDelete('medicines', userId, () =>
      client.from('medicines').delete().eq('patient_id', userId)
    );
    await runDelete('profile', userId, () =>
      client.from('profiles').delete().eq('id', userId)
    );

    if (client.auth?.admin?.deleteUser) {
      await runDelete('auth_user', userId, () =>
        client.auth.admin.deleteUser(userId)
      );
    }
  }

  return {
    success: errors.length === 0,
    cleanedOperations,
    errors,
  };
}

