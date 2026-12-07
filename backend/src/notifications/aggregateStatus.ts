import { DeliveryResult } from './provider.interface';

/**
 * Explicit aggregate lifecycle semantics for `public.notifications.status`:
 * - `read`: Never downgraded (`status === 'read'` or `is_read === true`).
 * - `queued`: No successful channel yet, but an active or held delivery exists
 *   (`queued`, `processing`, `retry_scheduled`, quiet-hours `held`, or pending log persistence).
 * - `sent`: At least one channel succeeded (`delivered` or `simulated_test_mode`), but one or more
 *   intended channels remain incomplete/missing/failed OR no live external channel succeeded.
 * - `delivered`: All intended channels have completed successfully (`failed === 0`,
 *   `pending/processing/retrying/held/missing === 0`), including at least one live external channel.
 * - `failed`: No successful channel exists and no active delivery remains (`dead_letter`/`failed`
 *   or unqueued failure without any pending retry/processing/held delivery).
 */
export type NotificationAggregateStatus = 'queued' | 'sent' | 'delivered' | 'failed' | 'read';

/**
 * Aggregate external-channel delivery status returned by the API (`external_delivery_status`):
 * - `delivered`: All intended external channels succeeded live without simulation or pending/failed siblings.
 * - `simulated_test_mode`: All intended external channels completed in `simulated_test_mode` (0 live external, 0 pending/failed).
 * - `sent`: At least one external channel succeeded (live or simulated), while one or more intended external
 *   channels remain incomplete (`pending`/`processing`/`retry_scheduled`/`held`/`missing`) or failed, OR mixed live+simulated.
 * - `pending`: No external channel has succeeded yet, while an active/held external delivery (or pending intended log) remains.
 * - `failed`: No external channel succeeded and no active external delivery remains (all intended external channels failed/dead-lettered).
 */
export type ExternalDeliveryAggregateStatus =
  | 'delivered'
  | 'simulated_test_mode'
  | 'sent'
  | 'pending'
  | 'failed';

type ChannelClassification =
  | 'succeeded_live_external'
  | 'succeeded_simulated_external'
  | 'succeeded_in_app'
  | 'waiting_active'
  | 'retrying_active'
  | 'missing_log'
  | 'terminal_failed';

export interface DeliveryLogStatusRow {
  channel: string;
  status: string;
  provider_response?: Record<string, any> | null;
  is_simulated?: boolean;
}

export interface ComputeAggregateStatusInput {
  currentStatus?: string | null;
  isRead?: boolean | null;
  deliveryLogs?: DeliveryLogStatusRow[] | null;
  dispatchResults?: DeliveryResult[] | null;
  intendedChannels?: string[] | null;
}

export interface ReconcileAggregateStatusOptions {
  dispatchResults?: DeliveryResult[];
  intendedChannels?: string[];
}

function collectIntendedChannels(
  logs?: DeliveryLogStatusRow[] | null,
  explicitIntended?: string[] | null
): string[] {
  const seen = new Set<string>();
  for (const ch of explicitIntended || []) {
    if (typeof ch === 'string' && ch.trim()) {
      seen.add(ch.trim());
    }
  }
  for (const log of logs || []) {
    const stored = log?.provider_response?.intended_channels;
    if (Array.isArray(stored)) {
      for (const ch of stored) {
        if (typeof ch === 'string' && ch.trim()) {
          seen.add(ch.trim());
        }
      }
    }
  }
  return Array.from(seen);
}

function classifyDeliveryLog(log: DeliveryLogStatusRow): ChannelClassification {
  const meta = log.provider_response || {};
  const outboxState = meta.outbox_state as string | undefined;
  const isSimulated =
    Boolean(log.is_simulated) ||
    log.status === 'simulated_test_mode' ||
    Boolean(meta.isTestMode || meta.isSynthetic);

  if (log.status === 'delivered' || log.status === 'simulated_test_mode') {
    if (log.channel === 'in_app') {
      return 'succeeded_in_app';
    }
    return isSimulated ? 'succeeded_simulated_external' : 'succeeded_live_external';
  }

  if (log.status === 'failed' || outboxState === 'dead_letter') {
    return 'terminal_failed';
  }

  if (outboxState === 'retry_scheduled') {
    return 'retrying_active';
  }

  // Remaining pending states: queued (including quiet-hours hold) and processing
  return 'waiting_active';
}

