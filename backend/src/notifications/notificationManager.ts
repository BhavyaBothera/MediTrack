import crypto from 'crypto';
import { supabaseAdmin } from '../config/supabase';
import { InAppProvider } from './inAppProvider';
import { EmailProvider } from './emailProvider';
import { WhatsAppProvider } from './whatsappProvider';
import { SMSProvider } from './smsProvider';
import { PushProvider } from './pushProvider';
import { NotificationProvider, NotificationPayload, DeliveryResult } from './provider.interface';
import { notificationOutbox, NotificationOutbox } from './notificationOutbox';
import { localToUtc } from '../utils/timezone';
import {
  TrustedSyntheticTestCapability,
  buildTrustedSyntheticOutboxFlags,
  isLiveExternalProvider,
  isValidTrustedSyntheticCapability,
} from './syntheticTestBoundary';
import { reconcileNotificationAggregateStatus } from './aggregateStatus';

export interface QuietHoursEvaluation {
  inQuietHours: boolean;
  quietEndUtc?: Date;
  reason?: string;
}

/**
 * Accurately evaluates quiet hours across midnight and timezone boundaries.
 */
export function evaluateQuietHours(
  startStr?: string | null,
  endStr?: string | null,
  timeZone = 'Asia/Kolkata',
  now = new Date()
): QuietHoursEvaluation {
  if (!startStr || !endStr) {
    return { inQuietHours: false };
  }

  const [startH, startM] = startStr.split(':').map(Number);
  const [endH, endM] = endStr.split(':').map(Number);
  if (isNaN(startH) || isNaN(startM) || isNaN(endH) || isNaN(endM)) {
    return { inQuietHours: false };
  }

  const startTotalMinutes = startH * 60 + startM;
  const endTotalMinutes = endH * 60 + endM;

  // Format current time in user's timezone
  let parts: Intl.DateTimeFormatPart[];
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hour12: false,
    });
    parts = formatter.formatToParts(now);
  } catch (err) {
    // If invalid timezone, fallback to Asia/Kolkata
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hour12: false,
    });
    parts = formatter.formatToParts(now);
  }

  const p: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      p[part.type] = parseInt(part.value, 10);
    }
  }

  const localHour = p.hour === 24 ? 0 : p.hour;
  const localMinute = p.minute;
  const localTotalMinutes = localHour * 60 + localMinute;
  const todayDateStr = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;

  let inQuiet = false;
  let quietEndLocalDay = todayDateStr;

  if (startTotalMinutes < endTotalMinutes) {
    // Daytime window within same calendar day (e.g. 13:00 to 15:00)
    inQuiet = localTotalMinutes >= startTotalMinutes && localTotalMinutes < endTotalMinutes;
    quietEndLocalDay = todayDateStr;
  } else if (startTotalMinutes > endTotalMinutes) {
    // Window spanning midnight (e.g. 22:00 to 07:00)
    if (localTotalMinutes >= startTotalMinutes) {
      inQuiet = true;
      const tomorrow = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      quietEndLocalDay = `${tomorrow.getUTCFullYear()}-${String(tomorrow.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrow.getUTCDate()).padStart(2, '0')}`;
    } else if (localTotalMinutes < endTotalMinutes) {
      inQuiet = true;
      quietEndLocalDay = todayDateStr;
    }
  }

  if (inQuiet) {
    const endFormatted = `${String(endH).padStart(2, '0')}:${String(endM).padStart(2, '0')}:00`;
    const quietEndUtc = localToUtc(quietEndLocalDay, endFormatted, timeZone);
    return {
      inQuietHours: true,
      quietEndUtc,
      reason: `Current time (${String(localHour).padStart(2, '0')}:${String(localMinute).padStart(2, '0')} ${timeZone}) is inside quiet hours ${startStr}-${endStr}`,
    };
  }

  return { inQuietHours: false };
}

