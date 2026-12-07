import { DeliveryResult } from './provider.interface';

/**
 * Explicit aggregate lifecycle semantics for `public.notifications.status`:
 * - `read`: Terminal recipient-read state (`status === 'read'` or `is_read === true`). Never overwritten.
 * - `delivered`: All targeted/persisted channels succeeded (`failed === 0`, `pending/in_progress/retrying/held === 0`)
 *   and at least one live non-synthetic external channel (`email`, `whatsapp`, `sms`, `push`) succeeded.
 * - `sent`: At least one channel succeeded (`delivered` or `simulated_test_mode`), AND either one or more intended
 *   channels remain pending/in-progress/retrying/held/failed (partial completion), OR no live external channel
 *   succeeded (i.e. `in_app`-only or `simulated_test_mode`-only dispatch).
 * - `queued`: Zero channels have succeeded yet, while at least one channel remains queued, processing, or held
 *   (e.g. quiet hours or concurrent worker in-flight).
 * - `failed`: Zero channels have succeeded, zero channels remain actively queued/processing/held, and all intended
 *   channels failed (terminal `dead_letter`/`failed` or attempt failure awaiting retry without any active channel).
 */
export type NotificationAggregateStatus = 'queued' | 'sent' | 'delivered' | 'failed' | 'read';

type ChannelClassification =
  | 'succeeded_live_external'
  | 'succeeded_other'
  | 'waiting_pending'
  | 'retrying'
  | 'terminal_failed';

export interface DeliveryLogStatusRow {
  channel: string;
  status: string;
  provider_response?: Record<string, any> | null;
}

export interface ComputeAggregateStatusInput {
  currentStatus?: string | null;
  isRead?: boolean | null;
  deliveryLogs?: DeliveryLogStatusRow[] | null;
  dispatchResults?: DeliveryResult[] | null;
}

function classifyDeliveryLog(log: DeliveryLogStatusRow): ChannelClassification {
  const meta = log.provider_response || {};
  const outboxState = meta.outbox_state as string | undefined;
  const isSimulated =
    log.status === 'simulated_test_mode' ||
    Boolean(meta.isTestMode || meta.isSynthetic);

  if (log.status === 'delivered' || log.status === 'simulated_test_mode') {
    if (log.channel !== 'in_app' && !isSimulated) {
      return 'succeeded_live_external';
    }
    return 'succeeded_other';
  }

  if (log.status === 'failed' || outboxState === 'dead_letter') {
    return 'terminal_failed';
  }

  if (outboxState === 'retry_scheduled') {
    return 'retrying';
  }

  // Remaining pending states: queued (including quiet-hours hold) and processing
  return 'waiting_pending';
}

function classifyDispatchResult(result: DeliveryResult): ChannelClassification {
  const resp = result.providerResponse || {};
  if (resp.held || (resp.in_progress && !resp.retry_scheduled)) {
    return 'waiting_pending';
  }

  if (result.success) {
    if (result.channel !== 'in_app' && !result.isTestMode) {
      return 'succeeded_live_external';
    }
    return 'succeeded_other';
  }

  if (resp.retry_scheduled) {
    return 'retrying';
  }

  return 'terminal_failed';
}

/**
 * Pure computation of `notifications.status` from parent read state, persisted per-channel
 * `notification_delivery_logs`, and any immediate in-memory dispatch results.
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

  // Incorporate immediate dispatch results for any channel not yet reflected in persisted logs
  // (for example, pre-enqueue errors or missing recipient address failures).
  for (const res of input.dispatchResults || []) {
    if (!res?.channel) continue;
    if (!byChannel.has(res.channel)) {
      byChannel.set(res.channel, classifyDispatchResult(res));
    }
  }

  if (byChannel.size === 0) {
    return 'failed';
  }

  let succeededLiveExternalCount = 0;
  let succeededOtherCount = 0;
  let waitingPendingCount = 0;
  let retryingCount = 0;
  let terminalFailedCount = 0;

  for (const state of byChannel.values()) {
    switch (state) {
      case 'succeeded_live_external':
        succeededLiveExternalCount++;
        break;
      case 'succeeded_other':
        succeededOtherCount++;
        break;
      case 'waiting_pending':
        waitingPendingCount++;
        break;
      case 'retrying':
        retryingCount++;
        break;
      case 'terminal_failed':
        terminalFailedCount++;
        break;
    }
  }

  const hasSucceeded = succeededLiveExternalCount + succeededOtherCount > 0;
  const hasIncomplete = waitingPendingCount + retryingCount + terminalFailedCount > 0;

  if (hasSucceeded && !hasIncomplete) {
    return succeededLiveExternalCount > 0 ? 'delivered' : 'sent';
  }

  if (hasSucceeded) {
    // Partial delivery (e.g. email delivered while SMS is still pending/retrying/held/failed,
    // or in_app delivered while external channels remain pending/held): never falsely mark 'delivered'.
    return 'sent';
  }

  if (waitingPendingCount > 0) {
    return 'queued';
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
  dispatchResults?: DeliveryResult[]
): Promise<NotificationAggregateStatus> {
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

  if (logsErr && (!dispatchResults || dispatchResults.length === 0)) {
    return (notifRow?.status as NotificationAggregateStatus) || 'queued';
  }

  const nextStatus = computeAggregateNotificationStatus({
    currentStatus: notifRow?.status,
    isRead: notifRow?.is_read,
    deliveryLogs: logsErr ? [] : logs || [],
    dispatchResults,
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