function classifyDispatchResult(result: DeliveryResult): ChannelClassification {
  const resp = result.providerResponse || {};
  if (resp.held || (resp.in_progress && !resp.retry_scheduled)) {
    return 'waiting_active';
  }

  if (result.success) {
    if (result.channel === 'in_app') {
      return 'succeeded_in_app';
    }
    return result.isTestMode ? 'succeeded_simulated_external' : 'succeeded_live_external';
  }

  if (resp.retry_scheduled) {
    return 'retrying_active';
  }

  return 'terminal_failed';
}

/**
 * Pure computation of `notifications.status` from parent read state, persisted per-channel
 * `notification_delivery_logs`, immediate in-memory dispatch results, and expected intended channels.
 */
export function computeAggregateNotificationStatus(
  input: ComputeAggregateStatusInput
): NotificationAggregateStatus {
  if (input.currentStatus === 'read' || input.isRead === true) {
    return 'read';
  }

  const byChannel = new Map<string, ChannelClassification>();

  for (const [idx, log] of (input.deliveryLogs || []).entries()) {
    if (!log) continue;
    const channelKey = log.channel || `log_${idx}`;
    byChannel.set(channelKey, classifyDeliveryLog(log));
  }

  // Incorporate immediate dispatch results for any channel missing a persisted log row
  // (for example, unregistered provider, pre-enqueue failure, or early in-progress state).
  for (const res of input.dispatchResults || []) {
    if (!res?.channel) continue;
    if (!byChannel.has(res.channel)) {
      byChannel.set(res.channel, classifyDispatchResult(res));
    }
  }

  // Account for any declared intended channel whose delivery log row is missing.
  // A missing delivery-log row must never silently allow partial channels to report 'delivered'.
  for (const intended of collectIntendedChannels(input.deliveryLogs, input.intendedChannels)) {
    if (!byChannel.has(intended)) {
      byChannel.set(intended, 'missing_log');
    }
  }

  if (byChannel.size === 0) {
    return 'failed';
  }

  let succeededLiveExternalCount = 0;
  let succeededOtherCount = 0;
  let activeDeliveryCount = 0;
  let missingLogCount = 0;
  let terminalFailedCount = 0;

  for (const state of byChannel.values()) {
    switch (state) {
      case 'succeeded_live_external':
        succeededLiveExternalCount++;
        break;
      case 'succeeded_simulated_external':
      case 'succeeded_in_app':
        succeededOtherCount++;
        break;
      case 'waiting_active':
      case 'retrying_active':
        activeDeliveryCount++;
        break;
      case 'missing_log':
        missingLogCount++;
        break;
      case 'terminal_failed':
        terminalFailedCount++;
        break;
    }
  }

  const hasSucceeded = succeededLiveExternalCount + succeededOtherCount > 0;
  const hasIncomplete = activeDeliveryCount + missingLogCount + terminalFailedCount > 0;

  if (hasSucceeded && !hasIncomplete) {
    return succeededLiveExternalCount > 0 ? 'delivered' : 'sent';
  }

  if (hasSucceeded) {
    // At least one channel succeeded, while one or more intended channels remain incomplete or failed.
    return 'sent';
  }

  if (activeDeliveryCount > 0) {
    // No successful channel yet, and at least one active or held delivery remains.
    return 'queued';
  }

  if (missingLogCount > 0 && terminalFailedCount === 0) {
    return 'queued';
  }

  // No successful channel exists and no active delivery remains.
  return 'failed';
}

/**
 * Computes the API's `external_delivery_status` from all external-channel `delivery_logs`
 * (and any intended external channels recorded in metadata) so partial or failed siblings
 * never cause overall external delivery to report 'delivered'.
 */