export interface PublicNotifyUserParams {
  recipientId: string;
  patientId: string;
  type:
    | 'initial_reminder'
    | 'follow_up_reminder'
    | 'caretaker_overdue_alert'
    | 'caretaker_late_confirmation'
    | 'low_stock_alert'
    | 'refill_reminder'
    | 'system';
  title: string;
  message: string;
  severity?: 'info' | 'warning' | 'critical';
  doseId?: string;
  medicineId?: string;
  channelsOverride?: string[];
  recipientRole?: 'patient' | 'caretaker';
  idempotencyKey?: string;
}

export interface NotificationManagerOptions {
  requireMockOrSandboxExternalProviders?: boolean;
}

export class NotificationManager {
  private providers: Map<string, NotificationProvider> = new Map();
  private client: any;
  private outbox: NotificationOutbox;
  private requireMockOrSandboxExternalProviders: boolean;

  constructor(
    customClient?: any,
    customOutbox?: NotificationOutbox,
    customProviders?: Map<string, NotificationProvider>,
    options?: NotificationManagerOptions
  ) {
    this.client = customClient || supabaseAdmin;
    this.outbox = customOutbox || notificationOutbox;
    this.requireMockOrSandboxExternalProviders = Boolean(options?.requireMockOrSandboxExternalProviders);

    if (customProviders) {
      for (const [, provider] of customProviders.entries()) {
        this.registerProvider(provider);
      }
    } else if (!this.requireMockOrSandboxExternalProviders) {
      this.registerProvider(new InAppProvider(this.client));
      this.registerProvider(new EmailProvider());
      this.registerProvider(new WhatsAppProvider());
      this.registerProvider(new SMSProvider());
      this.registerProvider(new PushProvider());
    } else {
      throw new Error(
        '[TEST ISOLATION VIOLATION] NotificationManager initialized with requireMockOrSandboxExternalProviders=true must explicitly inject safe mock/sandbox providers.'
      );
    }
  }

  private registerProvider(provider: NotificationProvider) {
    if (this.requireMockOrSandboxExternalProviders && isLiveExternalProvider(provider)) {
      throw new Error(
        `[TEST ISOLATION VIOLATION] Isolated NotificationManager cannot register live external provider "${provider.channelName}".`
      );
    }
    this.providers.set(provider.channelName, provider);
  }

  public getAllProviders(): Map<string, NotificationProvider> {
    return this.providers;
  }

  public getProvider(channelName: string): NotificationProvider | undefined {
    return this.providers.get(channelName);
  }

  public getChannelStatus(): Record<string, { configured: boolean; mode: string }> {
    const status: Record<string, { configured: boolean; mode: string }> = {};
    for (const [name, provider] of this.providers.entries()) {
      const isConfig = provider.isConfigured();
      status[name] = {
        configured: isConfig,
        mode: provider.isMockOrSandbox ? 'SIMULATED_TEST_MODE' : (isConfig ? 'LIVE' : (name === 'in_app' ? 'LIVE' : 'UNCONFIGURED')),
      };
    }
    return status;
  }

  /**
   * Public application notification dispatch.
   * Always dispatches non-synthetic notifications and strictly ignores any spoofed
   * synthetic-control fields even if passed dynamically at runtime.
   */
  async notifyUser(params: PublicNotifyUserParams): Promise<{ notificationId: string; results: DeliveryResult[] }> {
    return this.dispatchNotification(params, undefined);
  }

  /**
   * Dedicated internal mechanism for test infrastructure to dispatch isolated synthetic notifications.
   * Requires a non-serializable TrustedSyntheticTestCapability (unavailable in NODE_ENV=production).
   */
  async notifySyntheticTest(
    params: PublicNotifyUserParams,
    syntheticCapability: TrustedSyntheticTestCapability
  ): Promise<{ notificationId: string; results: DeliveryResult[] }> {
    if (!isValidTrustedSyntheticCapability(syntheticCapability)) {
      throw new Error(
        '[SECURITY REJECTION] notifySyntheticTest() requires a valid internal TrustedSyntheticTestCapability and is prohibited in production.'
      );
    }
    return this.dispatchNotification(params, syntheticCapability);
  }

