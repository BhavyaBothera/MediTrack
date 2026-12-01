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
  isLiveExternalProvider,
  isValidTrustedSyntheticCapability,
} from './syntheticTestBoundary';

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

    // 3. Persist notification in database queue
    const { data: notifRecord, error: notifError } = await this.client
      .from('notifications')
      .insert({
        recipient_id: params.recipientId,
        patient_id: params.patientId,
        dose_id: params.doseId || null,
        medicine_id: params.medicineId || null,
        type: params.type,
        title: params.title,
        message: params.message,
        severity,
        status: 'queued',
      })
      .select('id')
      .single();

    if (notifError || !notifRecord) {
      console.error('[NotificationManager] Failed to create notification record:', notifError);
      throw new Error(`Failed to queue notification: ${notifError?.message}`);
    }

    const notificationId = notifRecord.id;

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
    let hasHeld = false;

    // 5. Dispatch / enqueue per channel
    for (const channel of targetChannels) {
      const provider = this.providers.get(channel);
      if (!provider) continue;

      if (isSynthetic && isLiveExternalProvider(provider)) {
        throw new Error(
          `[TEST ISOLATION VIOLATION] Refusing to process synthetic notification via live external provider "${channel}". Inject mock/sandbox providers into NotificationManager.`
        );
      }

      let recipientAddress = recipient?.email;
      if (channel === 'whatsapp' || channel === 'sms') {
        recipientAddress = recipient?.phone;
      }

      const idempotencyKey = NotificationOutbox.generateIdempotencyKey(
        params.type,
        params.recipientId,
        params.doseId,
        channel
      );

      // In-App Channel is delivered immediately to ensure the patient has the notification in their UI
      if (channel === 'in_app') {
        const payload: NotificationPayload = {
          notificationId,
          recipientId: params.recipientId,
          patientId: params.patientId,
          type: params.type,
          title: params.title,
          message: params.message,
          severity,
          recipientAddress,
        };

        try {
          const res = await provider.send(payload);
          results.push(res);

          await this.client.from('notification_delivery_logs').insert({
            notification_id: notificationId,
            channel: 'in_app',
            recipient_address: null,
            status: res.isTestMode ? 'simulated_test_mode' : 'delivered',
            attempts: 1,
            provider_response: {
              outbox_state: 'delivered',
              idempotency_key: idempotencyKey,
              attempts: 1,
              max_attempts: 1,
              next_retry_at: new Date().toISOString(),
              delivered_at: new Date().toISOString(),
              isSynthetic,
              isTestMode: isSynthetic,
            },
            delivered_at: new Date().toISOString(),
          });
        } catch (inAppErr: any) {
          results.push({ channel: 'in_app', success: false, isTestMode: false, error: inAppErr.message });
        }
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
      };

      // External Channels: Check Quiet Hours
      // Critical alerts bypass quiet hours; non-critical alerts are queued and held until quiet hours end
      if (!isCritical && quietEval.inQuietHours) {
        hasHeld = true;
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

      // External Channels: Immediate dispatch through persistent outbox
      try {
        const { outboxId, isDuplicate } = isSynthetic
          ? await this.outbox.enqueueSyntheticTest(enqueuePayload, syntheticCapability!)
          : await this.outbox.enqueue(enqueuePayload);

        if (isDuplicate) {
          console.log(`[NotificationManager] Duplicate notification suppressed by idempotency key: ${idempotencyKey}`);
          continue;
        }

        // Atomically claim the enqueued job using conditional CAS before calling provider (P0-2)
        const claimedJob = await this.outbox.claimSingleJob(outboxId, idempotencyKey);
        if (!claimedJob) {
          console.log(
            `[NotificationManager] Job ${outboxId} was already claimed by background worker or another runner. ` +
            `Skipping immediate provider dispatch to prevent duplicate external messages.`
          );
          continue;
        }

        const execResult = await this.outbox.executeJob(claimedJob, provider, preferences?.push_subscription);
        results.push(execResult);
      } catch (sendErr: any) {
        console.error(`[NotificationManager] Error processing outbox for ${channel}:`, sendErr.message);
        results.push({
          channel: channel as any,
          success: false,
          isTestMode: isSynthetic,
          error: sendErr.message,
        });
      }
    }

    // Update overall notification status in database:
    // - Confirmed LIVE external delivery sets parent notification to 'delivered'
    // - Simulated external test mode or in-app only sets parent notification to 'sent' (NOT 'delivered')
    // - If all attempts failed, set to 'failed'
    // - If items held for quiet hours, set to 'queued'
    const hasLiveExternal = results.some(r => r.channel !== 'in_app' && r.success && !r.isTestMode);
    const anySuccess = results.some(r => r.success);
    const finalStatus = hasLiveExternal ? 'delivered' : (hasHeld ? 'queued' : (anySuccess ? 'sent' : 'failed'));

    await this.client
      .from('notifications')
      .update({ status: finalStatus })
      .eq('id', notificationId);

    return { notificationId, results };
  }
}

export const notificationManager = new NotificationManager();
