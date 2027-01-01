import crypto from 'crypto';
import cron, { ScheduledTask } from 'node-cron';
import { supabaseAdmin } from '../config/supabase';
import { scheduleService, ScheduleService } from '../services/scheduleService';
import { notificationManager, NotificationManager, PublicNotifyUserParams } from '../notifications/notificationManager';
import { notificationOutbox, NotificationOutbox, OutboxMetadata } from '../notifications/notificationOutbox';
import { DeliveryResult } from '../notifications/provider.interface';
import { formatTimeInTimezone } from '../utils/timezone';
import {
  TrustedSyntheticTestCapability,
  isValidTrustedSyntheticCapability,
} from '../notifications/syntheticTestBoundary';

export interface MedicationCheckTestScope {
  patientIds?: string[];
  syntheticCapability?: TrustedSyntheticTestCapability;
}

interface OverdueRecipientDispatchOutcome {
  ok: boolean;
  notificationId?: string | null;
  error?: string;
  fencedOut?: boolean;
}

export class MedicationScheduler {
  private isRunning = false;
  private client: any;
  private schedService: ScheduleService;
  private notifier: NotificationManager;
  private outbox: NotificationOutbox;
  private schedulerWorkerId: string;
  private overdueStallTimeoutMs: number;
  private scheduledTasks: ScheduledTask[] = [];
  private startupTimer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(deps?: {
    client?: any;
    scheduleService?: ScheduleService;
    notificationManager?: NotificationManager;
    notificationOutbox?: NotificationOutbox;
    workerId?: string;
    overdueStallTimeoutMs?: number;
  }) {
    this.client = deps?.client || supabaseAdmin;
    this.schedService = deps?.scheduleService || scheduleService;
    this.notifier = deps?.notificationManager || notificationManager;
    this.outbox = deps?.notificationOutbox || notificationOutbox;
    this.schedulerWorkerId =
      deps?.workerId || `scheduler_${process.pid}_${Math.random().toString(36).substring(2, 9)}`;
    this.overdueStallTimeoutMs = deps?.overdueStallTimeoutMs ?? 120000;
  }

  public getWorkerId(): string {
    return this.schedulerWorkerId;
  }