  public static buildLogicalNotificationKey(params: PublicNotifyUserParams): string | null {
    const explicitKey = (params.idempotencyKey || '').trim();
    if (explicitKey) {
      return explicitKey;
    }
    if (!params.doseId) {
      return null;
    }
    if (params.type === 'caretaker_overdue_alert') {
      const role =
        params.recipientRole || (params.recipientId === params.patientId ? 'patient' : 'caretaker');
      return `notif:overdue:${params.doseId}:${params.recipientId}:${role}`;
    }
    return `notif:${params.type}:${params.recipientId}:${params.doseId}`;
  }

  private assertNotificationIdempotencySchema(error: any, context: string): void {
    if (!error) return;
    const code = error.code || '';
    const msg = (error.message || '').toLowerCase();
    if (
      code === '42883' ||
      code === 'PGRST202' ||
      code === '42703' ||
      code === 'PGRST204' ||
      msg.includes('create_or_get_idempotent_notification') ||
      msg.includes('claim_or_create_in_app_delivery') ||
      msg.includes('uq_deliv_logs_notif_channel') ||
      msg.includes('idempotency_key') ||
      msg.includes('schema cache')
    ) {
      throw new Error(
        `[DATABASE MIGRATION REQUIRED] Migration 005_notification_creation_idempotency.sql is required for database-enforced notification and in-app idempotency (${context}). ` +
        `Detailed error: ${error.message}`
      );
    }
  }

  private async deliverInAppWithIdempotency(params: {
    notificationId: string;
    notifyParams: PublicNotifyUserParams;
    provider: NotificationProvider;
    inAppKey: string;
    isSynthetic: boolean;
    syntheticCapability?: TrustedSyntheticTestCapability;
    recipientAddress?: string;
    severity: 'info' | 'warning' | 'critical';
    intendedChannels?: string[];
  }): Promise<DeliveryResult> {
    const {
      notificationId,
      notifyParams,
      provider,
      inAppKey,
      isSynthetic,
      syntheticCapability,
      recipientAddress,
      severity,
      intendedChannels,
    } = params;

    const maxAttempts = 3;
    const inAppWorkerId = `inapp_mgr_${process.pid}_${Math.random().toString(36).substring(2, 9)}`;
    const inAppClaimToken = crypto.randomUUID();
    const inAppInitialFlags: Record<string, any> = isSynthetic
      ? buildTrustedSyntheticOutboxFlags(inAppKey, notificationId, syntheticCapability!)
      : { isSynthetic: false, isTestMode: false };
    if (intendedChannels && intendedChannels.length > 0) {
      inAppInitialFlags.intended_channels = intendedChannels;
    }

    const { data: claimData, error: claimErr } = await this.client.rpc(
      'claim_or_create_in_app_delivery',
      {
        p_notification_id: notificationId,
        p_idempotency_key: inAppKey,
        p_worker_id: inAppWorkerId,
        p_claim_token: inAppClaimToken,
        p_provider_response: inAppInitialFlags,
        p_max_attempts: maxAttempts,
        p_stall_timeout_ms: 300000,
      }
    );

    if (claimErr) {
      this.assertNotificationIdempotencySchema(claimErr, 'claiming in-app delivery');
      return {
        channel: 'in_app',
        success: false,
        isTestMode: isSynthetic,
        error: claimErr.message,
      };
    }

    const claimRow = Array.isArray(claimData) ? claimData[0] : claimData;
    const action = claimRow?.action;
    const existingLog = claimRow?.delivery_log;

    if (!claimRow?.log_id || !action) {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: isSynthetic,
        error: 'Empty response from claim_or_create_in_app_delivery',
      };
    }

    if (action === 'already_delivered') {
      return {
        channel: 'in_app',
        success: true,
        isTestMode: Boolean(isSynthetic || existingLog?.status === 'simulated_test_mode'),
        recipientAddress: notifyParams.recipientId,
        providerResponse: {
          deduplicated: true,
          delivery_log_id: claimRow.log_id,
        },
      };
    }