export function computeExternalDeliveryStatus(
  deliveryLogs?: DeliveryLogStatusRow[] | null,
  explicitIntendedChannels?: string[] | null
): ExternalDeliveryAggregateStatus {
  const byExternalChannel = new Map<string, ChannelClassification>();

  for (const [idx, log] of (deliveryLogs || []).entries()) {
    if (!log) continue;
    if (log.channel === 'in_app') continue;
    const key = log.channel || `external_${idx}`;
    byExternalChannel.set(key, classifyDeliveryLog(log));
  }

  for (const intended of collectIntendedChannels(deliveryLogs, explicitIntendedChannels)) {
    if (intended === 'in_app') continue;
    if (!byExternalChannel.has(intended)) {
      byExternalChannel.set(intended, 'missing_log');
    }
  }

  if (byExternalChannel.size === 0) {
    const anySimulatedInApp = (deliveryLogs || []).some(
      l =>
        l?.status === 'simulated_test_mode' ||
        Boolean(l?.is_simulated || l?.provider_response?.isTestMode || l?.provider_response?.isSynthetic)
    );
    return anySimulatedInApp ? 'simulated_test_mode' : 'pending';
  }

  let liveExternalSucceeded = 0;
  let simulatedExternalSucceeded = 0;
  let activeOrMissingExternal = 0;
  let terminalFailedExternal = 0;

  for (const state of byExternalChannel.values()) {
    switch (state) {
      case 'succeeded_live_external':
        liveExternalSucceeded++;
        break;
      case 'succeeded_simulated_external':
        simulatedExternalSucceeded++;
        break;
      case 'waiting_active':
      case 'retrying_active':
      case 'missing_log':
        activeOrMissingExternal++;
        break;
      case 'terminal_failed':
        terminalFailedExternal++;
        break;
      default:
        break;
    }
  }

  const totalSucceeded = liveExternalSucceeded + simulatedExternalSucceeded;
  const hasIncomplete = activeOrMissingExternal + terminalFailedExternal > 0;

  if (totalSucceeded > 0 && !hasIncomplete) {
    if (simulatedExternalSucceeded === 0) {
      return 'delivered';
    }
    if (liveExternalSucceeded === 0) {
      return 'simulated_test_mode';
    }
    // Mixed live + simulated without failures
    return 'sent';
  }

  if (totalSucceeded > 0) {
    // At least one external channel succeeded, but another intended external channel is still pending, retrying, missing, or failed.
    return 'sent';
  }

  if (activeOrMissingExternal > 0) {
    return 'pending';
  }

  return 'failed';
}

/**
 * Queries current notification read state and all per-channel `notification_delivery_logs`,
 * then reconciles `notifications.status` safely without ever overwriting terminal `read`.
 */
export async function reconcileNotificationAggregateStatus(
  client: any,
  notificationId: string,
  options?: ReconcileAggregateStatusOptions | DeliveryResult[]
): Promise<NotificationAggregateStatus> {
  const normalizedOpts: ReconcileAggregateStatusOptions = Array.isArray(options)
    ? { dispatchResults: options }
    : options || {};

  const { data: notifRow, error: notifErr } = await client
    .from('notifications')
    .select('id, status, is_read')
    .eq('id', notificationId)
    .maybeSingle();

  if (!notifErr && (notifRow?.status === 'read' || notifRow?.is_read === true)) {
    return 'read';
  }

  const { data: logs, error: logsErr } = await client
    .from('notification_delivery_logs')
    .select('channel, status, provider_response')
    .eq('notification_id', notificationId);

  if (logsErr && (!normalizedOpts.dispatchResults || normalizedOpts.dispatchResults.length === 0)) {
    return (notifRow?.status as NotificationAggregateStatus) || 'queued';
  }

  const nextStatus = computeAggregateNotificationStatus({
    currentStatus: notifRow?.status,
    isRead: notifRow?.is_read,
    deliveryLogs: logsErr ? [] : logs || [],
    dispatchResults: normalizedOpts.dispatchResults,
    intendedChannels: normalizedOpts.intendedChannels,
  });

  if (nextStatus === 'read') {
    return 'read';
  }

  if (notifRow && notifRow.status === nextStatus) {
    return nextStatus;
  }

  await client
    .from('notifications')
    .update({ status: nextStatus })
    .eq('id', notificationId)
    .neq('status', 'read');

  return nextStatus;
}