  public start(): void {
    if (this.started) {
      console.log('[MedicationScheduler] Already started; ignoring duplicate start() call.');
      return;
    }
    this.started = true;
    console.log('[MedicationScheduler] Initializing background medication cron jobs...');

    // 1. Daily dose generation job: runs every night at 00:05 (and also on startup)
    const dailyTask = cron.schedule('5 0 * * *', async () => {
      console.log('[Scheduler] Running daily dose generation job...');
      try {
        await this.schedService.generateDailyDosesForAllPatients();
        if (String(process.env.RATE_LIMIT_STORE || 'memory').trim().toLowerCase() === 'postgres') {
          const { error: cleanupErr } = await this.client.rpc('cleanup_expired_rate_limit_buckets', {
            p_max_rows: 1000,
          });
          if (cleanupErr && cleanupErr.code !== 'PGRST202') {
            console.warn('[Scheduler] Rate-limit bucket cleanup warning:', cleanupErr.message);
          }
        }
      } catch (err: any) {
        console.error('[Scheduler] Error generating daily doses:', err.message);
      }
    });

    // 2. Monitoring & Alert Engine: runs every 1 minute
    const monitoringTask = cron.schedule('* * * * *', async () => {
      if (this.isRunning) return; // Prevent overlapping runs
      this.isRunning = true;

      try {
        // Step A: Recover stalled outbox jobs from any crashed worker processes
        await this.outbox.recoverCrashedJobs();

        // Step B: Process pending / retrying / released outbox deliveries
        await this.outbox.processPending(this.notifier.getAllProviders());

        // Step C: Execute medication schedule checks (never auto-marks doses as taken)
        await this.processMedicationChecks();
      } catch (err: any) {
        console.error('[MedicationScheduler] Error in monitoring cycle:', err.message);
      } finally {
        this.isRunning = false;
      }
    });

    this.scheduledTasks = [dailyTask, monitoringTask];

    // Also run immediate check on startup
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      this.schedService.generateDailyDosesForAllPatients().catch(e => console.error('[Init Sched]', e.message));
      this.processMedicationChecks().catch(e => console.error('[Init Check]', e.message));
    }, 3000);
    if (typeof this.startupTimer.unref === 'function') {
      this.startupTimer.unref();
    }

    console.log('✓ [MedicationScheduler] Active and running independently of browser.');
  }

  public stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    for (const task of this.scheduledTasks) {
      try {
        task.stop();
      } catch (err: any) {
        console.warn('[MedicationScheduler] Error stopping cron task:', err?.message || err);
      }
    }
    this.scheduledTasks = [];
    this.started = false;
    console.log('[MedicationScheduler] Background cron jobs stopped.');
  }

  /**
   * Dispatches an alert via the trusted synthetic channel if capability is present, or standard path otherwise.
   */
  private async dispatchAlert(
    payload: PublicNotifyUserParams,
    syntheticCapability?: TrustedSyntheticTestCapability
  ): Promise<{ notificationId: string; results: DeliveryResult[] }> {
    if (syntheticCapability) {
      if (!isValidTrustedSyntheticCapability(syntheticCapability)) {
        throw new Error('[SECURITY REJECTION] Invalid synthetic capability provided to MedicationScheduler.');
      }
      return await this.notifier.notifySyntheticTest(payload, syntheticCapability);
    } else {
      return await this.notifier.notifyUser(payload);
    }
  }

  private isMissingOverdueMigrationError(error: any): boolean {
    if (!error) return false;
    const code = error.code || '';
    const msg = (error.message || '').toLowerCase();
    return (
      code === '42703' ||
      code === '42P01' ||
      code === '42883' ||
      code === 'PGRST202' ||
      code === 'PGRST204' ||
      code === 'PGRST205' ||
      msg.includes('overdue_alert_state') ||
      msg.includes('patient_overdue_alert_sent') ||
      msg.includes('overdue_claim_token') ||
      msg.includes('overdue_alert_dispatches') ||
      msg.includes('fenced_update_overdue_dispatch') ||
      msg.includes('schema cache')
    );
  }

  private assertOverdueSchemaAvailable(error: any, context: string): void {
    if (!error) return;
    if (this.isMissingOverdueMigrationError(error)) {
      throw new Error(
        `[DATABASE MIGRATION REQUIRED] Migration 003_overdue_alert_reliability.sql and 004_overdue_dispatch_atomic_fencing.sql are required for concurrency-safe overdue alert tracking (${context}). ` +
        `Detailed error: ${error.message}`
      );
    }
  }

  /**
   * Atomically claims an overdue dose using database-backed compare-and-swap (CAS) + claim_token fencing.
   * - Pending expired doses transition status 'pending' -> 'overdue' with overdue_alert_state='processing'.
   *   patient_overdue_alert_sent and caretaker_alert_sent are NOT marked true prematurely.
   * - Previously failed ('partial_failure') or stalled ('processing' beyond overdueStallTimeoutMs) doses
   *   are reclaimed atomically without overwriting completed outcomes.
   * - Never touches doses already marked 'taken', 'skipped', or 'missed'.
   */
  private async claimOverdueDose(dose: any, nowIso: string): Promise<{ dose: any; claimToken: string } | null> {
    if (dose.status !== 'pending' && dose.status !== 'overdue') {
      return null;
    }

    const claimToken = crypto.randomUUID();
    const claimUpdate = {
      status: 'overdue',
      overdue_alert_state: 'processing',
      overdue_processing_started_at: nowIso,
      overdue_worker_id: this.schedulerWorkerId,
      overdue_claim_token: claimToken,
      overdue_last_error: null,
    };

    if (dose.status === 'pending') {
      const { data: claimed, error: claimErr } = await this.client
        .from('scheduled_doses')
        .update(claimUpdate)
        .eq('id', dose.id)
        .eq('status', 'pending')
        .select('*');

      if (claimErr) {
        this.assertOverdueSchemaAvailable(claimErr, 'claiming pending expired dose');
        console.error(`[Scheduler] Failed claiming overdue dose ${dose.id}:`, claimErr.message);
        return null;
      }

      if (!claimed || claimed.length === 0) {
        return null;
      }
      return { dose: claimed[0], claimToken };
    }

    const currentAlertState = dose.overdue_alert_state || 'pending';
    if (currentAlertState === 'completed') {
      return null;
    }

    if (currentAlertState === 'processing') {
      const startedMs = dose.overdue_processing_started_at
        ? new Date(dose.overdue_processing_started_at).getTime()
        : 0;
      if (startedMs > Date.now() - this.overdueStallTimeoutMs) {
        return null;
      }

      let reclaimQuery = this.client
        .from('scheduled_doses')
        .update(claimUpdate)
        .eq('id', dose.id)
        .eq('status', 'overdue')
        .eq('overdue_alert_state', 'processing');

      if (dose.overdue_claim_token) {
        reclaimQuery = reclaimQuery.eq('overdue_claim_token', dose.overdue_claim_token);
      } else {
        reclaimQuery = reclaimQuery.is('overdue_claim_token', null);
      }

      const { data: reclaimed, error: reclaimErr } = await reclaimQuery.select('*');
      if (reclaimErr) {
        this.assertOverdueSchemaAvailable(reclaimErr, 'reclaiming stalled overdue dose');
        console.error(`[Scheduler] Failed reclaiming stalled overdue dose ${dose.id}:`, reclaimErr.message);
        return null;
      }
      if (!reclaimed || reclaimed.length === 0) {
        return null;
      }
      console.warn(
        `[Scheduler] Reclaimed stalled overdue dose ${dose.id} (previous worker: ${dose.overdue_worker_id || 'unknown'}, new claim: ${claimToken}).`
      );
      return { dose: reclaimed[0], claimToken };
    }

    let retryClaimQuery = this.client
      .from('scheduled_doses')
      .update(claimUpdate)
      .eq('id', dose.id)
      .eq('status', 'overdue');

    if (dose.overdue_alert_state) {
      retryClaimQuery = retryClaimQuery.eq('overdue_alert_state', dose.overdue_alert_state);
    } else {
      retryClaimQuery = retryClaimQuery.is('overdue_alert_state', null);
    }

    const { data: reclaimed, error: reclaimErr } = await retryClaimQuery.select('*');
    if (reclaimErr) {
      this.assertOverdueSchemaAvailable(reclaimErr, 'reclaiming partial_failure overdue dose');
      console.error(`[Scheduler] Failed reclaiming overdue dose ${dose.id}:`, reclaimErr.message);
      return null;
    }
    if (!reclaimed || reclaimed.length === 0) {
      return null;
    }
    return { dose: reclaimed[0], claimToken };
  }

  /**
   * Durably updates `overdue_alert_dispatches` only while the worker still holds
   * the active claim token on an `'overdue'` dose, and inspects `{ data, error }`.
   */
  /**
   * Verifies that this worker currently holds the active claim token on a dose still in 'overdue'.
   */
  private async verifyActiveDoseClaim(
    doseId: string,
    claimToken: string
  ): Promise<{ ok: true } | { ok: false; fencedOut: true; error: string }> {
    const { data: liveDoseCheck, error: lockErr } = await this.client
      .from('scheduled_doses')
      .select('status, overdue_claim_token')
      .eq('id', doseId)
      .single();

    if (lockErr) {
      this.assertOverdueSchemaAvailable(lockErr, 'verifying active dose claim');
    }

    if (
      lockErr ||
      !liveDoseCheck ||
      liveDoseCheck.status !== 'overdue' ||
      liveDoseCheck.overdue_claim_token !== claimToken
    ) {
      return {
        ok: false,
        fencedOut: true,
        error: `Fenced out or dose transitioned (status=${liveDoseCheck?.status || 'unknown'})`,
      };
    }

    return { ok: true };
  }

  /**
   * Atomically verifies dose ownership and updates overdue_alert_dispatches inside a single
   * PostgreSQL transaction via fenced_update_overdue_dispatch (migration 004).
   */
  private async persistOverdueDispatchUpdate(params: {
    doseId: string;
    claimToken: string;
    dispatchRowId: string;
    fields: Record<string, any>;
    context: string;
  }): Promise<{ ok: boolean; fencedOut?: boolean; data?: any; error?: string }> {
    const { data: rpcData, error: rpcErr } = await this.client.rpc(
      'fenced_update_overdue_dispatch',
      {
        p_dose_id: params.doseId,
        p_claim_token: params.claimToken,
        p_dispatch_id: params.dispatchRowId,
        p_status: params.fields.status,
        p_notification_id:
          params.fields.notification_id !== undefined ? params.fields.notification_id : null,
        p_attempts: params.fields.attempts,
        p_last_error:
          params.fields.last_error !== undefined ? params.fields.last_error : null,
        p_dispatched_at:
          params.fields.dispatched_at !== undefined ? params.fields.dispatched_at : null,
      }
    );

    if (rpcErr) {
      this.assertOverdueSchemaAvailable(rpcErr, params.context);
      return {
        ok: false,
        error: `Failed ${params.context}: ${rpcErr.message}`,
      };
    }

    const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
    if (!row) {
      return {
        ok: false,
        error: `Failed ${params.context}: empty response from fenced_update_overdue_dispatch`,
      };
    }

    if (row.fenced_out) {
      return {
        ok: false,
        fencedOut: true,
        error: `Lost dose claim or dose transitioned before ${params.context} (status=${row.current_dose_status || 'unknown'})`,
      };
    }

    if (!row.rows_updated || row.rows_updated < 1) {
      return {
        ok: false,
        error: `Failed ${params.context}: zero rows updated in overdue_alert_dispatches`,
      };
    }

    return { ok: true, data: row.updated_dispatch };
  }

  /**
   * Ensures per-recipient overdue alert idempotency and failure isolation:
   * - Recipients already recorded with status='dispatched' are never re-sent on retries/recoveries.
   * - Verifies claim_token ownership and status='overdue' before issuing or saving any alert.
   * - Fails closed on delivery-log read/refresh errors without calling dispatchAlert() again.
   * - Inspects every `overdue_alert_dispatches` state write and never returns ok=true if persistence fails.
   */
  private async ensureAndDispatchOverdueRecipient(params: {
    doseId: string;
    recipientId: string;
    recipientRole: 'patient' | 'caretaker';
    payload: PublicNotifyUserParams;
    existingRow?: any;
    syntheticCapability?: TrustedSyntheticTestCapability;
    claimToken: string;
  }): Promise<OverdueRecipientDispatchOutcome> {
    const { doseId, recipientId, recipientRole, payload, syntheticCapability, claimToken } = params;
    let dispatchRow = params.existingRow;

    if (dispatchRow?.status === 'dispatched') {
      return { ok: true, notificationId: dispatchRow.notification_id };
    }

    if (!dispatchRow) {
      const { data: insertedRow, error: insertErr } = await this.client
        .from('overdue_alert_dispatches')
        .insert({
          dose_id: doseId,
          recipient_id: recipientId,
          recipient_role: recipientRole,
          status: 'pending',
          attempts: 0,
        })
        .select('*')
        .single();

      if (insertErr) {
        this.assertOverdueSchemaAvailable(insertErr, 'creating overdue_alert_dispatches row');
        const isUniqueConflict =
          insertErr.code === '23505' ||
          (insertErr.message || '').includes('duplicate key') ||
          (insertErr.message || '').includes('unique constraint');

        if (!isUniqueConflict) {
          return { ok: false, error: insertErr.message };
        }

        const { data: conflictRow, error: conflictFetchErr } = await this.client
          .from('overdue_alert_dispatches')
          .select('*')
          .eq('dose_id', doseId)
          .eq('recipient_id', recipientId)
          .eq('recipient_role', recipientRole)
          .single();

        if (conflictFetchErr || !conflictRow) {
          return { ok: false, error: conflictFetchErr?.message || 'Failed fetching overdue dispatch conflict row' };
        }
        dispatchRow = conflictRow;
        if (dispatchRow.status === 'dispatched') {
          return { ok: true, notificationId: dispatchRow.notification_id };
        }
      } else {
        dispatchRow = insertedRow;
      }
    }

    // Verify we still hold the active claim and the dose has not been confirmed taken
    const initialClaim = await this.verifyActiveDoseClaim(doseId, claimToken);
    if (!initialClaim.ok) {
      return initialClaim;
    }

    const nextAttempts = (dispatchRow.attempts || 0) + 1;

    // Recover orphan notification_id if an earlier cycle created the notification + logs right before
    // `overdue_alert_dispatches` state write failed
    if (!dispatchRow.notification_id) {
      const { data: priorNotif, error: priorNotifErr } = await this.client
        .from('notifications')
        .select('id')
        .eq('dose_id', doseId)
        .eq('recipient_id', recipientId)
        .eq('type', payload.type)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (priorNotifErr) {
        const errMsg = `Failed checking existing overdue notification before dispatch: ${priorNotifErr.message}`;
        const saveRes = await this.persistOverdueDispatchUpdate({
          doseId,
          claimToken,
          dispatchRowId: dispatchRow.id,
          fields: {
            status: 'failed',
            attempts: nextAttempts,
            last_error: errMsg,
          },
          context: 'recording notification lookup error',
        });
        return {
          ok: false,
          fencedOut: saveRes.fencedOut,
          error: saveRes.ok ? errMsg : `${errMsg} | ${saveRes.error}`,
        };
      }

      if (priorNotif?.id) {
        dispatchRow = { ...dispatchRow, notification_id: priorNotif.id };
      }
    }

    // If a notification_id exists, inspect its delivery logs strictly and FAIL CLOSED on read/refresh errors.
    // Never fall through to dispatchAlert() when reading or refreshing delivery logs errors.
    if (dispatchRow.notification_id) {
      const { data: existingLogs, error: logsErr } = await this.client
        .from('notification_delivery_logs')
        .select('id, channel, status, attempts, provider_response')
        .eq('notification_id', dispatchRow.notification_id);

      if (logsErr) {
        const errMsg = `Failed querying delivery logs for notification ${dispatchRow.notification_id}: ${logsErr.message}`;
        const saveRes = await this.persistOverdueDispatchUpdate({
          doseId,
          claimToken,
          dispatchRowId: dispatchRow.id,
          fields: {
            status: 'failed',
            notification_id: dispatchRow.notification_id,
            attempts: nextAttempts,
            last_error: errMsg,
          },
          context: 'recording delivery-log read error',
        });
        return {
          ok: false,
          fencedOut: saveRes.fencedOut,
          notificationId: dispatchRow.notification_id,
          error: saveRes.ok ? errMsg : `${errMsg} | ${saveRes.error}`,
        };
      }

      if (existingLogs && existingLogs.length > 0) {
        if (existingLogs.some((l: any) => l.status === 'pending')) {
          const pendingRes = await this.outbox.processPendingForNotification(
            dispatchRow.notification_id,
            this.notifier.getAllProviders()
          );
          if (pendingRes.error) {
            const errMsg = `Failed processing pending delivery logs for notification ${dispatchRow.notification_id}: ${pendingRes.error}`;
            const saveRes = await this.persistOverdueDispatchUpdate({
              doseId,
              claimToken,
              dispatchRowId: dispatchRow.id,
              fields: {
                status: 'failed',
                notification_id: dispatchRow.notification_id,
                attempts: nextAttempts,
                last_error: errMsg,
              },
              context: 'recording pending outbox processing error',
            });
            return {
              ok: false,
              fencedOut: saveRes.fencedOut,
              notificationId: dispatchRow.notification_id,
              error: saveRes.ok ? errMsg : `${errMsg} | ${saveRes.error}`,
            };
          }
        }

        const { data: refreshedLogs, error: refreshErr } = await this.client
          .from('notification_delivery_logs')
          .select('id, channel, status, error_message, provider_response')
          .eq('notification_id', dispatchRow.notification_id);

        if (refreshErr || !refreshedLogs) {
          const errMsg = `Failed refreshing delivery logs for notification ${dispatchRow.notification_id}: ${
            refreshErr?.message || 'Empty query response'
          }`;
          const saveRes = await this.persistOverdueDispatchUpdate({
            doseId,
            claimToken,
            dispatchRowId: dispatchRow.id,
            fields: {
              status: 'failed',
              notification_id: dispatchRow.notification_id,
              attempts: nextAttempts,
              last_error: errMsg,
            },
            context: 'recording delivery-log refresh error',
          });
          return {
            ok: false,
            fencedOut: saveRes.fencedOut,
            notificationId: dispatchRow.notification_id,
            error: saveRes.ok ? errMsg : `${errMsg} | ${saveRes.error}`,
          };
        }

        const allTerminalSuccess =
          refreshedLogs.length > 0 &&
          refreshedLogs.every((l: any) => l.status === 'delivered' || l.status === 'simulated_test_mode');

        if (allTerminalSuccess) {
          const nowIso = new Date().toISOString();
          const saveRes = await this.persistOverdueDispatchUpdate({
            doseId,
            claimToken,
            dispatchRowId: dispatchRow.id,
            fields: {
              status: 'dispatched',
              notification_id: dispatchRow.notification_id,
              attempts: dispatchRow.attempts > 0 ? dispatchRow.attempts : nextAttempts,
              last_error: null,
              dispatched_at: nowIso,
            },
            context: 'recording recovered dispatched state',
          });

          if (!saveRes.ok) {
            return {
              ok: false,
              fencedOut: saveRes.fencedOut,
              notificationId: dispatchRow.notification_id,
              error: saveRes.error,
            };
          }

          return { ok: true, notificationId: dispatchRow.notification_id };
        }

        const pendingOrFailed = refreshedLogs.filter(
          (l: any) => l.status !== 'delivered' && l.status !== 'simulated_test_mode'
        );
        const errSummary =
          pendingOrFailed.map((l: any) => `${l.channel}: ${l.error_message || l.status}`).join('; ') ||
          'Pending external outbox retry';

        const saveRes = await this.persistOverdueDispatchUpdate({
          doseId,
          claimToken,
          dispatchRowId: dispatchRow.id,
          fields: {
            status: 'failed',
            notification_id: dispatchRow.notification_id,
            attempts: nextAttempts,
            last_error: errSummary,
          },
          context: 'recording pending/failed channel state',
        });

        return {
          ok: false,
          fencedOut: saveRes.fencedOut,
          notificationId: dispatchRow.notification_id,
          error: saveRes.ok ? errSummary : `${errSummary} | ${saveRes.error}`,
        };
      }
    }

    // Narrow pre-dispatch race window after notification/delivery-log lookups
    const preDispatchClaim = await this.verifyActiveDoseClaim(doseId, claimToken);
    if (!preDispatchClaim.ok) {
      return preDispatchClaim;
    }

    try {
      const dispatchRes = await this.dispatchAlert(payload, syntheticCapability);
      const results = dispatchRes.results || [];
      const allChannelsSucceeded = results.length > 0 && results.every(r => r.success);

      if (allChannelsSucceeded) {
        const nowIso = new Date().toISOString();
        const saveRes = await this.persistOverdueDispatchUpdate({
          doseId,
          claimToken,
          dispatchRowId: dispatchRow.id,
          fields: {
            status: 'dispatched',
            notification_id: dispatchRes.notificationId,
            attempts: nextAttempts,
            last_error: null,
            dispatched_at: nowIso,
          },
          context: 'recording dispatched state',
        });

        if (!saveRes.ok) {
          return {
            ok: false,
            fencedOut: saveRes.fencedOut,
            notificationId: dispatchRes.notificationId,
            error: saveRes.error,
          };
        }

        return { ok: true, notificationId: dispatchRes.notificationId };
      }

      const failedMsgs = results
        .filter(r => !r.success)
        .map(r => `${r.channel}: ${r.error || 'Delivery failed'}`)
        .join('; ');
      const errMsg = failedMsgs || 'No notification channels succeeded';

      const saveRes = await this.persistOverdueDispatchUpdate({
        doseId,
        claimToken,
        dispatchRowId: dispatchRow.id,
        fields: {
          status: 'failed',
          notification_id: dispatchRes.notificationId || dispatchRow.notification_id || null,
          attempts: nextAttempts,
          last_error: errMsg,
        },
        context: 'recording failed dispatch state',
      });

      return {
        ok: false,
        fencedOut: saveRes.fencedOut,
        notificationId: dispatchRes.notificationId || dispatchRow.notification_id,
        error: saveRes.ok ? errMsg : `${errMsg} | ${saveRes.error}`,
      };
    } catch (dispatchErr: any) {
      if (dispatchErr?.message?.includes('[DATABASE MIGRATION REQUIRED]')) {
        throw dispatchErr;
      }
      const errMsg = dispatchErr?.message || 'Unexpected notification dispatch error';
      const saveRes = await this.persistOverdueDispatchUpdate({
        doseId,
        claimToken,
        dispatchRowId: dispatchRow.id,
        fields: {
          status: 'failed',
          notification_id: dispatchRow.notification_id || null,
          attempts: nextAttempts,
          last_error: errMsg,
        },
        context: 'recording exception dispatch failure state',
      });

      return {
        ok: false,
        fencedOut: saveRes.fencedOut,
        notificationId: dispatchRow.notification_id || null,
        error: saveRes.ok ? errMsg : `${errMsg} | ${saveRes.error}`,
      };
    }
  }

  /**
   * Main monitoring loop:
   * 1. Send Initial Reminders
   * 2. Send Follow-up Reminders
   * 3. Detect Expired Grace Periods -> Transition to Overdue -> Alert Caretakers!
   */
  public async processMedicationChecks(testScope?: MedicationCheckTestScope): Promise<void> {
    const now = new Date();
    const nowIso = now.toISOString();
    const scopedPatientIds = testScope?.patientIds;
    const syntheticCapability = testScope?.syntheticCapability;

    if (syntheticCapability && !isValidTrustedSyntheticCapability(syntheticCapability)) {
      throw new Error('[SECURITY REJECTION] Invalid synthetic capability supplied to processMedicationChecks.');
    }

    // -------------------------------------------------------------
    // Step 1: Initial Reminders (scheduled_timestamp <= now, initial_reminder_sent = false)
    // -------------------------------------------------------------
    let initialQuery = this.client
      .from('scheduled_doses')
      .select(`
        id,
        patient_id,
        medicine_id,
        scheduled_time,
        dose_quantity,
        status,
        medicines (name, prescribed_dosage, food_timing)
      `)
      .eq('status', 'pending')
      .eq('initial_reminder_sent', false)
      .lte('scheduled_timestamp', nowIso);

    if (scopedPatientIds && scopedPatientIds.length > 0) {
      initialQuery = initialQuery.in('patient_id', scopedPatientIds);
    }

    const { data: initialDue, error: initErr } = await initialQuery.limit(50);

    if (!initErr && initialDue && initialDue.length > 0) {
      for (const dose of initialDue) {
        const med = (dose as any).medicines;
        const medName = med?.name || 'Medicine';
        const dosage = med?.prescribed_dosage || '';
        const food = med?.food_timing ? `(${med.food_timing.replace('_', ' ')})` : '';

        // Atomic database claim: only proceed if initial_reminder_sent is STILL false.
        // In a multi-instance deployment, this atomic conditional update acts as a distributed row-level lock.
        const { data: claimed, error: claimErr } = await this.client
          .from('scheduled_doses')
          .update({ initial_reminder_sent: true })
          .eq('id', dose.id)
          .eq('initial_reminder_sent', false)
          .select('id');

        if (claimErr || !claimed || claimed.length === 0) {
          // Another instance or thread already claimed and sent this reminder
          continue;
        }

        try {
          await this.dispatchAlert(
            {
              recipientId: dose.patient_id,
              patientId: dose.patient_id,
              doseId: dose.id,
              medicineId: dose.medicine_id,
              type: 'initial_reminder',
              title: `Time to take ${medName}`,
              message: `It is time for your scheduled medicine: ${medName} ${dosage} ${food}. Please take it and mark as taken in MediTrack.`,
              severity: 'info',
            },
            syntheticCapability
          );
        } catch (notifErr: any) {
          console.error(`[Scheduler] Failed to queue initial reminder for dose ${dose.id}:`, notifErr.message);
          // Rollback atomic claim so scheduler retries on subsequent cycle
          await this.client
            .from('scheduled_doses')
            .update({ initial_reminder_sent: false })
            .eq('id', dose.id);
          if (notifErr?.message?.includes('[DATABASE MIGRATION REQUIRED]')) {
            throw notifErr;
          }
        }
      }
    }

    // -------------------------------------------------------------
    // Step 2: Follow-up Reminders (15 mins after scheduled time, follow_up_reminder_sent = false)
    // -------------------------------------------------------------
    const fifteenMinsAgo = new Date(now.getTime() - 15 * 60 * 1000).toISOString();

    let followUpQuery = this.client
      .from('scheduled_doses')
      .select(`
        id,
        patient_id,
        medicine_id,
        scheduled_time,
        medicines (name, prescribed_dosage)
      `)
      .eq('status', 'pending')
      .eq('initial_reminder_sent', true)
      .eq('follow_up_reminder_sent', false)
      .lte('scheduled_timestamp', fifteenMinsAgo);

    if (scopedPatientIds && scopedPatientIds.length > 0) {
      followUpQuery = followUpQuery.in('patient_id', scopedPatientIds);
    }

    const { data: followUpsDue } = await followUpQuery.limit(50);

    if (followUpsDue && followUpsDue.length > 0) {
      for (const dose of followUpsDue) {
        const medName = (dose as any).medicines?.name || 'Medicine';

        // Atomic database claim: only proceed if follow_up_reminder_sent is STILL false.
        const { data: claimed, error: claimErr } = await this.client
          .from('scheduled_doses')
          .update({ follow_up_reminder_sent: true })
          .eq('id', dose.id)
          .eq('follow_up_reminder_sent', false)
          .select('id');

        if (claimErr || !claimed || claimed.length === 0) {
          // Another instance already claimed and sent this follow-up reminder
          continue;
        }

        try {
          await this.dispatchAlert(
            {
              recipientId: dose.patient_id,
              patientId: dose.patient_id,
              doseId: dose.id,
              medicineId: dose.medicine_id,
              type: 'follow_up_reminder',
              title: `Follow-up: Did you take ${medName}?`,
              message: `Friendly reminder: Your scheduled ${medName} was due at ${dose.scheduled_time}. If you haven't taken it yet, please take it now and mark it in MediTrack.`,
              severity: 'warning',
            },
            syntheticCapability
          );
        } catch (notifErr: any) {
          console.error(`[Scheduler] Failed to queue follow-up reminder for dose ${dose.id}:`, notifErr.message);
          // Rollback atomic claim so scheduler retries on subsequent cycle
          await this.client
            .from('scheduled_doses')
            .update({ follow_up_reminder_sent: false })
            .eq('id', dose.id);
          if (notifErr?.message?.includes('[DATABASE MIGRATION REQUIRED]')) {
            throw notifErr;
          }
        }
      }
    }

    // -------------------------------------------------------------
    // Step 3: Grace Period Expired -> Overdue Transition + Reliable Per-Recipient Alerts
    //
    // Delivery & Reliability Semantics:
    // - Uses database-backed CAS claims (`overdue_claim_token`, `overdue_alert_state = 'processing'`)
    //   and unique per-recipient tracking (`overdue_alert_dispatches(dose_id, recipient_id, recipient_role)`).
    // - Never marks `caretaker_alert_sent = true` or `overdue_alert_state = 'completed'` prematurely.
    // - Never auto-marks any dose as `taken`.
    // - Retries pick up `overdue_alert_state` in ('pending', 'partial_failure') or stalled 'processing'
    //   beyond `overdueStallTimeoutMs`, skipping recipients already marked 'dispatched'.
    // -------------------------------------------------------------
    const overdueSelectColumns = `
      id,
      patient_id,
      medicine_id,
      scheduled_time,
      grace_period_expires_at,
      status,
      caretaker_alert_sent,
      overdue_alert_state,
      patient_overdue_alert_sent,
      overdue_processing_started_at,
      overdue_worker_id,
      overdue_claim_token,
      medicines (name, prescribed_dosage, food_timing),
      patient:profiles!scheduled_doses_patient_id_fkey (
        full_name,
        phone,
        timezone,
        emergency_contact_phone
      )
    `;

    let pendingOverdueQuery = this.client
      .from('scheduled_doses')
      .select(overdueSelectColumns)
      .eq('status', 'pending')
      .lte('grace_period_expires_at', nowIso);

    let retryOverdueQuery = this.client
      .from('scheduled_doses')
      .select(overdueSelectColumns)
      .eq('status', 'overdue')
      .neq('overdue_alert_state', 'completed');

    if (scopedPatientIds && scopedPatientIds.length > 0) {
      pendingOverdueQuery = pendingOverdueQuery.in('patient_id', scopedPatientIds);
      retryOverdueQuery = retryOverdueQuery.in('patient_id', scopedPatientIds);
    }

    const [{ data: pendingExpiredDoses, error: pendingOverdueErr }, { data: incompleteOverdueDoses, error: retryOverdueErr }] =
      await Promise.all([pendingOverdueQuery.limit(50), retryOverdueQuery.limit(50)]);

    this.assertOverdueSchemaAvailable(pendingOverdueErr, 'querying pending expired doses');
    this.assertOverdueSchemaAvailable(retryOverdueErr, 'querying incomplete overdue doses');

    if (pendingOverdueErr) {
      console.error('[Scheduler] Error querying pending expired doses:', pendingOverdueErr.message);
    }
    if (retryOverdueErr) {
      console.error('[Scheduler] Error querying incomplete overdue doses:', retryOverdueErr.message);
    }

    const candidateMap = new Map<string, any>();
    for (const d of pendingExpiredDoses || []) {
      if (d?.id) candidateMap.set(d.id, d);
    }
    for (const d of incompleteOverdueDoses || []) {
      if (d?.id && !candidateMap.has(d.id)) candidateMap.set(d.id, d);
    }

    for (const candidateDose of candidateMap.values()) {
      const claim = await this.claimOverdueDose(candidateDose, nowIso);
      if (!claim) {
        continue;
      }

      const { claimToken } = claim;
      const dose = { ...candidateDose, ...claim.dose };
      const med = (dose as any).medicines;
      const patient = (dose as any).patient;
      const medName = med?.name || 'Medicine';
      const patientName = patient?.full_name || 'Your patient';

      try {
        // Load existing per-recipient overdue dispatch records for idempotent retry/recovery
        const { data: existingDispatches, error: dispatchFetchErr } = await this.client
          .from('overdue_alert_dispatches')
          .select('*')
          .eq('dose_id', dose.id);

        this.assertOverdueSchemaAvailable(dispatchFetchErr, 'fetching overdue_alert_dispatches');
        if (dispatchFetchErr) {
          throw new Error(`Failed loading overdue dispatch tracking: ${dispatchFetchErr.message}`);
        }

        const dispatchByRoleRecipient = new Map<string, any>();
        for (const row of existingDispatches || []) {
          dispatchByRoleRecipient.set(`${row.recipient_role}:${row.recipient_id}`, row);
        }

        const errorMessages: string[] = [];

        // 1. Dispatch or verify patient overdue alert
        const patientOutcome = await this.ensureAndDispatchOverdueRecipient({
          doseId: dose.id,
          recipientId: dose.patient_id,
          recipientRole: 'patient',
          payload: {
            recipientId: dose.patient_id,
            patientId: dose.patient_id,
            recipientRole: 'patient',
            doseId: dose.id,
            medicineId: dose.medicine_id,
            type: 'caretaker_overdue_alert',
            title: `OVERDUE MEDICATION: ${medName}`,
            message: `Grace period expired for ${medName} scheduled at ${dose.scheduled_time}. Your caretakers have been notified.`,
            severity: 'critical',
          },
          existingRow: dispatchByRoleRecipient.get(`patient:${dose.patient_id}`),
          syntheticCapability,
          claimToken,
        });

        if (patientOutcome.fencedOut) {
          continue;
        }
        if (!patientOutcome.ok && patientOutcome.error) {
          errorMessages.push(`patient(${dose.patient_id}): ${patientOutcome.error}`);
        }

        // 2. Fetch authorized caretakers and dispatch per-caretaker overdue alerts independently
        const { data: caretakers, error: caretakerFetchErr } = await this.client
          .from('patient_caretaker_relationships')
          .select(`
            caretaker_id,
            caretaker_permissions (
              permission_level,
              can_receive_overdue_alerts,
              notification_channels
            )
          `)
          .eq('patient_id', dose.patient_id)
          .eq('status', 'accepted');

        let eligibleCaretakers = 0;
        let dispatchedCaretakers = 0;
        let caretakerFetchSucceeded = true;
        let fencedOutDuringCaretaker = false;

        if (caretakerFetchErr) {
          caretakerFetchSucceeded = false;
          errorMessages.push(`caretaker_lookup: ${caretakerFetchErr.message}`);
        } else if (caretakers && caretakers.length > 0) {
          const seenCaretakers = new Set<string>();
          for (const c of caretakers) {
            if (!c.caretaker_id || seenCaretakers.has(c.caretaker_id)) continue;
            const rawPerms = (c as any).caretaker_permissions;
            const perms = Array.isArray(rawPerms) ? rawPerms[0] : rawPerms;
            if (!perms?.can_receive_overdue_alerts) continue;

            seenCaretakers.add(c.caretaker_id);
            eligibleCaretakers++;

            const alertMessage =
`MEDICATION ALERT

A scheduled medicine has not been confirmed as taken.

Patient: ${patientName}
Medicine: ${medName} (${med?.prescribed_dosage || ''})
Scheduled Time: ${dose.scheduled_time}
Grace Period Expired: ${formatTimeInTimezone(new Date(dose.grace_period_expires_at), patient?.timezone || 'Asia/Kolkata')}
Current Status: Unconfirmed

Please contact the patient to verify.`;

            const ctOutcome = await this.ensureAndDispatchOverdueRecipient({
              doseId: dose.id,
              recipientId: c.caretaker_id,
              recipientRole: 'caretaker',
              payload: {
                recipientId: c.caretaker_id,
                patientId: dose.patient_id,
                recipientRole: 'caretaker',
                doseId: dose.id,
                medicineId: dose.medicine_id,
                type: 'caretaker_overdue_alert',
                title: `URGENT: ${patientName} has unconfirmed medicine (${medName})`,
                message: alertMessage,
                severity: 'critical',
                channelsOverride: perms.notification_channels,
              },
              existingRow: dispatchByRoleRecipient.get(`caretaker:${c.caretaker_id}`),
              syntheticCapability,
              claimToken,
            });

            if (ctOutcome.fencedOut) {
              fencedOutDuringCaretaker = true;
              break;
            }

            if (ctOutcome.ok) {
              dispatchedCaretakers++;
            } else if (ctOutcome.error) {
              errorMessages.push(`caretaker(${c.caretaker_id}): ${ctOutcome.error}`);
            }
          }
        }

        if (fencedOutDuringCaretaker) {
          continue;
        }

        const patientDone = Boolean(patientOutcome.ok);
        const allCaretakersDone =
          caretakerFetchSucceeded &&
          (eligibleCaretakers === 0 || dispatchedCaretakers === eligibleCaretakers);
        const caretakerAlertSentFlag =
          caretakerFetchSucceeded &&
          eligibleCaretakers > 0 &&
          dispatchedCaretakers === eligibleCaretakers;
        const finalAlertState =
          patientDone && allCaretakersDone ? 'completed' : 'partial_failure';

        // 3. Fenced state finalization: succeeds ONLY if claim_token still matches and dose is still 'overdue'
        const { data: finalizedRows, error: finalizeErr } = await this.client
          .from('scheduled_doses')
          .update({
            patient_overdue_alert_sent: patientDone,
            caretaker_alert_sent: caretakerAlertSentFlag,
            overdue_alert_state: finalAlertState,
            overdue_processing_started_at: null,
            overdue_last_error: errorMessages.length > 0 ? errorMessages.join(' | ').slice(0, 500) : null,
          })
          .eq('id', dose.id)
          .eq('status', 'overdue')
          .eq('overdue_claim_token', claimToken)
          .select('id');

        if (finalizeErr) {
          console.error(`[Scheduler] Failed finalizing overdue dose ${dose.id}:`, finalizeErr.message);
        } else if (!finalizedRows || finalizedRows.length === 0) {
          console.warn(
            `[Scheduler] Fenced out during overdue dose finalization for ${dose.id} (claim_token=${claimToken}).`
          );
        }
      } catch (doseErr: any) {
        if (doseErr?.message?.includes('[DATABASE MIGRATION REQUIRED]')) {
          throw doseErr;
        }
        console.error(`[Scheduler] Error processing overdue dose ${dose.id}:`, doseErr?.message || doseErr);
        const { error: relErr } = await this.client
          .from('scheduled_doses')
          .update({
            overdue_alert_state: 'partial_failure',
            overdue_processing_started_at: null,
            overdue_last_error: (doseErr?.message || 'Unexpected overdue processing failure').slice(0, 500),
          })
          .eq('id', dose.id)
          .eq('status', 'overdue')
          .eq('overdue_claim_token', claimToken)
          .select('id');
        if (relErr) {
          console.error(`[Scheduler] Failed releasing claim for overdue dose ${dose.id}:`, relErr.message);
        }
      }
    }
  }
}

export const medicationScheduler = new MedicationScheduler();