    if (action === 'in_progress') {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: isSynthetic,
        recipientAddress: notifyParams.recipientId,
        error: 'In-app delivery already in progress by another worker',
        providerResponse: {
          deduplicated: true,
          in_progress: true,
          delivery_log_id: claimRow.log_id,
        },
      };
    }

    if (action === 'retry_backoff') {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: isSynthetic,
        recipientAddress: notifyParams.recipientId,
        error: existingLog?.error_message || 'In-app retry scheduled after backoff',
        providerResponse: {
          deduplicated: true,
          retry_scheduled: true,
          in_progress: true,
          next_retry_at: existingLog?.provider_response?.next_retry_at,
          delivery_log_id: claimRow.log_id,
        },
      };
    }

    if (action === 'dead_letter') {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: isSynthetic,
        recipientAddress: notifyParams.recipientId,
        error: existingLog?.error_message || 'In-app delivery exhausted max retry attempts',
        providerResponse: {
          deduplicated: true,
          dead_letter: true,
          delivery_log_id: claimRow.log_id,
        },
      };
    }

    const payload: NotificationPayload = {
      notificationId,
      recipientId: notifyParams.recipientId,
      patientId: notifyParams.patientId,
      type: notifyParams.type,
      title: notifyParams.title,
      message: notifyParams.message,
      severity,
      recipientAddress,
    };

    const prevAttempts = Number(existingLog?.attempts ?? existingLog?.provider_response?.attempts ?? 0);
    const nextAttempts = prevAttempts + 1;
    const effectiveMaxAttempts = Number(existingLog?.provider_response?.max_attempts || maxAttempts);

    let sendRes: DeliveryResult | null = null;
    let failureMsg = '';

    try {
      sendRes = await provider.send(payload);
      if (!sendRes?.success) {
        failureMsg = sendRes?.error || 'In-app provider returned unsuccessful';
      }
    } catch (inAppErr: any) {
      failureMsg = inAppErr?.message || 'Unexpected in-app delivery error';
    }

    if (sendRes && sendRes.success) {
      const deliveredIso = new Date().toISOString();
      const isSimulated = Boolean(isSynthetic || sendRes.isTestMode);
      const { data: finishedRows, error: finishErr } = await this.client
        .from('notification_delivery_logs')
        .update({
          status: isSimulated ? 'simulated_test_mode' : 'delivered',
          attempts: nextAttempts,
          delivered_at: deliveredIso,
          error_message: null,
          provider_response: {
            ...(existingLog?.provider_response || {}),
            ...inAppInitialFlags,
            outbox_state: 'delivered',
            idempotency_key: inAppKey,
            attempts: nextAttempts,
            max_attempts: effectiveMaxAttempts,
            delivered_at: deliveredIso,
            claim_token: inAppClaimToken,
            worker_id: inAppWorkerId,
          },
        })
        .eq('id', claimRow.log_id)
        .eq('status', 'pending')
        .contains('provider_response', {
          claim_token: inAppClaimToken,
          worker_id: inAppWorkerId,
          outbox_state: 'processing',
        })
        .select('id');

      if (finishErr || !finishedRows || finishedRows.length === 0) {
        return {
          channel: 'in_app',
          success: false,
          isTestMode: isSimulated,
          error: finishErr?.message || 'Fenced out while completing in_app delivery log',
        };
      }

      return {
        ...sendRes,
        isTestMode: isSimulated,
      };
    }

    const isExhausted = nextAttempts >= effectiveMaxAttempts;
    const backoffMs = Math.min(2000 * Math.pow(2, nextAttempts - 1), 300000);
    const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();

    await this.client
      .from('notification_delivery_logs')
      .update({
        status: isExhausted ? 'failed' : 'pending',
        attempts: nextAttempts,
        error_message: failureMsg,
        provider_response: {
          ...(existingLog?.provider_response || {}),
          ...inAppInitialFlags,
          outbox_state: isExhausted ? 'dead_letter' : 'retry_scheduled',
          idempotency_key: inAppKey,
          attempts: nextAttempts,
          max_attempts: effectiveMaxAttempts,
          next_retry_at: isExhausted ? existingLog?.provider_response?.next_retry_at : nextRetryAt,
          last_error: failureMsg,
          claim_token: inAppClaimToken,
          worker_id: inAppWorkerId,
        },
      })
      .eq('id', claimRow.log_id)
      .eq('status', 'pending')
      .contains('provider_response', {
        claim_token: inAppClaimToken,
        worker_id: inAppWorkerId,
        outbox_state: 'processing',
      })
      .select('id');

    return {
      channel: 'in_app',
      success: false,
      isTestMode: Boolean(isSynthetic || sendRes?.isTestMode),
      error: failureMsg,
    };
  }

  /**
   * Shared dispatch orchestration handling in-app persistence, quiet hours, critical bypass, and persistent outbox enqueueing.
   */
  private async dispatchNotification(
    params: PublicNotifyUserParams,
    syntheticCapability?: TrustedSyntheticTestCapability
  ): Promise<{ notificationId: string; results: DeliveryResult[] }> {
    const severity = params.severity || 'info';
    const isCritical = severity === 'critical' || params.type === 'caretaker_overdue_alert';

    const isSynthetic = Boolean(
      syntheticCapability && isValidTrustedSyntheticCapability(syntheticCapability)
    );

    // 1. Fetch recipient profile and preferences
    const { data: recipient } = await this.client
      .from('profiles')
      .select('id, email, phone, timezone, full_name')
      .eq('id', params.recipientId)
      .single();

    const { data: preferences } = await this.client
      .from('notification_preferences')
      .select('*')
      .eq('user_id', params.recipientId)
      .single();

    const recipientTimezone = recipient?.timezone || 'Asia/Kolkata';

    // 2. Evaluate quiet hours
    const quietEval = evaluateQuietHours(
      preferences?.quiet_hours_start,
      preferences?.quiet_hours_end,
      recipientTimezone,
      new Date()
    );

    // 3. Atomically create or recover logical notification in database queue
    const logicalNotificationKey = NotificationManager.buildLogicalNotificationKey(params);
    const { data: notifRpcData, error: notifRpcError } = await this.client.rpc(
      'create_or_get_idempotent_notification',
      {
        p_recipient_id: params.recipientId,
        p_patient_id: params.patientId,
        p_dose_id: params.doseId || null,
        p_medicine_id: params.medicineId || null,
        p_type: params.type,
        p_title: params.title,
        p_message: params.message,
        p_severity: severity,
        p_status: 'queued',
        p_idempotency_key: logicalNotificationKey,
      }
    );

    if (notifRpcError) {
      this.assertNotificationIdempotencySchema(notifRpcError, 'creating idempotent notification');
      console.error('[NotificationManager] Failed to create notification record:', notifRpcError);
      throw new Error(`Failed to queue notification: ${notifRpcError.message}`);
    }

    const notifRpcRow = Array.isArray(notifRpcData) ? notifRpcData[0] : notifRpcData;
    const notificationId = notifRpcRow?.notification_id || notifRpcRow?.notification?.id;
    if (!notificationId) {
      throw new Error('Failed to queue notification: empty response from create_or_get_idempotent_notification');
    }

    // 4. Determine channels to use
    let targetChannels: string[] = [];
    if (params.channelsOverride && params.channelsOverride.length > 0) {
      targetChannels = params.channelsOverride;
    } else {
      // In-app is always included
      targetChannels.push('in_app');
      if (preferences?.email_enabled !== false && recipient?.email) targetChannels.push('email');
      if (preferences?.whatsapp_enabled && recipient?.phone) targetChannels.push('whatsapp');
      if (preferences?.sms_enabled && recipient?.phone) targetChannels.push('sms');
      if (preferences?.push_enabled && preferences?.push_subscription) targetChannels.push('push');
    }

    const results: DeliveryResult[] = [];
    const pendingExternalExecutions: Array<{
      channel: string;
      provider: NotificationProvider;
      outboxId: string;
      idempotencyKey: string;
      recipientAddress?: string;
    }> = [];
    const queuedOutboxIds = new Set<string>();

    // 5a. Persist/enqueue all intended channels before executing external dispatches so multi-channel
    // logs exist upfront and early channel completions cannot falsely promote aggregate status to 'delivered'
    // while sibling channels remain pending or in progress.
    for (const channel of targetChannels) {
      const provider = this.providers.get(channel);
      if (!provider) {
        results.push({
          channel: channel as any,
          success: false,
          isTestMode: isSynthetic,
          error: `No provider registered for intended channel "${channel}"`,
        });
        continue;
      }

      if (isSynthetic && isLiveExternalProvider(provider)) {
        throw new Error(
          `[TEST ISOLATION VIOLATION] Refusing to process synthetic notification via live external provider "${channel}". Inject mock/sandbox providers into NotificationManager.`
        );
      }

      let recipientAddress = recipient?.email;
      if (channel === 'whatsapp' || channel === 'sms') {
        recipientAddress = recipient?.phone;
      }

      const explicitRole =
        params.type === 'caretaker_overdue_alert'
          ? params.recipientRole || (params.recipientId === params.patientId ? 'patient' : 'caretaker')
          : undefined;

      const explicitLogicalKey = (params.idempotencyKey || '').trim();
      const idempotencyKey = explicitLogicalKey
        ? `${explicitLogicalKey}:${channel}`
        : NotificationOutbox.generateIdempotencyKey(
            params.type,
            params.recipientId,
            params.doseId,
            channel,
            explicitRole
          );

      // In-App Channel: database-enforced idempotent claim/create with retry-policy recovery
      if (channel === 'in_app') {
        const inAppKey = logicalNotificationKey
          ? `${logicalNotificationKey}:in_app`
          : `notif:in_app:${notificationId}`;
        const inAppRes = await this.deliverInAppWithIdempotency({
          notificationId,
          notifyParams: params,
          provider,
          inAppKey,
          isSynthetic,
          syntheticCapability,
          recipientAddress,
          severity,
          intendedChannels: targetChannels,
        });
        results.push(inAppRes);
        continue;
      }

      const enqueuePayload = {
        notificationId,
        channel: channel as any,
        recipientId: params.recipientId,
        patientId: params.patientId,
        type: params.type,
        title: params.title,
        message: params.message,
        severity,
        recipientAddress,
        idempotencyKey,
        intendedChannels: targetChannels,
      };

      // External Channels: Check Quiet Hours
      // Critical alerts bypass quiet hours; non-critical alerts are queued and held until quiet hours end
      if (!isCritical && quietEval.inQuietHours) {
        console.log(
          `[NotificationManager] User ${params.recipientId} in quiet hours (${preferences?.quiet_hours_start}-${preferences?.quiet_hours_end} ${recipientTimezone}). Holding ${channel} until ${quietEval.quietEndUtc?.toISOString()}.`
        );

        const { outboxId } = isSynthetic
          ? await this.outbox.enqueueSyntheticTest(
              { ...enqueuePayload, holdUntil: quietEval.quietEndUtc, holdReason: 'quiet_hours' },
              syntheticCapability!
            )
          : await this.outbox.enqueue({
              ...enqueuePayload,
              holdUntil: quietEval.quietEndUtc,
              holdReason: 'quiet_hours',
            });

        results.push({
          channel: channel as any,
          success: true,
          isTestMode: isSynthetic,
          recipientAddress,
          providerResponse: {
            held: true,
            hold_reason: 'quiet_hours',
            outbox_id: outboxId,
            release_at: quietEval.quietEndUtc?.toISOString(),
          },
        });
        continue;
      }

      // External Channels: Enqueue in persistent outbox before execution
      try {
        const { outboxId, state: existingState, status: existingLogStatus, isDuplicate } = isSynthetic
          ? await this.outbox.enqueueSyntheticTest(enqueuePayload, syntheticCapability!)
          : await this.outbox.enqueue(enqueuePayload);

        if (isDuplicate) {
          console.log(`[NotificationManager] Duplicate notification suppressed by idempotency key: ${idempotencyKey}`);
          if (
            existingLogStatus === 'delivered' ||
            existingLogStatus === 'simulated_test_mode' ||
            existingState === 'delivered'
          ) {
            results.push({
              channel: channel as any,
              success: true,
              isTestMode: Boolean(isSynthetic || existingLogStatus === 'simulated_test_mode'),
              recipientAddress,
              providerResponse: {
                deduplicated: true,
                outbox_id: outboxId,
                outbox_state: existingState,
              },
            });
            continue;
          }

          if (existingState === 'queued') {
            if (!queuedOutboxIds.has(outboxId)) {
              queuedOutboxIds.add(outboxId);
              pendingExternalExecutions.push({
                channel,
                provider,
                outboxId,
                idempotencyKey,
                recipientAddress,
              });
            }
            continue;
          }

          results.push({
            channel: channel as any,
            success: false,
            isTestMode: isSynthetic,
            recipientAddress,
            error: `Outbox delivery ${existingState || existingLogStatus || 'pending'}`,
            providerResponse: {
              deduplicated: true,
              outbox_id: outboxId,
              outbox_state: existingState,
              in_progress:
                existingState === 'processing' ||
                existingState === 'retry_scheduled',
            },
          });
          continue;
        }

        if (!queuedOutboxIds.has(outboxId)) {
          queuedOutboxIds.add(outboxId);
          pendingExternalExecutions.push({
            channel,
            provider,
            outboxId,
            idempotencyKey,
            recipientAddress,
          });
        }
      } catch (enqueueErr: any) {
        console.error(`[NotificationManager] Error enqueueing outbox for ${channel}:`, enqueueErr.message);
        results.push({
          channel: channel as any,
          success: false,
          isTestMode: isSynthetic,
          error: enqueueErr.message,
        });
      }
    }

    // Reconcile once after initial in-app + enqueue phase (reflects 'queued' or partial 'sent' before external sends)
    if (pendingExternalExecutions.length > 0) {
      await reconcileNotificationAggregateStatus(this.client, notificationId, {
        dispatchResults: results,
        intendedChannels: targetChannels,
      });
    }

    // 5b. Atomically claim and execute ready queued external jobs
    for (const item of pendingExternalExecutions) {
      try {
        const claimedJob = await this.outbox.claimSingleJob(item.outboxId, item.idempotencyKey);
        if (!claimedJob) {
          console.log(
            `[NotificationManager] Job ${item.outboxId} was already claimed by background worker or another runner. ` +
            `Skipping immediate provider dispatch to prevent duplicate external messages.`
          );
          results.push({
            channel: item.channel as any,
            success: false,
            isTestMode: isSynthetic,
            recipientAddress: item.recipientAddress,
            error: `Job ${item.outboxId} is already claimed by another worker`,
            providerResponse: {
              deduplicated: true,
              in_progress: true,
              outbox_id: item.outboxId,
            },
          });
          continue;
        }

        const execResult = await this.outbox.executeJob(claimedJob, item.provider, preferences?.push_subscription, {
          intendedChannels: targetChannels,
        });
        results.push(execResult);
      } catch (sendErr: any) {
        console.error(`[NotificationManager] Error executing outbox for ${item.channel}:`, sendErr.message);
        results.push({
          channel: item.channel as any,
          success: false,
          isTestMode: isSynthetic,
          recipientAddress: item.recipientAddress,
          error: sendErr.message,
        });
      }
    }

    // Reconcile overall notification aggregate status from persisted per-channel delivery logs
    // and immediate dispatch outcomes without marking partial/in-progress/held deliveries as 'delivered'
    // or overwriting terminal 'read' status.
    await reconcileNotificationAggregateStatus(this.client, notificationId, {
      dispatchResults: results,
      intendedChannels: targetChannels,
    });

    return { notificationId, results };
  }
}

export const notificationManager = new NotificationManager();
