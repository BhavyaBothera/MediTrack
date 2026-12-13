import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  assertSafeExecutionEnvironment,
  extractProjectRef,
  validateAndExtractSupabaseUrl
} from '../utils/environmentGuard';
import { supabaseAdmin } from '../config/supabase';
import {
  deriveAndValidateDatabaseTarget,
  assertNonDestructiveSql,
  removeSqlComments,
  sanitizeErrorMessage,
  ensureSchemaMigrationsTable,
  getAppliedMigrationVersions,
  runMigrations,
  inspectMigration005DuplicatePreflightRest,
  auditRemoteMigrationsPg,
  runRemoteMigrationAudit,
  AppliedMigration,
  run
} from './migrate';
import { InAppProvider } from '../notifications/inAppProvider';
import { NotificationProvider } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  buildTrustedSyntheticOutboxFlags,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
} from '../notifications/syntheticTestBoundary';
import { createMockSupabaseClient } from './helpers/mockSupabaseClient';
import { env } from '../config/env';

export interface CleanupFixturesParams {
  overdueDispatchIds?: string[];
  doseIds?: string[];
  scheduleIds?: string[];
  medicineIds?: string[];
  deliveryLogIds?: string[];
  notificationIds?: string[];
  authUserId?: string;
  client?: any;
}

export interface CleanupResult {
  success: boolean;
  cleanedCount: number;
  errors: string[];
}

/**
 * Deterministically cleans up synthetic test fixtures across all touched tables/resources.
 * Fails closed and records granular resource-attributed error messages.
 */
export async function cleanupSyntheticTestFixtures(params: CleanupFixturesParams): Promise<CleanupResult> {
  const client = params.client || supabaseAdmin;
  const errors: string[] = [];
  let cleanedCount = 0;

  async function deleteIds(resourceLabel: string, table: string, ids?: string[]) {
    if (!ids || ids.length === 0) return;
    for (const id of ids) {
      try {
        const { error } = await client.from(table).delete().eq('id', id);
        if (error) {
          errors.push(`[RESOURCE: ${resourceLabel}] Failed deleting ${id}: ${error.message}`);
        } else {
          cleanedCount++;
        }
      } catch (e: any) {
        errors.push(`[RESOURCE: ${resourceLabel}] Exception deleting ${id}: ${e.message}`);
      }
    }
  }

  // 0. Clean up overdue dispatch / dose / schedule / medicine fixtures if present
  await deleteIds('overdue_alert_dispatch', 'overdue_alert_dispatches', params.overdueDispatchIds);
  await deleteIds('scheduled_dose', 'scheduled_doses', params.doseIds);
  await deleteIds('medication_schedule', 'medication_schedules', params.scheduleIds);
  await deleteIds('medicine', 'medicines', params.medicineIds);

  // 1. Clean up delivery logs
  await deleteIds('delivery_log', 'notification_delivery_logs', params.deliveryLogIds);

  // 2. Clean up notifications
  await deleteIds('notification', 'notifications', params.notificationIds);

  // 3. Clean up profile and auth user
  if (params.authUserId) {
    try {
      const { error: profileErr } = await client.from('profiles').delete().eq('id', params.authUserId);
      if (profileErr) {
        errors.push(`[RESOURCE: profile] Failed deleting profile ${params.authUserId}: ${profileErr.message}`);
      } else {
        cleanedCount++;
      }
    } catch (e: any) {
      errors.push(`[RESOURCE: profile] Exception deleting profile ${params.authUserId}: ${e.message}`);
    }

    try {
      if (client.auth?.admin?.deleteUser) {
        const { error: authErr } = await client.auth.admin.deleteUser(params.authUserId);
        if (authErr) {
          errors.push(`[RESOURCE: auth_user] Failed deleting auth user ${params.authUserId}: ${authErr.message}`);
        } else {
          cleanedCount++;
        }
      }
    } catch (e: any) {
      errors.push(`[RESOURCE: auth_user] Exception deleting auth user ${params.authUserId}: ${e.message}`);
    }
  }

  return {
    success: errors.length === 0,
    cleanedCount,
    errors,
  };
}

export function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

export interface LiveGateHandlers {
  assertPass: (title: string, details?: string) => void;
  assertFail: (title: string, details?: string) => void;
  assertIncomplete: (title: string, reason: string) => void;
  approvedRef: string;
}

export function evaluateMigrationReleaseGateOutcome(params: {
  passed: number;
  failed: number;
  incomplete: number;
  isOfflineMode: boolean;
}): { approved: boolean; exitCode: number; status: 'PASSED' | 'OFFLINE_NOT_LIVE_VERIFIED' | 'FAILED' } {
  if (params.failed > 0 || params.passed === 0) {
    return { approved: false, exitCode: 1, status: 'FAILED' };
  }
  if (params.isOfflineMode) {
    return { approved: false, exitCode: 0, status: 'OFFLINE_NOT_LIVE_VERIFIED' };
  }
  if (params.incomplete > 0) {
    return { approved: false, exitCode: 1, status: 'FAILED' };
  }
  return { approved: true, exitCode: 0, status: 'PASSED' };
}

const REQUIRED_SCHEDULED_DOSES_003_COLUMNS = [
  'overdue_alert_state',
  'patient_overdue_alert_sent',
  'overdue_processing_started_at',
  'overdue_worker_id',
  'overdue_claim_token',
  'overdue_last_error',
] as const;

const REQUIRED_OVERDUE_DISPATCH_003_COLUMNS = [
  'id',
  'dose_id',
  'recipient_id',
  'recipient_role',
  'status',
  'notification_id',
  'attempts',
  'last_error',
  'dispatched_at',
  'created_at',
  'updated_at',
] as const;

/**
 * Verifies live Supabase schema objects required for migrations 001, 002, and 003.
 * Never counts local migration files or mock suites as live verification.
 */
export async function runLiveSchemaVerificationGate(
  client: any,
  handlers: LiveGateHandlers,
  options?: { isOfflineMode?: boolean; quiet?: boolean }
): Promise<void> {
  const { assertPass, assertFail, assertIncomplete, approvedRef } = handlers;
  const isOfflineMode = Boolean(options?.isOfflineMode);
  const quiet = Boolean(options?.quiet);

  if (isOfflineMode) {
    if (!quiet) {
      console.warn('\n⚠️  [OFFLINE MODE] --offline specified: Live Supabase database checks did NOT execute.');
      console.warn('⚠️  Result will be explicitly marked NOT LIVE-VERIFIED with 8 INCOMPLETE checks.\n');
    }

    const offlineReason = 'Offline mode requested (--offline); live Supabase verification skipped (NOT LIVE-VERIFIED)';
    assertIncomplete('Live Check 5.1: Database/API network reachability', offlineReason);
    assertIncomplete('Live Check 5.2: Column notification_delivery_logs.idempotency_key exists on live database', offlineReason);
    assertIncomplete('Live Check 5.3: Actual database uniqueness enforcement with code 23505 on live database', offlineReason);
    assertIncomplete('Live Check 5.5: Migration 003 required columns on scheduled_doses exist on live database', offlineReason);
    assertIncomplete('Live Check 5.6: Migration 003 table public.overdue_alert_dispatches and required columns exist on live database', offlineReason);
    assertIncomplete('Live Check 5.7: Unique constraint uq_overdue_dose_recipient_role enforced on live database', offlineReason);
    assertIncomplete('Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch enforces atomic claim fencing on live database', offlineReason);
    assertIncomplete('Live Check 5.10: Migration 005 notification & in-app idempotency schema and RPCs verified on live database', offlineReason);
    assertIncomplete('Live Check 5.11: Migration 005 read-only duplicate (notification_id, channel) preflight scan on live database', offlineReason);
    return;
  }

  let liveNetworkReachable = false;
  let liveUnreachableReason = '';

  // Check 5.1: Database / API network reachability probe
  try {
    const { error: pingErr } = await client
      .from('notification_delivery_logs')
      .select('id')
      .limit(1);

    if (pingErr) {
      const errCause = (pingErr as any).cause;
      liveUnreachableReason = errCause?.code
        ? `${pingErr.message} (${errCause.code})`
        : pingErr.message || 'Database probe error';
    } else {
      liveNetworkReachable = true;
    }
  } catch (netErr: any) {
    const errCause = netErr?.cause;
    liveUnreachableReason = errCause?.code
      ? `${netErr.message} (${errCause.code})`
      : netErr.message || 'Network unreachable';
  }

  if (!liveNetworkReachable) {
    if (!quiet) {
      console.warn(`\n⚠️  [LIVE DATABASE UNAVAILABLE] Host "${approvedRef}.supabase.co" could not be reached (${liveUnreachableReason}).`);
      console.warn(`⚠️  In accordance with MediTrack release policy, unexecuted live database checks are recorded as INCOMPLETE.\n`);
    }

    const unreachableReason = `Live Supabase host ${approvedRef}.supabase.co is unreachable (${liveUnreachableReason})`;
    assertIncomplete('Live Check 5.1: Database/API network reachability', unreachableReason);
    assertIncomplete('Live Check 5.2: Column notification_delivery_logs.idempotency_key exists on live database', unreachableReason);
    assertIncomplete('Live Check 5.3: Actual database uniqueness enforcement with code 23505 on live database', unreachableReason);
    assertIncomplete('Live Check 5.5: Migration 003 required columns on scheduled_doses exist on live database', unreachableReason);
    assertIncomplete('Live Check 5.6: Migration 003 table public.overdue_alert_dispatches and required columns exist on live database', unreachableReason);
    assertIncomplete('Live Check 5.7: Unique constraint uq_overdue_dose_recipient_role enforced on live database', unreachableReason);
    assertIncomplete('Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch enforces atomic claim fencing on live database', unreachableReason);
    assertIncomplete('Live Check 5.10: Migration 005 notification & in-app idempotency schema and RPCs verified on live database', unreachableReason);
    assertIncomplete('Live Check 5.11: Migration 005 read-only duplicate (notification_id, channel) preflight scan on live database', unreachableReason);
    return;
  }

  assertPass('Live Check 5.1: Database/API network reachability verified successfully');

  // Check 5.2: Live column existence (002_outbox_idempotency)
  const { error: colErr } = await client
    .from('notification_delivery_logs')
    .select('id, idempotency_key')
    .limit(1);

  if (!colErr) {
    assertPass('Live Check 5.2: Column notification_delivery_logs.idempotency_key exists on live database');
  } else {
    assertFail('Live Check 5.2: Column existence query failed', colErr.message);
  }

  // Check 5.3: Actual database uniqueness enforcement on notification_delivery_logs.idempotency_key
  {
    const syntheticId = crypto.randomUUID();
    const syntheticEmail = `synthetic_mig_test_${Date.now()}_${syntheticId.substring(0, 8)}@synthetic.invalid`;
    const testKey = `test_synthetic_idempotency_${Date.now()}_${crypto.randomUUID()}`;

    let createdAuthUserId = '';
    let testNotificationId = '';
    const insertedLogIds: string[] = [];
    const createdNotifIds005: string[] = [];
    let checked005 = false;

    try {
      const { data: userAuth, error: authErr } = await client.auth.admin.createUser({
        email: syntheticEmail,
        password: 'Password@123',
        email_confirm: true,
        user_metadata: { full_name: 'SYNTHETIC_TEST_PATIENT_DO_NOT_DISPATCH', role: 'patient' },
      });

      if (authErr || !userAuth?.user?.id) {
        throw new Error(`Failed to provision isolated synthetic auth user: ${authErr?.message || 'Missing user'}`);
      }
      createdAuthUserId = userAuth.user.id;

      const { error: profErr } = await client.from('profiles').insert({
        id: createdAuthUserId,
        email: syntheticEmail,
        full_name: 'SYNTHETIC_TEST_PATIENT_DO_NOT_DISPATCH',
        role: 'patient',
        timezone: 'Asia/Kolkata',
      });

      if (profErr) {
        throw new Error(`Failed to provision isolated synthetic profile: ${profErr.message}`);
      }

      const { data: notifRow, error: notifErr } = await client
        .from('notifications')
        .insert({
          recipient_id: createdAuthUserId,
          patient_id: createdAuthUserId,
          type: 'system',
          title: '[TEST ONLY - DO NOT DELIVER] Migration Safety Verification',
          message: '[TEST ONLY] Unique constraint verification probe',
          severity: 'info',
          status: 'read',
          scheduled_for: '2099-01-01T00:00:00.000Z',
        })
        .select('id')
        .single();

      if (notifErr || !notifRow?.id) {
        throw new Error(`Failed to create fenced test notification: ${notifErr?.message || 'Missing id'}`);
      }
      testNotificationId = notifRow.id;

      const liveMigCap = createTrustedSyntheticCapability('migration-safety-live-suite-5');
      const liveFlags1 = buildTrustedSyntheticOutboxFlags(testKey, testNotificationId, liveMigCap);

      const { data: firstLog, error: firstErr } = await client
        .from('notification_delivery_logs')
        .insert({
          notification_id: testNotificationId,
          channel: 'email',
          status: 'simulated_test_mode',
          idempotency_key: testKey,
          provider_response: { ...liveFlags1, idempotency_key: testKey },
        })
        .select('id')
        .single();

      if (firstErr || !firstLog?.id) {
        throw new Error(`First insert with unique idempotency key failed: ${firstErr?.message || 'Missing log id'}`);
      }
      insertedLogIds.push(firstLog.id);

      const { data: secondLog, error: secondErr } = await client
        .from('notification_delivery_logs')
        .insert({
          notification_id: testNotificationId,
          channel: 'email',
          status: 'simulated_test_mode',
          idempotency_key: testKey,
          provider_response: { ...liveFlags1, idempotency_key: testKey },
        })
        .select('id')
        .single();

      if (secondLog?.id) {
        insertedLogIds.push(secondLog.id);
      }

      const isUniqueViolation =
        secondErr &&
        (secondErr.code === '23505' ||
          secondErr.message?.includes('duplicate key') ||
          secondErr.message?.includes('violates unique constraint') ||
          secondErr.details?.includes('already exists'));

      if (isUniqueViolation) {
        assertPass('Live Check 5.3: PostgreSQL rejects duplicate idempotency_key with code 23505 on live database');
      } else {
        assertFail(
          'Live Check 5.3: Duplicate idempotency key not rejected by database constraint',
          secondErr?.message || `Second insert unexpectedly succeeded with log ID ${secondLog?.id}`
        );
      }

      // Check 5.10: Migration 005 notification & in-app idempotency schema and RPCs
      checked005 = true;
      const { error: notifColErr } = await client
        .from('notifications')
        .select('id, idempotency_key')
        .limit(1);

      if (notifColErr) {
        assertFail(
          'Live Check 5.10: Migration 005 column notifications.idempotency_key missing on live database',
          notifColErr.message
        );
      } else {
        const probe005Key = `probe_005_${Date.now()}_${syntheticId.substring(0, 8)}`;
        const { data: r1, error: r1Err } = await client.rpc('create_or_get_idempotent_notification', {
          p_recipient_id: createdAuthUserId,
          p_patient_id: createdAuthUserId,
          p_type: 'system',
          p_title: '[TEST ONLY] 005 Original Title',
          p_message: 'Original body',
          p_severity: 'info',
          p_status: 'queued',
          p_idempotency_key: probe005Key,
        });

        const row1 = Array.isArray(r1) ? r1[0] : r1;
        if (row1?.notification_id) {
          createdNotifIds005.push(row1.notification_id);
        }

        if (r1Err || !row1?.created || !row1?.notification_id) {
          assertFail(
            'Live Check 5.10: Migration 005 RPC create_or_get_idempotent_notification missing or failed',
            r1Err?.message || JSON.stringify(row1)
          );
        } else {
          const { data: r2, error: r2Err } = await client.rpc('create_or_get_idempotent_notification', {
            p_recipient_id: createdAuthUserId,
            p_patient_id: createdAuthUserId,
            p_type: 'system',
            p_title: '[TEST ONLY] 005 Conflicting Overwrite Attempt',
            p_message: 'Overwrite body',
            p_severity: 'critical',
            p_status: 'failed',
            p_idempotency_key: probe005Key,
          });
          const row2 = Array.isArray(r2) ? r2[0] : r2;

          const claimToken005 = `probe_inapp_claim_${syntheticId.substring(0, 8)}`;
          const { data: c1, error: c1Err } = await client.rpc('claim_or_create_in_app_delivery', {
            p_notification_id: row1.notification_id,
            p_idempotency_key: `${probe005Key}:in_app`,
            p_worker_id: 'probe-worker-1',
            p_claim_token: claimToken005,
            p_provider_response: { isSynthetic: true, isTestMode: true },
            p_max_attempts: 3,
            p_stall_timeout_ms: 300000,
          });
          const cRow1 = Array.isArray(c1) ? c1[0] : c1;
          if (cRow1?.log_id) {
            insertedLogIds.push(cRow1.log_id);
          }

          let cRow2: any = null;
          let c2Err: any = null;
          let dupChanErr: any = null;
          if (!c1Err && cRow1?.log_id && cRow1?.action === 'execute') {
            await client
              .from('notification_delivery_logs')
              .update({ status: 'simulated_test_mode', attempts: 1 })
              .eq('id', cRow1.log_id);

            const dupInAppRes = await client.rpc('claim_or_create_in_app_delivery', {
              p_notification_id: row1.notification_id,
              p_idempotency_key: `${probe005Key}:in_app`,
              p_worker_id: 'probe-worker-2',
              p_claim_token: `${claimToken005}_2`,
              p_provider_response: { isSynthetic: true, isTestMode: true },
              p_max_attempts: 3,
              p_stall_timeout_ms: 300000,
            });
            c2Err = dupInAppRes.error;
            cRow2 = Array.isArray(dupInAppRes.data) ? dupInAppRes.data[0] : dupInAppRes.data;

            const rawDupChan = await client.from('notification_delivery_logs').insert({
              notification_id: row1.notification_id,
              channel: 'in_app',
              status: 'simulated_test_mode',
              idempotency_key: `distinct_inapp_${probe005Key}`,
            });
            if (rawDupChan.data && Array.isArray(rawDupChan.data) && rawDupChan.data[0]?.id) {
              insertedLogIds.push(rawDupChan.data[0].id);
            }
            dupChanErr = rawDupChan.error;
          }

          const recoveredOriginalNoOverwrite =
            !r2Err &&
            row2?.created === false &&
            row2?.notification_id === row1.notification_id &&
            row2?.notification?.title === '[TEST ONLY] 005 Original Title';

          const inAppIdempVerified =
            !c1Err &&
            cRow1?.action === 'execute' &&
            !c2Err &&
            cRow2?.action === 'already_delivered' &&
            cRow2?.log_id === cRow1.log_id &&
            dupChanErr &&
            (dupChanErr.code === '23505' ||
              dupChanErr.message?.includes('duplicate key') ||
              dupChanErr.message?.includes('uq_deliv_logs_notif_channel'));

          if (recoveredOriginalNoOverwrite && inAppIdempVerified) {
            assertPass(
              'Live Check 5.10: Migration 005 notification & in-app idempotency schema and RPCs verified on live database'
            );
          } else {
            assertFail(
              'Live Check 5.10: Migration 005 idempotency verification failed',
              JSON.stringify({
                r2Err: r2Err?.message,
                row2Created: row2?.created,
                titlePreserved: row2?.notification?.title,
                c1Err: c1Err?.message,
                cRow1Action: cRow1?.action,
                c2Err: c2Err?.message,
                cRow2Action: cRow2?.action,
                dupChanErr: dupChanErr?.code || dupChanErr?.message,
              })
            );
          }
        }
      }
    } catch (testErr: any) {
      assertIncomplete('Live Check 5.3: Safe synthetic isolation could not be established', testErr.message);
      if (!checked005) {
        assertIncomplete('Live Check 5.10: Migration 005 verification skipped due to synthetic setup error', testErr.message);
      }
    } finally {
      const cleanupResult = await cleanupSyntheticTestFixtures({
        deliveryLogIds: insertedLogIds,
        notificationIds: [...(testNotificationId ? [testNotificationId] : []), ...createdNotifIds005],
        authUserId: createdAuthUserId,
        client,
      });

      if (!cleanupResult.success) {
        if (!quiet) {
          console.error(`\n🚨 [CLEANUP FAILURE] Synthetic fixture cleanup failed for resources:\n${cleanupResult.errors.join('\n')}\n`);
        }
        assertFail('Live Check 5.4: Synthetic test fixture cleanup failed', cleanupResult.errors.join('; '));
      } else if (cleanupResult.cleanedCount > 0) {
        assertPass('Live Check 5.4: Synthetic test fixtures cleaned up completely across all resources with zero errors');
      }
    }
  }

  // Check 5.11: Mandatory read-only duplicate (notification_id, channel) preflight scan on live DB
  try {
    const preflightReport = await inspectMigration005DuplicatePreflightRest(client);
    if (preflightReport.clean) {
      assertPass(
        `Live Check 5.11: Migration 005 read-only duplicate preflight clean (${preflightReport.totalRowsScanned ?? 0} delivery log row(s) scanned, 0 duplicate (notification_id, channel) groups)`
      );
    } else {
      assertFail(
        'Live Check 5.11: Migration 005 read-only duplicate preflight detected unresolved (notification_id, channel) duplicates',
        JSON.stringify({
          duplicateGroupCount: preflightReport.duplicateGroupCount,
          totalExtraDuplicateRows: preflightReport.totalExtraDuplicateRows,
          sampleGroups: preflightReport.duplicateGroups.slice(0, 10),
        })
      );
    }
  } catch (preflightErr: any) {
    assertFail(
      'Live Check 5.11: Migration 005 read-only duplicate preflight scan failed',
      preflightErr?.message || String(preflightErr)
    );
  }

  // Check 5.5: Mandatory read-only schema inspection of scheduled_doses Migration 003 columns
  let scheduledDoses003Ok = false;
  const { error: sched003Err } = await client
    .from('scheduled_doses')
    .select(`id, ${REQUIRED_SCHEDULED_DOSES_003_COLUMNS.join(', ')}`)
    .limit(1);

  if (!sched003Err) {
    scheduledDoses003Ok = true;
    assertPass(
      `Live Check 5.5: All ${REQUIRED_SCHEDULED_DOSES_003_COLUMNS.length} migration 003 columns exist on scheduled_doses`
    );
  } else {
    const missingCols: string[] = [];
    for (const col of REQUIRED_SCHEDULED_DOSES_003_COLUMNS) {
      const { error: singleColErr } = await client.from('scheduled_doses').select(col).limit(1);
      if (singleColErr) {
        missingCols.push(`${col} (${singleColErr.message})`);
      }
    }
    assertFail(
      'Live Check 5.5: Migration 003 columns missing or unreadable on live public.scheduled_doses',
      missingCols.length > 0 ? missingCols.join('; ') : sched003Err.message
    );
  }

  // Check 5.6: Mandatory read-only schema inspection of public.overdue_alert_dispatches table & columns
  let overdueTable003Ok = false;
  const { error: dispTableErr } = await client
    .from('overdue_alert_dispatches')
    .select(REQUIRED_OVERDUE_DISPATCH_003_COLUMNS.join(', '))
    .limit(1);

  if (!dispTableErr) {
    overdueTable003Ok = true;
    assertPass(
      'Live Check 5.6: Table public.overdue_alert_dispatches and all required columns exist on live database'
    );
  } else {
    assertFail(
      'Live Check 5.6: Migration 003 table public.overdue_alert_dispatches or required columns missing on live database',
      dispTableErr.message
    );
  }

  // Check 5.7: Unique constraint uq_overdue_dose_recipient_role on (dose_id, recipient_id, recipient_role)
  if (!scheduledDoses003Ok || !overdueTable003Ok) {
    assertFail(
      'Live Check 5.7: Unique constraint uq_overdue_dose_recipient_role cannot be verified (migration 003 schema missing on live database)',
      'Apply migration 003_overdue_alert_reliability.sql to the target database'
    );
    assertFail(
      'Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch cannot be verified (migration 003 schema missing on live database)',
      'Apply migrations 003_overdue_alert_reliability.sql and 004_overdue_dispatch_atomic_fencing.sql to the target database'
    );
    return;
  }

  {
    const syntheticId = crypto.randomUUID();
    const syntheticEmail = `synthetic_003_test_${Date.now()}_${syntheticId.substring(0, 8)}@synthetic.invalid`;
    let createdAuthUserId = '';
    const medicineIds: string[] = [];
    const scheduleIds: string[] = [];
    const doseIds: string[] = [];
    const overdueDispatchIds: string[] = [];
    let checked004Rpc = false;

    try {
      const { data: userAuth, error: authErr } = await client.auth.admin.createUser({
        email: syntheticEmail,
        password: 'Password@123',
        email_confirm: true,
        user_metadata: { full_name: 'SYNTHETIC_003_CONSTRAINT_PROBE', role: 'patient' },
      });
      if (authErr || !userAuth?.user?.id) {
        throw new Error(`Failed provisioning synthetic user for 003 probe: ${authErr?.message || 'Missing user id'}`);
      }
      createdAuthUserId = userAuth.user.id;

      const { error: profErr } = await client.from('profiles').insert({
        id: createdAuthUserId,
        email: syntheticEmail,
        full_name: 'SYNTHETIC_003_CONSTRAINT_PROBE',
        role: 'patient',
        timezone: 'Asia/Kolkata',
      });
      if (profErr) throw new Error(`Failed provisioning synthetic profile for 003 probe: ${profErr.message}`);

      const today = new Date().toISOString().split('T')[0];
      const { data: med, error: medErr } = await client
        .from('medicines')
        .insert({
          patient_id: createdAuthUserId,
          name: `[SYNTHETIC-003-PROBE] ${syntheticId.substring(0, 8)}`,
          medicine_type: 'tablet',
          prescribed_dosage: '10mg',
          units_per_intake: 1,
          frequency: 'once_daily',
          food_timing: 'after_food',
          start_date: today,
          status: 'active',
        })
        .select('id')
        .single();
      if (medErr || !med?.id) throw new Error(`Failed provisioning synthetic medicine for 003 probe: ${medErr?.message}`);
      medicineIds.push(med.id);

      const { data: sched, error: schedErr } = await client
        .from('medication_schedules')
        .insert({
          medicine_id: med.id,
          patient_id: createdAuthUserId,
          scheduled_time: '09:00:00',
          dose_quantity: 1,
          grace_period_minutes: 30,
          is_active: true,
        })
        .select('id')
        .single();
      if (schedErr || !sched?.id) throw new Error(`Failed provisioning synthetic schedule for 003 probe: ${schedErr?.message}`);
      scheduleIds.push(sched.id);

      const { data: dose, error: doseErr } = await client
        .from('scheduled_doses')
        .insert({
          schedule_id: sched.id,
          medicine_id: med.id,
          patient_id: createdAuthUserId,
          scheduled_date: today,
          scheduled_time: '09:00:00',
          scheduled_timestamp: new Date(Date.now() - 3600000).toISOString(),
          grace_period_expires_at: new Date(Date.now() - 1800000).toISOString(),
          dose_quantity: 1,
          status: 'overdue',
        })
        .select('id')
        .single();
      if (doseErr || !dose?.id) throw new Error(`Failed provisioning synthetic dose for 003 probe: ${doseErr?.message}`);
      doseIds.push(dose.id);

      const { data: firstDisp, error: firstDispErr } = await client
        .from('overdue_alert_dispatches')
        .insert({
          dose_id: dose.id,
          recipient_id: createdAuthUserId,
          recipient_role: 'patient',
          status: 'pending',
          attempts: 0,
        })
        .select('id')
        .single();

      if (firstDispErr || !firstDisp?.id) {
        throw new Error(`First overdue_alert_dispatches insert failed: ${firstDispErr?.message || 'Missing id'}`);
      }
      overdueDispatchIds.push(firstDisp.id);

      const { data: dupDisp, error: dupDispErr } = await client
        .from('overdue_alert_dispatches')
        .insert({
          dose_id: dose.id,
          recipient_id: createdAuthUserId,
          recipient_role: 'patient',
          status: 'pending',
          attempts: 0,
        })
        .select('id')
        .single();

      if (dupDisp?.id) {
        overdueDispatchIds.push(dupDisp.id);
      }

      const isUniqueViolation =
        dupDispErr &&
        (dupDispErr.code === '23505' ||
          dupDispErr.message?.includes('duplicate key') ||
          dupDispErr.message?.includes('violates unique constraint') ||
          dupDispErr.message?.includes('uq_overdue_dose_recipient_role'));

      if (isUniqueViolation) {
        assertPass(
          'Live Check 5.7: Unique constraint uq_overdue_dose_recipient_role rejects duplicate (dose_id, recipient_id, recipient_role) with code 23505'
        );
      } else {
        assertFail(
          'Live Check 5.7: Duplicate (dose_id, recipient_id, recipient_role) was NOT rejected by unique constraint',
          dupDispErr?.message || `Second insert unexpectedly succeeded with id ${dupDisp?.id}`
        );
      }

      // Check 5.9: Migration 004 atomic claim-fencing RPC exists and rejects stale tokens on live DB
      const activeClaimToken = `probe_claim_active_${syntheticId.substring(0, 8)}`;
      const staleClaimToken = `probe_claim_stale_${syntheticId.substring(0, 8)}`;
      const { error: claimSeedErr } = await client
        .from('scheduled_doses')
        .update({ overdue_claim_token: activeClaimToken })
        .eq('id', dose.id);

      checked004Rpc = true;
      if (claimSeedErr) {
        assertFail('Live Check 5.9: Failed seeding active claim token for RPC fencing probe', claimSeedErr.message);
      } else {
        const { data: staleData, error: staleRpcErr } = await client.rpc(
          'fenced_update_overdue_dispatch',
          {
            p_dose_id: dose.id,
            p_claim_token: staleClaimToken,
            p_dispatch_id: firstDisp.id,
            p_status: 'dispatched',
            p_attempts: 99,
            p_last_error: null,
            p_dispatched_at: new Date().toISOString(),
          }
        );

        if (staleRpcErr) {
          assertFail(
            'Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch missing or failed on live database',
            staleRpcErr.message
          );
        } else {
          const staleRow = Array.isArray(staleData) ? staleData[0] : staleData;
          const { data: postStaleDisp } = await client
            .from('overdue_alert_dispatches')
            .select('status')
            .eq('id', firstDisp.id)
            .single();

          const { data: activeData, error: activeRpcErr } = await client.rpc(
            'fenced_update_overdue_dispatch',
            {
              p_dose_id: dose.id,
              p_claim_token: activeClaimToken,
              p_dispatch_id: firstDisp.id,
              p_status: 'dispatched',
              p_attempts: 1,
              p_last_error: null,
              p_dispatched_at: new Date().toISOString(),
            }
          );
          const activeRow = Array.isArray(activeData) ? activeData[0] : activeData;

          if (
            !activeRpcErr &&
            staleRow?.fenced_out === true &&
            staleRow?.rows_updated === 0 &&
            postStaleDisp?.status === 'pending' &&
            activeRow?.fenced_out === false &&
            activeRow?.rows_updated === 1 &&
            activeRow?.updated_dispatch?.status === 'dispatched'
          ) {
            assertPass(
              'Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch exists and enforces atomic claim fencing on live database'
            );
          } else {
            assertFail(
              'Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch failed atomic fencing verification',
              JSON.stringify({ staleRow, postStaleDisp, activeRpcErr: activeRpcErr?.message, activeRow })
            );
          }
        }
      }
    } catch (probeErr: any) {
      assertFail('Live Check 5.7: Failed verifying uq_overdue_dose_recipient_role on live database', probeErr.message);
      if (!checked004Rpc) {
        assertFail(
          'Live Check 5.9: Migration 004 RPC public.fenced_update_overdue_dispatch could not be verified due to probe failure',
          probeErr.message
        );
      }
    } finally {
      const cleanup003 = await cleanupSyntheticTestFixtures({
        overdueDispatchIds,
        doseIds,
        scheduleIds,
        medicineIds,
        authUserId: createdAuthUserId,
        client,
      });

      if (!cleanup003.success) {
        if (!quiet) {
          console.error(`\n🚨 [CLEANUP FAILURE] 003 probe fixture cleanup failed:\n${cleanup003.errors.join('\n')}\n`);
        }
        assertFail('Live Check 5.8: Migration 003 probe fixture cleanup failed', cleanup003.errors.join('; '));
      } else if (cleanup003.cleanedCount > 0) {
        assertPass('Live Check 5.8: Migration 003 probe fixtures cleaned up completely with zero errors');
      }
    }
  }
}

assertSafeExecutionEnvironment('Migration Safety & Target Validation Test Suite');

async function runMigrationSafetyTests() {
  const isOfflineMode = process.argv.includes('--offline');

  console.log('========================================================================');
  console.log(' MEDITRACK – DATABASE MIGRATION SAFETY & TARGET VALIDATION TEST SUITE');
  console.log(
    isOfflineMode
      ? ' MODE: OFFLINE CHECKS ONLY (--offline) — RESULT IS NOT LIVE-VERIFIED'
      : ' MODE: FULL RELEASE GATE (MANDATORY LIVE SUPABASE VERIFICATION)'
  );
  console.log('========================================================================\n');

  let passed = 0;
  let failed = 0;
  let incomplete = 0;

  function assertPass(title: string, details?: string) {
    console.log(`[PASS] ${title}${details ? ` -> ${details}` : ''}`);
    passed++;
  }

  function assertFail(title: string, details?: string) {
    console.error(`[FAIL] ${title}${details ? ` -> ${details}` : ''}`);
    failed++;
  }

  function assertIncomplete(title: string, reason: string) {
    console.warn(`[INCOMPLETE] ${title} (Reason: ${reason})`);
    incomplete++;
  }

  const approvedRef = process.env.APPROVED_TEST_PROJECT_REF || extractProjectRef(process.env.SUPABASE_URL || '') || 'meditrack-staging-test-ref';
  const migrationsDir = path.resolve(__dirname, '../../migrations');

  // =========================================================================
  // SUITE 1: Strict SUPABASE_URL Validation & Client Pre-initialization Guards
  // =========================================================================
  console.log('\n--- SUITE 1: Strict SUPABASE_URL Validation & Pre-initialization Guards ---');

  // Test 1.1: Exact approved Supabase URL accepted
  try {
    const valid = validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`);
    if (valid.projectRef === approvedRef && valid.validatedUrl === `https://${approvedRef}.supabase.co`) {
      assertPass('URL Guard 1.1: Exact approved Supabase URL accepted', valid.validatedUrl);
    } else {
      assertFail('URL Guard 1.1: Validation mismatch', JSON.stringify(valid));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.1: Exact approved URL was unexpectedly rejected', err.message);
  }

  // Test 1.2: Wrong project URL rejected
  try {
    validateAndExtractSupabaseUrl('https://wrongproject.supabase.co');
    assertFail('URL Guard 1.2: Reject wrong project URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (
      err.message.includes('[DATABASE TARGET REJECTION]') ||
      err.message.includes('[CONFIGURATION REJECTION]') ||
      err.message.includes('[DATABASE TARGET MISMATCH]')
    ) {
      assertPass('URL Guard 1.2: Wrong project URL rejected with target rejection');
    } else {
      assertFail('URL Guard 1.2: Wrong project rejection error', err.message);
    }
  }

  // Test 1.3: Approved project reference on attacker domain rejected
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.attacker.com`);
    assertFail('URL Guard 1.3: Reject attacker domain', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Invalid SUPABASE_URL hostname')) {
      assertPass('URL Guard 1.3a: Approved project on attacker domain (ref.attacker.com) rejected');
    } else {
      assertFail('URL Guard 1.3a: Attacker domain rejection', err.message);
    }
  }

  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.example.org`);
    assertFail('URL Guard 1.3b: Reject example.org domain', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Invalid SUPABASE_URL hostname')) {
      assertPass('URL Guard 1.3b: Approved project on arbitrary domain (ref.example.org) rejected');
    } else {
      assertFail('URL Guard 1.3b: Arbitrary domain rejection', err.message);
    }
  }

  // Test 1.4: Prefix-spoofed hostname rejected
  try {
    validateAndExtractSupabaseUrl(`https://attacker-${approvedRef}.supabase.co`);
    assertFail('URL Guard 1.4: Reject prefix-spoofed hostname', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (
      err.message.includes('[DATABASE TARGET REJECTION]') ||
      err.message.includes('[CONFIGURATION REJECTION]') ||
      err.message.includes('[DATABASE TARGET MISMATCH]')
    ) {
      assertPass('URL Guard 1.4: Prefix-spoofed hostname (attacker-ref.supabase.co) rejected');
    } else {
      assertFail('URL Guard 1.4: Prefix-spoofed hostname rejection', err.message);
    }
  }

  // Test 1.5: Insecure HTTP protocol rejected for remote connections
  try {
    validateAndExtractSupabaseUrl(`http://${approvedRef}.supabase.co`);
    assertFail('URL Guard 1.5: Reject insecure HTTP URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Insecure protocol')) {
      assertPass('URL Guard 1.5: Insecure HTTP protocol rejected for remote Supabase connections');
    } else {
      assertFail('URL Guard 1.5: Insecure HTTP rejection', err.message);
    }
  }

  // Test 1.6: Embedded URL credentials rejected
  try {
    validateAndExtractSupabaseUrl(`https://admin:secret123@${approvedRef}.supabase.co`);
    assertFail('URL Guard 1.6: Reject embedded credentials', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('embedded username or password')) {
      assertPass('URL Guard 1.6: Embedded credentials in SUPABASE_URL strictly rejected');
    } else {
      assertFail('URL Guard 1.6: Credentials rejection', err.message);
    }
  }

  // Test 1.7: Custom ports rejected for remote Supabase
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co:8080`);
    assertFail('URL Guard 1.7: Reject custom port', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Unexpected port')) {
      assertPass('URL Guard 1.7: Unexpected custom ports in remote SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.7: Custom port rejection', err.message);
    }
  }

  // Test 1.8: Sub-paths, queries or hashes rejected
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co/v1/api`);
    assertFail('URL Guard 1.8a: Reject sub-paths', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Unexpected path')) {
      assertPass('URL Guard 1.8a: Unexpected sub-paths in SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.8a: Sub-path rejection', err.message);
    }
  }

  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co?token=leak`);
    assertFail('URL Guard 1.8b: Reject query parameters', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('query parameters')) {
      assertPass('URL Guard 1.8b: Query parameters in SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.8b: Query parameters rejection', err.message);
    }
  }

  // Test 1.9: Missing and malformed URLs rejected
  try {
    validateAndExtractSupabaseUrl('');
    assertFail('URL Guard 1.9a: Reject empty URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('not configured')) {
      assertPass('URL Guard 1.9a: Empty SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.9a: Empty URL rejection', err.message);
    }
  }

  try {
    validateAndExtractSupabaseUrl('not-a-valid-url');
    assertFail('URL Guard 1.9b: Reject malformed URL', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Malformed SUPABASE_URL')) {
      assertPass('URL Guard 1.9b: Malformed SUPABASE_URL rejected');
    } else {
      assertFail('URL Guard 1.9b: Malformed URL rejection', err.message);
    }
  }

  // Test 1.10: Client pre-initialization safety (Service-role key never sent to unapproved host)
  try {
    validateAndExtractSupabaseUrl('https://malicious-collector.com');
    assertFail('URL Guard 1.10: Pre-initialization guard', 'Expected validation to fail before client initialization');
  } catch (err: any) {
    assertPass('URL Guard 1.10: Client initialization fails before sending credentials to unapproved host');
  }

  // Test 1.11: Local development explicit authorization requirement
  try {
    validateAndExtractSupabaseUrl('http://localhost:54321', { allowLocalDevelopment: false });
    assertFail('URL Guard 1.11a: Reject localhost without explicit authorization', 'Expected rejection');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('URL Guard 1.11a: Localhost strictly rejected when explicit local development mode is disabled');
    } else {
      assertFail('URL Guard 1.11a: Localhost rejection', err.message);
    }
  }

  try {
    const local = validateAndExtractSupabaseUrl('http://localhost:54321', { allowLocalDevelopment: true });
    if (local.projectRef === 'local-supabase') {
      assertPass('URL Guard 1.11b: Localhost accepted only when explicit local development mode is enabled');
    } else {
      assertFail('URL Guard 1.11b: Localhost authorization', JSON.stringify(local));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.11b: Authorized local development mode failed', err.message);
  }

  // Test 1.12: Application policy without expected project reference fails closed
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application',
      expectedProjectRef: ''
    });
    assertFail('URL Guard 1.12: Expected project ref required', 'Expected failure when expected project reference is empty');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('No expected Supabase project reference configured')) {
      assertPass('URL Guard 1.12: Application policy without expected project reference fails closed');
    } else {
      assertFail('URL Guard 1.12: Missing expected project ref error', err.message);
    }
  }

  // Test 1.13: Application policy with malformed expected project reference fails closed
  try {
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application',
      expectedProjectRef: 'invalid project ref with spaces!'
    });
    assertFail('URL Guard 1.13: Malformed project ref required', 'Expected failure when project reference is malformed');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('Malformed expected Supabase project reference')) {
      assertPass('URL Guard 1.13: Application policy with malformed expected project reference fails closed');
    } else {
      assertFail('URL Guard 1.13: Malformed expected project ref error', err.message);
    }
  }

  // Test 1.14a: Regression 1: Production + correct production ref -> allowed
  const prevEnv = process.env.NODE_ENV;
  const prevProdRef = process.env.PRODUCTION_PROJECT_REF;
  const prevSupabaseRef = process.env.SUPABASE_PROJECT_REF;
  const prevApprovedRef = process.env.APPROVED_TEST_PROJECT_REF;

  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    delete process.env.SUPABASE_PROJECT_REF;
    const prodValid = validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application',
      expectedProjectRef: 'meditrack-prod-project'
    });
    if (prodValid.projectRef === 'meditrack-prod-project') {
      assertPass('URL Guard 1.14a: Regression 1 - Production + correct production ref -> allowed');
    } else {
      assertFail('URL Guard 1.14a: Production project mismatch', JSON.stringify(prodValid));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.14a: Legitimate production application initialization failed', err.message);
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14b: Regression 2: Production + missing production ref -> rejected
  // The `env` module snapshots backend/.env at import time; clear it as well so
  // the assertion does not depend on the operator's local .env content.
  const prevEnvProdRef = (env as any).PRODUCTION_PROJECT_REF;
  const prevEnvSupabaseRef = (env as any).SUPABASE_PROJECT_REF;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.PRODUCTION_PROJECT_REF;
    delete process.env.SUPABASE_PROJECT_REF;
    (env as any).PRODUCTION_PROJECT_REF = '';
    (env as any).SUPABASE_PROJECT_REF = '';
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application'
    });
    assertFail('URL Guard 1.14b: Production without PRODUCTION_PROJECT_REF was not rejected');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('PRODUCTION_PROJECT_REF is strictly required')) {
      assertPass('URL Guard 1.14b: Regression 2 - Production + missing production ref -> rejected');
    } else {
      assertFail('URL Guard 1.14b: Missing production ref rejection error', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
    (env as any).PRODUCTION_PROJECT_REF = prevEnvProdRef;
    (env as any).SUPABASE_PROJECT_REF = prevEnvSupabaseRef;
  }

  // Test 1.14c: Regression 3: Production + mismatched SUPABASE_PROJECT_REF -> rejected
  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    process.env.SUPABASE_PROJECT_REF = 'mismatched-other-ref';
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application'
    });
    assertFail('URL Guard 1.14c: Production with mismatched SUPABASE_PROJECT_REF was not rejected');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('does not match PRODUCTION_PROJECT_REF')) {
      assertPass('URL Guard 1.14c: Regression 3 - Production + mismatched SUPABASE_PROJECT_REF -> rejected');
    } else {
      assertFail('URL Guard 1.14c: Mismatched SUPABASE_PROJECT_REF rejection error', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14d: Regression 4: Production + test project -> rejected
  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    delete process.env.SUPABASE_PROJECT_REF;
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application'
    });
    assertFail('URL Guard 1.14d: Production connecting to test project was not rejected');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('does not match required production target')) {
      assertPass('URL Guard 1.14d: Regression 4 - Production + test project -> rejected');
    } else {
      assertFail('URL Guard 1.14d: Production connecting to test project error', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14e: Regression 5: Development + approved test project -> allowed
  try {
    process.env.NODE_ENV = 'development';
    delete process.env.PRODUCTION_PROJECT_REF;
    process.env.APPROVED_TEST_PROJECT_REF = approvedRef;
    process.env.SUPABASE_PROJECT_REF = approvedRef;
    const devValid = validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'application',
      expectedProjectRef: approvedRef
    });
    if (devValid.projectRef === approvedRef) {
      assertPass('URL Guard 1.14e: Regression 5 - Development + approved test project -> allowed');
    } else {
      assertFail('URL Guard 1.14e: Dev project mismatch', JSON.stringify(devValid));
    }
  } catch (err: any) {
    assertFail('URL Guard 1.14e: Development connecting to approved test project failed', err.message);
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('APPROVED_TEST_PROJECT_REF', prevApprovedRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.14f: Regression 6: Development + production project -> rejected
  try {
    process.env.NODE_ENV = 'development';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    delete process.env.SUPABASE_PROJECT_REF;
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'application',
      expectedProjectRef: 'meditrack-prod-project'
    });
    assertFail('URL Guard 1.14f: Dev mode connecting to production was not rejected');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]') && err.message.includes('NOT production')) {
      assertPass('URL Guard 1.14f: Regression 6 - Development + production project -> rejected');
    } else {
      assertFail('URL Guard 1.14f: Development connecting to production rejection', err.message);
    }
  } finally {
    restoreEnv('NODE_ENV', prevEnv);
    restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
    restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
  }

  // Test 1.16: Migration/test policy rejects production project even when NODE_ENV=production
  try {
    process.env.NODE_ENV = 'production';
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-project';
    validateAndExtractSupabaseUrl('https://meditrack-prod-project.supabase.co', {
      policy: 'migration_test',
      expectedProjectRef: 'meditrack-prod-project'
    });
    assertFail('URL Guard 1.16: Migration/test policy did not reject production project in NODE_ENV=production');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]') && err.message.includes('unconditionally prohibited')) {
      assertPass('URL Guard 1.16: Migration/test policy unconditionally rejects production project even when NODE_ENV=production');
    } else {
      assertFail('URL Guard 1.16: Migration/test production rejection error', err.message);
    }
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.PRODUCTION_PROJECT_REF = prevProdRef;
  }

  // Test 1.17: Migration/test policy rejects execution when TEST_EXECUTION_AUTHORIZED is missing
  const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
  try {
    delete process.env.TEST_EXECUTION_AUTHORIZED;
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'migration_test',
      expectedProjectRef: approvedRef,
      approvedProjectRefs: [approvedRef]
    });
    assertFail('URL Guard 1.17: Unauthorized migration/test execution did not fail');
  } catch (err: any) {
    if (err.message.includes('[AUTHORIZATION REJECTION]')) {
      assertPass('URL Guard 1.17: Migration/test policy requires explicit TEST_EXECUTION_AUTHORIZED=true');
    } else {
      assertFail('URL Guard 1.17: Authorization error', err.message);
    }
  } finally {
    process.env.TEST_EXECUTION_AUTHORIZED = prevAuth;
  }

  // Test 1.18: Migration/test policy requires APPROVED_TEST_PROJECT_REF
  const prevApproved = process.env.APPROVED_TEST_PROJECT_REF;
  try {
    delete process.env.APPROVED_TEST_PROJECT_REF;
    validateAndExtractSupabaseUrl(`https://${approvedRef}.supabase.co`, {
      policy: 'migration_test',
      approvedProjectRefs: []
    });
    assertFail('URL Guard 1.18: Migration/test without approved test refs did not fail');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION REJECTION]') && err.message.includes('APPROVED_TEST_PROJECT_REF is not configured')) {
      assertPass('URL Guard 1.18: Migration/test policy requires configured APPROVED_TEST_PROJECT_REF');
    } else {
      assertFail('URL Guard 1.18: Approved test ref configuration error', err.message);
    }
  } finally {
    process.env.APPROVED_TEST_PROJECT_REF = prevApproved;
  }

  // =========================================================================
  // SUITE 2: Strict Database Target Hostname & Credential Validation
  // =========================================================================
  console.log('\n--- SUITE 2: Strict Database Target Hostname & Credential Validation ---');

  // Test 2.1: Exact approved direct Supabase hostname accepted
  try {
    const directConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `db.${approvedRef}.supabase.co`,
      user: 'postgres',
      password: 'test-password-123'
    });
    if (directConfig.host === `db.${approvedRef}.supabase.co` && directConfig.projectRef === approvedRef) {
      assertPass('Target Guard 2.1: Exact approved direct Supabase hostname accepted', directConfig.sanitizedTarget);
    } else {
      assertFail('Target Guard 2.1: Direct host derivation mismatch', JSON.stringify(directConfig));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.1: Exact approved direct Supabase host was unexpectedly rejected', err.message);
  }

  // Test 2.2: Wrong direct Supabase project rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.wrongproject.supabase.co',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.2: Reject mismatched direct Supabase host', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('wrongproject')) {
      assertPass('Target Guard 2.2: Wrong direct Supabase project rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.2: Wrong direct Supabase project rejection error', err.message);
    }
  }

  // Test 2.3: Exact supported dedicated pooler hostname accepted
  try {
    const dedicatedConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `${approvedRef}.pooler.supabase.com`,
      user: 'postgres',
      password: 'test-password-123'
    });
    if (dedicatedConfig.host === `${approvedRef}.pooler.supabase.com` && dedicatedConfig.projectRef === approvedRef) {
      assertPass('Target Guard 2.3: Exact supported dedicated pooler hostname accepted', dedicatedConfig.sanitizedTarget);
    } else {
      assertFail('Target Guard 2.3: Dedicated pooler config mismatch', JSON.stringify(dedicatedConfig));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.3: Exact supported dedicated pooler was unexpectedly rejected', err.message);
  }

  // Test 2.4: Wrong dedicated pooler project rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'wrongproject.pooler.supabase.com',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.4: Reject dedicated pooler with wrong project', 'Expected mismatch error but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('wrongproject')) {
      assertPass('Target Guard 2.4: Wrong dedicated pooler project rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.4: Wrong dedicated pooler project rejection error', err.message);
    }
  }

  // Test 2.5: Valid shared pooler with matching project-qualified username accepted
  try {
    const sharedConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: `postgres.${approvedRef}`,
      password: 'test-password-123'
    });
    if (sharedConfig.host === 'aws-0-eu-west-1.pooler.supabase.com' && sharedConfig.user === `postgres.${approvedRef}`) {
      assertPass('Target Guard 2.5: Valid shared pooler with matching project-qualified username accepted', sharedConfig.sanitizedTarget);
    } else {
      assertFail('Target Guard 2.5: Shared pooler config mismatch', JSON.stringify(sharedConfig));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.5: Shared pooler with matching username was unexpectedly rejected', err.message);
  }

  // Test 2.6: Shared pooler without project-qualified username rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.6: Reject shared pooler without project-qualified username', 'Expected rejection');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]') && err.message.includes('project-qualified username')) {
      assertPass('Target Guard 2.6: Shared pooler without project-qualified username rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.6: Shared pooler unqualified username rejection', err.message);
    }
  }

  // Test 2.7: Arbitrary external hostname containing approved project reference rejected
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: `${approvedRef}.attacker.com`,
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.7: Reject arbitrary external hostname containing project ref', 'Expected mismatch rejection');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET MISMATCH]')) {
      assertPass('Target Guard 2.7: Hostname containing project ref (ref.attacker.com) rejected with [DATABASE TARGET MISMATCH]');
    } else {
      assertFail('Target Guard 2.7: Arbitrary external hostname rejection', err.message);
    }
  }

  // Test 2.8: Localhost and loopback IPs rejected by remote migration runner
  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'localhost',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.8a: Reject localhost', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Target Guard 2.8a: Localhost rejected by remote migration runner with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Target Guard 2.8a: Localhost rejection', err.message);
    }
  }

  try {
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: '127.0.0.1',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.8b: Reject 127.0.0.1', 'Expected rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[DATABASE TARGET REJECTION]') && err.message.includes('Localhost/loopback')) {
      assertPass('Target Guard 2.8b: Loopback IPv4 (127.0.0.1) rejected with [DATABASE TARGET REJECTION]');
    } else {
      assertFail('Target Guard 2.8b: Loopback IPv4 rejection', err.message);
    }
  }

  // Test 2.9: Production target hostname strictly rejected
  const originalProdRef = process.env.PRODUCTION_PROJECT_REF;
  try {
    process.env.PRODUCTION_PROJECT_REF = 'meditrack-prod-live';
    deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'db.meditrack-prod-live.supabase.co',
      user: 'postgres',
      password: 'test-password-123'
    });
    assertFail('Target Guard 2.9: Block production target host', 'Expected production rejection but call succeeded');
  } catch (err: any) {
    if (err.message.includes('[CRITICAL DATABASE GUARD REJECTION]')) {
      assertPass('Target Guard 2.9: Block production target host with [CRITICAL DATABASE GUARD REJECTION]');
    } else {
      assertFail('Target Guard 2.9: Block production target host', err.message);
    }
  } finally {
    process.env.PRODUCTION_PROJECT_REF = originalProdRef;
  }

  // Test 2.10: Missing credentials cause non-zero failure in run() (no false-success)
  const savedDbPassword = process.env.DB_PASSWORD;
  const savedSupabaseDbPassword = process.env.SUPABASE_DB_PASSWORD;
  const savedDatabaseUrl = process.env.DATABASE_URL;
  try {
    delete process.env.DB_PASSWORD;
    delete process.env.SUPABASE_DB_PASSWORD;
    delete process.env.DATABASE_URL;

    await run();
    assertFail('Target Guard 2.10: run() must fail when credentials are missing', 'Expected run() to throw error');
  } catch (err: any) {
    if (err.message.includes('[CONFIGURATION ERROR]') || err.message.includes('[CONFIGURATION REQUIRED]')) {
      assertPass('Target Guard 2.10: Missing credentials cause non-zero failure in run() (no false-success)');
    } else {
      assertFail('Target Guard 2.10: Missing credentials in run()', err.message);
    }
  } finally {
    if (savedDbPassword !== undefined) process.env.DB_PASSWORD = savedDbPassword;
    if (savedSupabaseDbPassword !== undefined) process.env.SUPABASE_DB_PASSWORD = savedSupabaseDbPassword;
    if (savedDatabaseUrl !== undefined) process.env.DATABASE_URL = savedDatabaseUrl;
  }

  // Test 2.11: TLS security configuration defaults to certificate-verified TLS
  try {
    const defaultTlsConfig = deriveAndValidateDatabaseTarget({
      approvedProjectRef: approvedRef,
      host: 'aws-0-eu-west-1.pooler.supabase.com',
      user: `postgres.${approvedRef}`,
      password: 'test-password-123'
    });
    if (typeof defaultTlsConfig.ssl === 'object' && (defaultTlsConfig.ssl as any).rejectUnauthorized === true) {
      assertPass('Target Guard 2.11: TLS defaults to certificate-verified mode (rejectUnauthorized: true)');
    } else {
      assertFail('Target Guard 2.11: TLS default verification', JSON.stringify(defaultTlsConfig.ssl));
    }
  } catch (err: any) {
    assertFail('Target Guard 2.11: TLS configuration', err.message);
  }

  // Test 2.12: Error message sanitizer redacts connection credentials
  const rawLeak = 'Error connecting to postgresql://postgres:SuperSecret%23456@db.zadepztpubocvhjivlvj.supabase.co:5432/postgres';
  const sanitized = sanitizeErrorMessage(rawLeak);
  if (!sanitized.includes('SuperSecret%23456') && sanitized.includes('***REDACTED***')) {
    assertPass('Target Guard 2.12: sanitizeErrorMessage masks connection credentials');
  } else {
    assertFail('Target Guard 2.12: sanitizeErrorMessage credential masking', sanitized);
  }

  // =========================================================================
  // SUITE 3: Destructive SQL Safeguards
  // =========================================================================
  console.log('\n--- SUITE 3: Destructive SQL Safeguards ---');

  try {
    assertNonDestructiveSql('DROP TABLE public.medicines CASCADE;', 'test_drop_table.sql');
    assertFail('SQL Guard 3.1: Block DROP TABLE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP TABLE')) {
      assertPass('SQL Guard 3.1: Block DROP TABLE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.1: Block DROP TABLE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('TRUNCATE TABLE public.dose_logs;', 'test_truncate.sql');
    assertFail('SQL Guard 3.2: Block TRUNCATE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('TRUNCATE')) {
      assertPass('SQL Guard 3.2: Block TRUNCATE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.2: Block TRUNCATE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('DROP DATABASE postgres;', 'test_drop_db.sql');
    assertFail('SQL Guard 3.3: Block DROP DATABASE', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP DATABASE')) {
      assertPass('SQL Guard 3.3: Block DROP DATABASE with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.3: Block DROP DATABASE', err.message);
    }
  }

  try {
    assertNonDestructiveSql('DROP SCHEMA public CASCADE;', 'test_drop_schema.sql');
    assertFail('SQL Guard 3.4: Block DROP SCHEMA', 'Expected destructive error');
  } catch (err: any) {
    if (err.message.includes('[DESTRUCTIVE MIGRATION BLOCKED]') && err.message.includes('DROP SCHEMA')) {
      assertPass('SQL Guard 3.4: Block DROP SCHEMA with [DESTRUCTIVE MIGRATION BLOCKED]');
    } else {
      assertFail('SQL Guard 3.4: Block DROP SCHEMA', err.message);
    }
  }

  try {
    const commentedSql = `
      -- Note: Never run DROP TABLE in production
      /* Also avoid TRUNCATE on critical tables */
      CREATE TABLE IF NOT EXISTS public.demo_table (id UUID PRIMARY KEY);
    `;
    assertNonDestructiveSql(commentedSql, 'commented_migration.sql');
    assertPass('SQL Guard 3.5: Comments mentioning DROP/TRUNCATE are stripped and not falsely rejected');
  } catch (err: any) {
    assertFail('SQL Guard 3.5: Comments not falsely rejected', err.message);
  }

  const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  if (
    files.includes('001_initial_schema.sql') &&
    files.includes('002_outbox_idempotency.sql') &&
    files.includes('003_overdue_alert_reliability.sql') &&
    files.includes('004_overdue_dispatch_atomic_fencing.sql') &&
    files.includes('005_notification_creation_idempotency.sql')
  ) {
    assertPass('SQL Guard 3.6: Migrations directory contains 001, 002, 003, 004, and 005');
  } else {
    assertFail('SQL Guard 3.6: Migrations directory files check', `Found files: ${files.join(', ')}`);
  }

  for (const file of files) {
    const content = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    try {
      assertNonDestructiveSql(content, file);
      assertPass(`SQL Guard 3.7: Migration ${file} passes non-destructive SQL verification`);
    } catch (err: any) {
      assertFail(`SQL Guard 3.7: Migration ${file} passes non-destructive SQL verification`, err.message);
    }
  }

  // SQL Guard 3.8: Verify migration 005 preserves exact historical SHA-256 and runner enforces read-only duplicate preflight
  {
    const sql005Buf = fs.readFileSync(path.join(migrationsDir, '005_notification_creation_idempotency.sql'));
    const actual005Sha = crypto.createHash('sha256').update(sql005Buf).digest('hex');
    const historical005Sha = 'ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0';
    const migrateSrc = fs.readFileSync(path.resolve(__dirname, './migrate.ts'), 'utf-8');
    const runnerHasPreflight =
      migrateSrc.includes("if (version === '005')") &&
      migrateSrc.includes('assertMigration005PreflightCleanPg(client)');

    if (actual005Sha === historical005Sha && runnerHasPreflight) {
      assertPass(
        `SQL Guard 3.8: Migration 005 preserves historical SHA-256 (${historical005Sha.substring(0, 12)}...) and runner enforces read-only preflight before 005 execution`
      );
    } else {
      assertFail(
        'SQL Guard 3.8: Migration 005 historical immutability or runner preflight check failed',
        JSON.stringify({ actual005Sha, expected: historical005Sha, runnerHasPreflight })
      );
    }
  }

  // =========================================================================
  // SUITE 4: Migration Checksum Integrity & Deterministic Sequencing
  // =========================================================================
  console.log('\n--- SUITE 4: Migration Checksum Integrity & Deterministic Sequencing ---');

  class MockPgClient {
    public queries: { sql: string; params?: any[] }[] = [];
    public inTransaction: boolean = false;
    public schemaMigrations: Map<string, { version: string; name: string; checksum: string; applied_at: Date }> =
      new Map();

    async query(sql: string, params?: any[]): Promise<any> {
      this.queries.push({ sql, params });

      const trimmed = sql.trim().toUpperCase();

      if (trimmed.startsWith('SELECT PG_TRY_ADVISORY_LOCK')) {
        return { rowCount: 1, rows: [{ acquired: true }] };
      }
      if (trimmed.startsWith('SELECT PG_ADVISORY_UNLOCK')) {
        return { rowCount: 1, rows: [{ pg_advisory_unlock: true }] };
      }

      if (trimmed.startsWith('BEGIN')) {
        this.inTransaction = true;
        return { rowCount: 0, rows: [] };
      }
      if (trimmed.startsWith('COMMIT')) {
        this.inTransaction = false;
        return { rowCount: 0, rows: [] };
      }
      if (trimmed.startsWith('ROLLBACK')) {
        this.inTransaction = false;
        return { rowCount: 0, rows: [] };
      }

      if (trimmed.includes('CREATE TABLE IF NOT EXISTS PUBLIC.SCHEMA_MIGRATIONS')) {
        return { rowCount: 0, rows: [] };
      }

      if (trimmed.includes('SELECT VERSION, NAME, CHECKSUM, APPLIED_AT FROM PUBLIC.SCHEMA_MIGRATIONS')) {
        const rows = Array.from(this.schemaMigrations.values()).map(m => ({
          version: m.version,
          name: m.name,
          checksum: m.checksum,
          applied_at: m.applied_at.toISOString()
        }));
        return { rowCount: rows.length, rows };
      }

      if (trimmed.startsWith('INSERT INTO PUBLIC.SCHEMA_MIGRATIONS')) {
        const [version, name, checksum] = params || [];
        this.schemaMigrations.set(String(version), {
          version: String(version),
          name: String(name),
          checksum: String(checksum),
          applied_at: new Date()
        });
        return { rowCount: 1, rows: [] };
      }

      return { rowCount: 0, rows: [] };
    }
  }

  const mockClient = new MockPgClient();

  const initialSummary = await runMigrations(mockClient, migrationsDir);
  if (
    initialSummary.applied === files.length &&
    initialSummary.appliedVersions.includes('001') &&
    initialSummary.appliedVersions.includes('002') &&
    initialSummary.appliedVersions.includes('003') &&
    initialSummary.appliedVersions.includes('004') &&
    initialSummary.appliedVersions.includes('005')
  ) {
    assertPass(`Checksum 4.1: Initial run applies all ${files.length} migrations (001, 002, 003, 004, 005)`);
  } else {
    assertFail('Checksum 4.1: Initial run application', `Applied: ${initialSummary.appliedVersions.join(', ')}`);
  }

  if (
    mockClient.schemaMigrations.has('001') &&
    mockClient.schemaMigrations.has('002') &&
    mockClient.schemaMigrations.has('003') &&
    mockClient.schemaMigrations.has('004') &&
    mockClient.schemaMigrations.has('005')
  ) {
    assertPass('Checksum 4.2: public.schema_migrations recorded all versions with checksums');
  } else {
    assertFail('Checksum 4.2: schema_migrations recording', `Recorded: ${Array.from(mockClient.schemaMigrations.keys()).join(', ')}`);
  }

  const allHexValid =
    mockClient.schemaMigrations.size === files.length &&
    Array.from(mockClient.schemaMigrations.values()).every(m => /^[0-9a-f]{64}$/.test(m.checksum));
  if (allHexValid) {
    assertPass('Checksum 4.3: SHA-256 checksums recorded are valid 64-char hex strings');
  } else {
    assertFail('Checksum 4.3: Checksum format check', JSON.stringify(Array.from(mockClient.schemaMigrations.entries())));
  }

  // Missing migration checksum rejected
  const missingChecksumClient = new MockPgClient();
  missingChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: undefined as any,
    applied_at: new Date()
  });

  try {
    await runMigrations(missingChecksumClient, migrationsDir);
    assertFail('Checksum 4.4: Missing migration checksum rejected', 'Expected error on missing checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('missing or empty checksum')) {
      assertPass('Checksum 4.4: Missing migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Checksum 4.4: Missing migration checksum rejection error', err.message);
    }
  }

  // Empty migration checksum rejected
  const emptyChecksumClient = new MockPgClient();
  emptyChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: '   ',
    applied_at: new Date()
  });

  try {
    await runMigrations(emptyChecksumClient, migrationsDir);
    assertFail('Checksum 4.5: Empty migration checksum rejected', 'Expected error on empty checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('missing or empty checksum')) {
      assertPass('Checksum 4.5: Empty migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Checksum 4.5: Empty migration checksum rejection error', err.message);
    }
  }

  // Malformed migration checksum rejected
  const malformedChecksumClient = new MockPgClient();
  malformedChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: 'invalid_non_hex_sha256_hash_12345',
    applied_at: new Date()
  });

  try {
    await runMigrations(malformedChecksumClient, migrationsDir);
    assertFail('Checksum 4.6: Malformed migration checksum rejected', 'Expected error on malformed checksum');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM INVALID]') && err.message.includes('malformed checksum')) {
      assertPass('Checksum 4.6: Malformed migration checksum rejected with [MIGRATION CHECKSUM INVALID]');
    } else {
      assertFail('Checksum 4.6: Malformed migration checksum rejection error', err.message);
    }
  }

  // Valid unchanged checksum skipped safely
  const repeatedSummary = await runMigrations(mockClient, migrationsDir);
  if (
    repeatedSummary.applied === 0 &&
    repeatedSummary.skipped === files.length &&
    repeatedSummary.skippedVersions.includes('001') &&
    repeatedSummary.skippedVersions.includes('002') &&
    repeatedSummary.skippedVersions.includes('003')
  ) {
    assertPass(`Checksum 4.7: Valid unchanged checksum skipped safely and idempotently (0 applied, ${files.length} skipped)`);
  } else {
    assertFail('Checksum 4.7: Repeated migration idempotency', `Applied: ${repeatedSummary.applied}, Skipped: ${repeatedSummary.skipped}`);
  }

  // Changed checksum rejected
  const changedChecksumClient = new MockPgClient();
  changedChecksumClient.schemaMigrations.set('001', {
    version: '001',
    name: '001_initial_schema.sql',
    checksum: 'e'.repeat(64),
    applied_at: new Date()
  });

  try {
    await runMigrations(changedChecksumClient, migrationsDir);
    assertFail('Checksum 4.8: Changed checksum rejected', 'Expected checksum mismatch error');
  } catch (err: any) {
    if (err.message.includes('[MIGRATION CHECKSUM MISMATCH]') && err.message.includes('001')) {
      assertPass('Checksum 4.8: Changed checksum rejected with [MIGRATION CHECKSUM MISMATCH]');
    } else {
      assertFail('Checksum 4.8: Checksum mismatch rejection error', err.message);
    }
  }

  // Rollback safety on DDL failure
  class FailingMockPgClient extends MockPgClient {
    async query(sql: string, params?: any[]): Promise<any> {
      const trimmed = sql.trim().toUpperCase();
      if (trimmed.startsWith('ALTER TABLE') || trimmed.includes('CREATE TABLE')) {
        if (!trimmed.includes('SCHEMA_MIGRATIONS')) {
          throw new Error('Simulated DDL syntax failure');
        }
      }
      return super.query(sql, params);
    }
  }

  const failingClient = new FailingMockPgClient();
  try {
    await runMigrations(failingClient, migrationsDir);
    assertFail('Checksum 4.9: Rollback on DDL failure', 'Expected migration failure but call succeeded');
  } catch (err: any) {
    const rollbackExecuted = failingClient.queries.some(q => q.sql.trim().toUpperCase() === 'ROLLBACK');
    if (rollbackExecuted && err.message.includes('Simulated DDL syntax failure')) {
      assertPass('Checksum 4.9: Migration failure safely executes ROLLBACK and aborts');
    } else {
      assertFail('Checksum 4.9: Rollback verification', `Rollback executed: ${rollbackExecuted}, Error: ${err.message}`);
    }
  }

  // Preflight 4.10: Duplicate (notification_id, channel) rows block migration 005 cleanly WITHOUT deleting/merging rows
  {
    const logRowsFixture = [
      { id: 'log-dup-1', notification_id: 'notif-dup-a', channel: 'email', created_at: '2026-01-01T00:00:00Z' },
      { id: 'log-dup-2', notification_id: 'notif-dup-a', channel: 'email', created_at: '2026-01-01T00:01:00Z' },
      { id: 'log-uniq-1', notification_id: 'notif-dup-a', channel: 'in_app', created_at: '2026-01-01T00:00:00Z' },
    ];

    class DuplicatePreflightPgClient extends MockPgClient {
      async query(sql: string, params?: any[]): Promise<any> {
        if (sql.includes("to_regclass('public.notification_delivery_logs')")) {
          this.queries.push({ sql, params });
          return { rowCount: 1, rows: [{ table_name: 'public.notification_delivery_logs' }] };
        }
        if (sql.includes('FROM public.notification_delivery_logs d') && sql.includes('HAVING COUNT(*) > 1')) {
          this.queries.push({ sql, params });
          return {
            rowCount: 1,
            rows: [
              {
                notification_id: 'notif-dup-a',
                channel: 'email',
                row_count: 2,
                row_ids: ['log-dup-1', 'log-dup-2'],
              },
            ],
          };
        }
        return super.query(sql, params);
      }
    }

    const dupPgClient = new DuplicatePreflightPgClient();
    for (const v of ['001', '002', '003', '004']) {
      const f = files.find(name => name.startsWith(v))!;
      const c = fs.readFileSync(path.join(migrationsDir, f), 'utf-8');
      dupPgClient.schemaMigrations.set(v, {
        version: v,
        name: f,
        checksum: crypto.createHash('sha256').update(c, 'utf-8').digest('hex'),
        applied_at: new Date(),
      });
    }

    let blockedMsg = '';
    try {
      await runMigrations(dupPgClient, migrationsDir);
    } catch (err: any) {
      blockedMsg = err.message || '';
    }

    const attemptedBeginOr005 = dupPgClient.queries.some(
      q => q.sql.trim().toUpperCase() === 'BEGIN' || q.sql.includes('uq_deliv_logs_notif_channel')
    );
    const issuedMutatingSql = dupPgClient.queries.some(q => {
      const upper = q.sql.trim().toUpperCase();
      return (
        upper.startsWith('DELETE') ||
        upper.startsWith('UPDATE') ||
        upper.startsWith('MERGE') ||
        upper.startsWith('INSERT') ||
        upper.startsWith('TRUNCATE')
      );
    });

    const restMock = createMockSupabaseClient({ logs: logRowsFixture });
    const restDupReport = await inspectMigration005DuplicatePreflightRest(restMock);

    const cleanRestMock = createMockSupabaseClient({
      logs: [
        { id: 'log-clean-1', notification_id: 'notif-c-1', channel: 'email', created_at: '2026-01-01T00:00:00Z' },
        { id: 'log-clean-2', notification_id: 'notif-c-1', channel: 'in_app', created_at: '2026-01-01T00:00:00Z' },
      ],
    });
    const cleanRestReport = await inspectMigration005DuplicatePreflightRest(cleanRestMock);

    if (
      blockedMsg.includes('[MIGRATION 005 PREFLIGHT BLOCKED]') &&
      blockedMsg.includes('notif-dup-a') &&
      blockedMsg.includes('log-dup-1,log-dup-2') &&
      !attemptedBeginOr005 &&
      !issuedMutatingSql &&
      !restDupReport.clean &&
      restDupReport.duplicateGroupCount === 1 &&
      restDupReport.totalExtraDuplicateRows === 1 &&
      restMock._store.notification_delivery_logs.length === 3 &&
      cleanRestReport.clean
    ) {
      assertPass(
        'Preflight 4.10: Duplicate (notification_id, channel) check reports affected IDs/counts, halts migration 005 before BEGIN, issues 0 mutating queries, and preserves all rows'
      );
    } else {
      assertFail(
        'Preflight 4.10: Duplicate preflight blocker verification failed',
        JSON.stringify({ blockedMsg, attemptedBeginOr005, issuedMutatingSql, restDupReport, remainingLogs: restMock._store.notification_delivery_logs.length, cleanRestReport })
      );
    }
  }

  // Preflight 4.11: Migration runner refuses differing historical 005 checksum without rewriting schema_migrations,
  // and read-only direct Postgres audit checks to_regclass/checksums/DDL without mutations or inference.
  {
    const historicalMismatchPg = new MockPgClient();
    for (const v of ['001', '002', '003', '004']) {
      const f = files.find(name => name.startsWith(v))!;
      const c = fs.readFileSync(path.join(migrationsDir, f), 'utf-8');
      historicalMismatchPg.schemaMigrations.set(v, {
        version: v,
        name: f,
        checksum: crypto.createHash('sha256').update(c, 'utf-8').digest('hex'),
        applied_at: new Date(),
      });
    }
    historicalMismatchPg.schemaMigrations.set('005', {
      version: '005',
      name: '005_notification_creation_idempotency.sql',
      checksum: 'c440192fa34323ddbf45823590150aba7eada2c9ea8b79ec93901e65bfc67ca0',
      applied_at: new Date(),
    });
    let mismatch005Err = '';
    try {
      await runMigrations(historicalMismatchPg, migrationsDir);
    } catch (err: any) {
      mismatch005Err = err.message || '';
    }
    const rewroteChecksum = historicalMismatchPg.queries.some(q => {
      const upper = q.sql.trim().toUpperCase();
      return upper.includes('SCHEMA_MIGRATIONS') && (upper.startsWith('UPDATE') || upper.startsWith('DELETE') || upper.startsWith('INSERT'));
    });

    class MockAuditPgClient {
      public queries: string[] = [];
      async query(sql: string) {
        this.queries.push(sql);
        if (sql.includes("to_regclass('public.schema_migrations')")) {
          return { rowCount: 1, rows: [{ table_name: 'public.schema_migrations' }] };
        }
        if (sql.includes('information_schema.columns')) {
          return {
            rowCount: 4,
            rows: [
              { column_name: 'version', data_type: 'character varying' },
              { column_name: 'name', data_type: 'character varying' },
              { column_name: 'checksum', data_type: 'character varying' },
              { column_name: 'applied_at', data_type: 'timestamp with time zone' },
            ],
          };
        }
        if (sql.includes('FROM public.schema_migrations ORDER BY version ASC')) {
          return {
            rowCount: 1,
            rows: [
              {
                version: '005',
                name: '005_notification_creation_idempotency.sql',
                checksum: 'ec88c84028fbb53233c839132a83434a2f440491d7f3944059b80ac1f5e8e8b0',
                applied_at: '2026-12-07T00:00:00Z',
              },
            ],
          };
        }
        if (sql.includes('pg_index')) {
          return {
            rowCount: 1,
            rows: [{ index_name: 'uq_deliv_logs_notif_channel', indisunique: true, index_def: 'CREATE UNIQUE INDEX uq_deliv_logs_notif_channel ON public.notification_delivery_logs USING btree (notification_id, channel)' }],
          };
        }
        if (sql.includes("table_name = 'notification_delivery_logs' AND column_name = 'idempotency_key'")) {
          return {
            rowCount: 1,
            rows: [{ table_name: 'notifications', column_name: 'idempotency_key' }],
          };
        }
        return { rowCount: 0, rows: [] };
      }
    }

    const mockAuditPg = new MockAuditPgClient();
    const auditReport = await auditRemoteMigrationsPg(mockAuditPg, migrationsDir);
    const auditEntry005 = auditReport.comparisons.find(c => c.version === '005');
    const auditMutated = mockAuditPg.queries.some(q => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(q));

    const prevDbPass = process.env.DB_PASSWORD;
    const prevDbUrl = process.env.DATABASE_URL;
    let missingCredsRejected = false;
    try {
      delete process.env.DB_PASSWORD;
      delete process.env.DATABASE_URL;
      await runRemoteMigrationAudit();
    } catch (err: any) {
      missingCredsRejected = String(err.message || '').includes('[CONFIGURATION REQUIRED]');
    } finally {
      if (prevDbPass !== undefined) process.env.DB_PASSWORD = prevDbPass;
      if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    }

    if (
      mismatch005Err.includes('[MIGRATION CHECKSUM MISMATCH]') &&
      !rewroteChecksum &&
      auditReport.schemaMigrationsExists &&
      auditEntry005?.status === 'MATCH' &&
      !auditMutated &&
      missingCredsRejected
    ) {
      assertPass(
        'Preflight 4.11: Runner rejects differing 005 checksum without rewriting schema_migrations, and direct audit reads catalogs/history fail-closed without mutations'
      );
    } else {
      assertFail(
        'Preflight 4.11: Checksum/audit safeguard check failed',
        JSON.stringify({ mismatch005Err, rewroteChecksum, auditEntry005, auditMutated, missingCredsRejected })
      );
    }
  }

  // =========================================================================
  // SUITE 5: Live Database Verification (001, 002, and 003 Release Gate)
  // =========================================================================
  console.log('\n--- SUITE 5: Live Database Verification (Network, Columns, Constraints, 003 Schema) ---');

  await runLiveSchemaVerificationGate(
    supabaseAdmin,
    { assertPass, assertFail, assertIncomplete, approvedRef },
    { isOfflineMode }
  );

  // =========================================================================
  // SUITE 6: Automated Test Cleanup Hardening & Notification Dispatch Isolation
  // =========================================================================
  console.log('\n--- SUITE 6: Automated Test Cleanup Hardening & Dispatch Isolation ---');

  activateRealProviderTripwire('test-migration-safety-suite-6');
  const suite6Cap = createTrustedSyntheticCapability('test-migration-safety-suite-6');

  // Test 6.1: Real cleanupSyntheticTestFixtures() successfully cleans all resource types
  {
    const mockClient = createMockSupabaseClient({
      logs: [
        { id: 'log-001', notification_id: 'notif-001' },
        { id: 'log-002', notification_id: 'notif-001' },
      ],
      notifications: [{ id: 'notif-001', recipient_id: 'usr-001' }],
      profiles: [{ id: 'usr-001', full_name: 'Synthetic Test User' }],
    });

    const cleanupResult = await cleanupSyntheticTestFixtures({
      deliveryLogIds: ['log-001', 'log-002'],
      notificationIds: ['notif-001'],
      authUserId: 'usr-001',
      client: mockClient,
    });

    if (
      cleanupResult.success === true &&
      cleanupResult.cleanedCount === 5 &&
      mockClient._store.notification_delivery_logs.length === 0 &&
      mockClient._store.notifications.length === 0 &&
      mockClient._store.profiles.length === 0
    ) {
      assertPass('Cleanup Guard 6.1: Actual cleanupSyntheticTestFixtures() cleans delivery logs, notifications, profiles, and auth users');
    } else {
      assertFail('Cleanup Guard 6.1: cleanupSyntheticTestFixtures() failed to clean all resources', JSON.stringify(cleanupResult));
    }
  }

  // Test 6.2: Real cleanupSyntheticTestFixtures() accurately attributes errors to specific resource types and fails closed
  {
    const failingMockClient: any = {
      from: (tableName: string) => ({
        delete: () => ({
          eq: async () => ({
            error: { message: `Database lock timeout on ${tableName}` },
          }),
        }),
      }),
      auth: {
        admin: {
          deleteUser: async () => ({
            error: { message: 'Auth service network failure' },
          }),
        },
      },
    };

    const cleanupResult = await cleanupSyntheticTestFixtures({
      deliveryLogIds: ['log-fail-1'],
      notificationIds: ['notif-fail-1'],
      authUserId: 'usr-fail-1',
      client: failingMockClient,
    });

    const hasLogAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: delivery_log]'));
    const hasNotifAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: notification]'));
    const hasProfileAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: profile]'));
    const hasAuthAttribution = cleanupResult.errors.some(e => e.includes('[RESOURCE: auth_user]'));

    if (
      cleanupResult.success === false &&
      hasLogAttribution &&
      hasNotifAttribution &&
      hasProfileAttribution &&
      hasAuthAttribution
    ) {
      assertPass('Cleanup Guard 6.2: cleanupSyntheticTestFixtures() accurately attributes errors to [RESOURCE: <type>] and returns failure');
    } else {
      assertFail('Cleanup Guard 6.2: Resource error attribution failed', JSON.stringify(cleanupResult));
    }
  }

  // Test 6.3: Normal notification delivered through mock provider even when TEST_EXECUTION_AUTHORIZED=true
  {
    const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
    try {
      process.env.TEST_EXECUTION_AUTHORIZED = 'true';
      const { NotificationOutbox } = await import('../notifications/notificationOutbox');

      const mockClient = createMockSupabaseClient({
        logs: [
          {
            id: 'log-normal-1',
            notification_id: 'notif-normal-1',
            status: 'pending',
            provider_response: {
              outbox_state: 'processing',
              idempotency_key: 'k-normal-1',
              worker_id: 'worker-6-3',
              claim_token: 'claim-token-6-3',
              isSynthetic: false,
              attempts: 0,
              max_attempts: 3,
            },
          },
        ],
        notifications: [{ id: 'notif-normal-1', status: 'queued' }],
      });

      const testOutbox = new NotificationOutbox('worker-6-3', mockClient, { forbidLiveExternalProviders: true });
      const mockExternalProvider = createSafeMockExternalProvider('email');

      const normalJob = {
        id: 'log-normal-1',
        notification_id: 'notif-normal-1',
        channel: 'email',
        recipient_address: 'legitimate_patient@clinic.org',
        status: 'pending',
        provider_response: mockClient._store.notification_delivery_logs[0].provider_response,
        notification: {
          id: 'notif-normal-1',
          recipient_id: 'user-normal-1',
          patient_id: 'patient-normal-1',
          type: 'initial_reminder',
          title: 'Prescription Dose Reminder',
          message: 'Take 1 pill of Aspirin',
          severity: 'info',
        },
      };

      const res = await testOutbox.executeJob(normalJob, mockExternalProvider);

      const updatedLog = mockClient._store.notification_delivery_logs.find(l => l.id === 'log-normal-1');
      const updatedNotif = mockClient._store.notifications.find(n => n.id === 'notif-normal-1');

      if (
        mockExternalProvider.sentPayloads.length === 1 &&
        res.success === true &&
        res.isTestMode === false &&
        updatedLog?.status === 'delivered' &&
        updatedNotif?.status === 'delivered'
      ) {
        assertPass('Isolation Guard 6.3: Normal notification delivered through provider with status "delivered" even when TEST_EXECUTION_AUTHORIZED=true');
      } else {
        assertFail('Isolation Guard 6.3: Normal notification delivery failed', JSON.stringify({ sends: mockExternalProvider.sentPayloads.length, res, updatedLog, updatedNotif }));
      }
    } finally {
      restoreEnv('TEST_EXECUTION_AUTHORIZED', prevAuth);
    }
  }

  // Test 6.4: Explicitly synthetic notification created via trusted capability never invokes external provider
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');
    const trustedFlags = buildTrustedSyntheticOutboxFlags('k-synthetic-6-4', 'notif-synthetic-1', suite6Cap);

    const mockClient = createMockSupabaseClient({
      logs: [
        {
          id: 'log-synthetic-1',
          notification_id: 'notif-synthetic-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            idempotency_key: 'k-synthetic-6-4',
            worker_id: 'worker-6-4',
            claim_token: 'claim-token-6-4',
            attempts: 0,
            max_attempts: 3,
            ...trustedFlags,
          },
        },
      ],
      notifications: [{ id: 'notif-synthetic-1', status: 'queued' }],
    });

    const testOutbox = new NotificationOutbox('worker-6-4', mockClient, { forbidLiveExternalProviders: true });
    const mockExternalProvider = createSafeMockExternalProvider('email');

    const syntheticJob = {
      id: 'log-synthetic-1',
      notification_id: 'notif-synthetic-1',
      channel: 'email',
      recipient_address: 'live_looking_email@hospital.org',
      status: 'pending',
      provider_response: mockClient._store.notification_delivery_logs[0].provider_response,
      notification: {
        id: 'notif-synthetic-1',
        title: 'Ordinary Looking Reminder',
        message: 'Normal message content',
        severity: 'info',
      },
    };

    const res = await testOutbox.executeJob(syntheticJob, mockExternalProvider);

    const updatedLog = mockClient._store.notification_delivery_logs.find(l => l.id === 'log-synthetic-1');
    const updatedNotif = mockClient._store.notifications.find(n => n.id === 'notif-synthetic-1');

    if (
      mockExternalProvider.sentPayloads.length === 0 &&
      res.success === true &&
      res.isTestMode === true &&
      updatedLog?.status === 'simulated_test_mode' &&
      updatedNotif?.status === 'sent'
    ) {
      assertPass('Isolation Guard 6.4: Trusted synthetic notification never invokes external provider, log status is "simulated_test_mode", parent status is "sent"');
    } else {
      assertFail('Isolation Guard 6.4: Synthetic notification isolation failed', JSON.stringify({ sends: mockExternalProvider.sentPayloads.length, res, updatedLog, updatedNotif }));
    }
  }

  // Test 6.5: Trusted synthetic status remains isolated after retry (handleJobFailure) and crash recovery (recoverCrashedJobs)
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');
    const retryFlags = buildTrustedSyntheticOutboxFlags('k-retry-6-5', 'notif-retry-1', suite6Cap);

    // 1. Retry isolation verification
    const mockClientRetry = createMockSupabaseClient({
      logs: [
        {
          id: 'log-retry-1',
          notification_id: 'notif-retry-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            idempotency_key: 'k-retry-6-5',
            worker_id: 'worker-retry',
            claim_token: 'token-retry',
            attempts: 0,
            max_attempts: 3,
            ...retryFlags,
          },
        },
      ],
      notifications: [{ id: 'notif-retry-1', status: 'queued' }],
    });

    const retryOutbox = new NotificationOutbox('worker-retry', mockClientRetry, { forbidLiveExternalProviders: true });

    const failingJob = {
      id: 'log-retry-1',
      notification_id: 'notif-retry-1',
      channel: 'email',
      status: 'pending',
      provider_response: mockClientRetry._store.notification_delivery_logs[0].provider_response,
      notification: { id: 'notif-retry-1' },
    };

    await (retryOutbox as any).handleJobFailure(
      failingJob,
      failingJob.provider_response,
      1,
      3,
      'Simulated delivery failure'
    );
    const retriedLog = mockClientRetry._store.notification_delivery_logs.find(l => l.id === 'log-retry-1');
    const retryMeta = retriedLog?.provider_response;

    // 2. Crash recovery isolation verification
    const pastIso = new Date(Date.now() - 300000).toISOString();
    const stalledFlags = buildTrustedSyntheticOutboxFlags('k-stalled-6-5', 'notif-stalled-1', suite6Cap);
    const mockClientRecovery = createMockSupabaseClient({
      logs: [
        {
          id: 'log-stalled-1',
          notification_id: 'notif-stalled-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            idempotency_key: 'k-stalled-6-5',
            worker_id: 'dead_worker',
            claim_token: 'old_claim_token',
            processing_started_at: pastIso,
            attempts: 1,
            max_attempts: 3,
            ...stalledFlags,
          },
        },
      ],
    });

    const recoveryOutbox = new NotificationOutbox('recovery_worker_6_5', mockClientRecovery, { forbidLiveExternalProviders: true });
    const recoveredCount = await recoveryOutbox.recoverCrashedJobs(120000);
    const recoveredLog = mockClientRecovery._store.notification_delivery_logs.find(l => l.id === 'log-stalled-1');
    const recoveredMeta = recoveredLog?.provider_response;

    const retryIsolated = retryMeta?.outbox_state === 'retry_scheduled' && retryMeta?.isSynthetic === true;
    const recoveryIsolated = recoveredCount === 1 && recoveredMeta?.outbox_state === 'retry_scheduled' && recoveredMeta?.isSynthetic === true;

    if (retryIsolated && recoveryIsolated) {
      assertPass('Isolation Guard 6.5: Trusted synthetic status remains strictly isolated after retry and crash recovery');
    } else {
      assertFail('Isolation Guard 6.5: Synthetic status leaked or lost after retry/recovery', JSON.stringify({ retryMeta, recoveredCount, recoveredMeta }));
    }
  }

  // Test 6.6: Legitimate notification with notif.status === 'read' is NOT suppressed and invokes provider
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');

    const mockClient = createMockSupabaseClient({
      logs: [
        {
          id: 'log-read-1',
          notification_id: 'notif-read-1',
          status: 'pending',
          provider_response: {
            outbox_state: 'processing',
            idempotency_key: 'k-read-6-6',
            worker_id: 'worker-6-6',
            claim_token: 'claim-token-6-6',
            isSynthetic: false,
            attempts: 0,
            max_attempts: 3,
          },
        },
      ],
      notifications: [{ id: 'notif-read-1', status: 'read' }],
    });

    const testOutbox = new NotificationOutbox('worker-6-6', mockClient, { forbidLiveExternalProviders: true });
    const mockExternalProvider = createSafeMockExternalProvider('email');

    const readJob = {
      id: 'log-read-1',
      notification_id: 'notif-read-1',
      channel: 'email',
      recipient_address: 'read_user@hospital.org',
      status: 'pending',
      provider_response: mockClient._store.notification_delivery_logs[0].provider_response,
      notification: {
        id: 'notif-read-1',
        title: 'Important Clinic Alert',
        status: 'read',
      },
    };

    const res = await testOutbox.executeJob(readJob, mockExternalProvider);

    if (mockExternalProvider.sentPayloads.length === 1 && res.success === true && res.isTestMode === false) {
      assertPass('Isolation Guard 6.6: Legitimate notification with notif.status === "read" is NOT suppressed and invokes provider');
    } else {
      assertFail('Isolation Guard 6.6: Read status erroneously suppressed delivery', JSON.stringify({ sends: mockExternalProvider.sentPayloads.length, res }));
    }
  }

  // Test 6.7: Test actual claimBatch() method using NotificationOutbox instance
  {
    const { NotificationOutbox } = await import('../notifications/notificationOutbox');

    const pastIso = new Date(Date.now() - 60000).toISOString();
    const synthBatchFlags = buildTrustedSyntheticOutboxFlags('k-batch-2', 'n-batch-2', suite6Cap);

    const mockClient = createMockSupabaseClient({
      logs: [
        {
          id: 'batch-log-1',
          notification_id: 'n-batch-1',
          status: 'pending',
          provider_response: { outbox_state: 'queued', idempotency_key: 'k-batch-1', attempts: 0 },
        },
        {
          id: 'batch-log-2',
          notification_id: 'n-batch-2',
          status: 'pending',
          provider_response: { outbox_state: 'retry_scheduled', idempotency_key: 'k-batch-2', next_retry_at: pastIso, attempts: 1, ...synthBatchFlags },
        },
        {
          id: 'batch-log-3',
          notification_id: 'n-batch-3',
          status: 'pending',
          provider_response: { outbox_state: 'processing', attempts: 1 },
        },
        {
          id: 'batch-log-4',
          notification_id: 'n-batch-4',
          status: 'delivered',
          provider_response: { outbox_state: 'delivered', attempts: 1 },
        },
      ],
    });

    const batchWorker = new NotificationOutbox('test_batch_worker_6_7', mockClient, { forbidLiveExternalProviders: true });
    const claimed = await batchWorker.claimBatch();

    const allClaimedProcessing = claimed.every(c => c.provider_response?.outbox_state === 'processing');
    const allHaveTokens = claimed.every(c => typeof c.provider_response?.claim_token === 'string');
    const allHaveWorker = claimed.every(c => c.provider_response?.worker_id === 'test_batch_worker_6_7');
    const preservedSynthetic = claimed.find(c => c.id === 'batch-log-2')?.provider_response?.isSynthetic === true;

    if (
      claimed.length === 2 &&
      allClaimedProcessing &&
      allHaveTokens &&
      allHaveWorker &&
      preservedSynthetic
    ) {
      assertPass('Isolation Guard 6.7: Actual claimBatch() atomically claims queued & scheduled jobs with fencing tokens and preserves trusted metadata');
    } else {
      assertFail('Isolation Guard 6.7: claimBatch() failed to claim jobs with correct fencing tokens', JSON.stringify(claimed));
    }
  }

  // Test 6.8: Real trust boundary propagation - spoofed notifyUser is ignored while notifySyntheticTest isolates cleanly
  {
    const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
    try {
      process.env.TEST_EXECUTION_AUTHORIZED = 'true';
      const { NotificationManager } = await import('../notifications/notificationManager');
      const { NotificationOutbox } = await import('../notifications/notificationOutbox');

      const mockClient = createMockSupabaseClient({
        profiles: [
          { id: 'usr-meta-1', email: 'normal_patient@meditrack.org', full_name: 'Patient One', timezone: 'Asia/Kolkata' },
        ],
        preferences: [
          { user_id: 'usr-meta-1', email_enabled: true },
        ],
      });

      const mockEmail = createSafeMockExternalProvider('email');
      const safeProviders = new Map<string, NotificationProvider>([
        ['in_app', new InAppProvider(mockClient)],
        ['email', mockEmail],
      ]);

      const customOutbox = new NotificationOutbox('worker-meta', mockClient, { forbidLiveExternalProviders: true });
      const manager = new NotificationManager(mockClient, customOutbox, safeProviders, {
        requireMockOrSandboxExternalProviders: true,
      });

      // 1. Internal trusted test mechanism does NOT invoke external provider
      const synthRes = await manager.notifySyntheticTest(
        {
          recipientId: 'usr-meta-1',
          patientId: 'usr-meta-1',
          doseId: 'dose-synth-6-8',
          type: 'initial_reminder',
          title: 'Take your dose',
          message: 'Dose message',
          channelsOverride: ['email'],
        },
        suite6Cap
      );
      const synthNotif = mockClient._store.notifications.find(n => n.id === synthRes.notificationId);

      // 2. Spoofed public call (even with TEST_EXECUTION_AUTHORIZED=true and coerced isSynthetic) MUST deliver normally
      mockEmail.reset();
      const spoofedRes = await (manager.notifyUser as any)({
        recipientId: 'usr-meta-1',
        patientId: 'usr-meta-1',
        doseId: 'dose-real-6-8',
        type: 'initial_reminder',
        title: 'Real reminder',
        message: 'Real dose message',
        channelsOverride: ['email'],
        isSynthetic: true,
        isTestMode: true,
        metadata: { isSynthetic: true },
      });
      const spoofedNotif = mockClient._store.notifications.find(n => n.id === spoofedRes.notificationId);

      if (
        synthRes.results[0]?.isTestMode === true &&
        synthNotif?.status === 'sent' &&
        mockEmail.sentPayloads.length === 1 &&
        spoofedRes.results[0]?.isTestMode === false &&
        spoofedNotif?.status === 'delivered'
      ) {
        assertPass('Isolation Guard 6.8: notifySyntheticTest() isolates via internal capability; notifyUser() rejects spoofed synthetic flags');
      } else {
        assertFail('Isolation Guard 6.8: Trust boundary propagation failed', JSON.stringify({ synthRes, synthNotif, spoofedRes, spoofedNotif, sends: mockEmail.sentPayloads.length }));
      }
    } finally {
      restoreEnv('TEST_EXECUTION_AUTHORIZED', prevAuth);
    }
  }

  // Test 6.9: Policy separation invariant - application runtime allows production target, migration runner forbids it
  {
    const prevEnv = process.env.NODE_ENV;
    const prevProdRef = process.env.PRODUCTION_PROJECT_REF;
    const prevSupabaseRef = process.env.SUPABASE_PROJECT_REF;
    try {
      process.env.NODE_ENV = 'production';
      process.env.PRODUCTION_PROJECT_REF = 'prod-db-target';
      delete process.env.SUPABASE_PROJECT_REF;

      const appPolicyAllowed = (() => {
        try {
          const res = validateAndExtractSupabaseUrl('https://prod-db-target.supabase.co', {
            policy: 'application',
            expectedProjectRef: 'prod-db-target'
          });
          return res.projectRef === 'prod-db-target';
        } catch {
          return false;
        }
      })();

      const migrationPolicyForbidden = (() => {
        try {
          validateAndExtractSupabaseUrl('https://prod-db-target.supabase.co', {
            policy: 'migration_test',
            expectedProjectRef: 'prod-db-target'
          });
          return false;
        } catch (err: any) {
          return err.message.includes('[CRITICAL DATABASE GUARD REJECTION]');
        }
      })();

      if (appPolicyAllowed && migrationPolicyForbidden) {
        assertPass('Policy Separation 6.9: Application permits configured production project; migration runner unconditionally forbids production');
      } else {
        assertFail('Policy Separation 6.9: Invariant violation between application and migration policies', JSON.stringify({ appPolicyAllowed, migrationPolicyForbidden }));
      }
    } finally {
      restoreEnv('NODE_ENV', prevEnv);
      restoreEnv('PRODUCTION_PROJECT_REF', prevProdRef);
      restoreEnv('SUPABASE_PROJECT_REF', prevSupabaseRef);
    }
  }

  // Test 6.10: Tripwire verification - confirm zero real external providers were invoked during Suite 6
  {
    const violations = deactivateRealProviderTripwire();
    if (violations.length === 0) {
      assertPass('Tripwire Guard 6.10: Zero real external notification providers invoked during Suite 6');
    } else {
      assertFail('Tripwire Guard 6.10: Live external provider invoked unexpectedly', JSON.stringify(violations));
    }
  }

  // Test 6.11: Regression test - simulated database with 001/002 present but 003 absent CANNOT pass release gate
  {
    const baseSimClient = createMockSupabaseClient();
    const simNo003Client: any = {
      from: (table: string) => {
        if (table === 'scheduled_doses') {
          return {
            select: () => ({
              limit: async () => ({
                data: null,
                error: { code: '42703', message: 'column scheduled_doses.overdue_alert_state does not exist' },
              }),
            }),
          };
        }
        if (table === 'overdue_alert_dispatches') {
          return {
            select: () => ({
              limit: async () => ({
                data: null,
                error: {
                  code: 'PGRST205',
                  message: "Could not find the table 'public.overdue_alert_dispatches' in the schema cache",
                },
              }),
            }),
          };
        }
        return baseSimClient.from(table);
      },
      auth: {
        admin: {
          createUser: async () => ({ data: { user: { id: 'sim-003-absent-user' } }, error: null }),
          deleteUser: async () => ({ error: null }),
        },
      },
    };

    let simPassed = 0;
    let simFailed = 0;
    let simIncomplete = 0;
    const simFailures: string[] = [];

    await runLiveSchemaVerificationGate(
      simNo003Client,
      {
        approvedRef,
        assertPass: () => {
          simPassed++;
        },
        assertFail: (title: string) => {
          simFailed++;
          simFailures.push(title);
        },
        assertIncomplete: () => {
          simIncomplete++;
        },
      },
      { isOfflineMode: false, quiet: true }
    );

    const simOutcome = evaluateMigrationReleaseGateOutcome({
      passed: simPassed,
      failed: simFailed,
      incomplete: simIncomplete,
      isOfflineMode: false,
    });

    const missing003Detected =
      simFailures.some(f => f.includes('Live Check 5.5')) &&
      simFailures.some(f => f.includes('Live Check 5.6')) &&
      simFailures.some(f => f.includes('Live Check 5.7'));

    if (!simOutcome.approved && simOutcome.exitCode === 1 && simFailed >= 3 && missing003Detected) {
      assertPass('Release Gate 6.11: Database missing migration 003 fails release gate (cannot report success even when 001/002 pass)');
    } else {
      assertFail(
        'Release Gate 6.11: Missing migration 003 gate regression check failed',
        JSON.stringify({ simPassed, simFailed, simIncomplete, simOutcome, simFailures })
      );
    }
  }

  // Test 6.12: Regression test - simulated database with 001/002/003/005 present but 004 RPC absent CANNOT pass release gate
  {
    const baseSimClient = createMockSupabaseClient();
    const simNo004Client: any = {
      ...baseSimClient,
      rpc: async (fnName: string, params: Record<string, any> = {}) => {
        if (fnName === 'fenced_update_overdue_dispatch') {
          return {
            data: null,
            error: {
              code: 'PGRST202',
              message: `Could not find the function public.${fnName} in the schema cache`,
            },
          };
        }
        return baseSimClient.rpc(fnName, params);
      },
      auth: {
        admin: {
          createUser: async () => ({ data: { user: { id: crypto.randomUUID() } }, error: null }),
          deleteUser: async () => ({ error: null }),
        },
      },
    };

    let sim004Passed = 0;
    let sim004Failed = 0;
    let sim004Incomplete = 0;
    const sim004Failures: string[] = [];

    await runLiveSchemaVerificationGate(
      simNo004Client,
      {
        approvedRef,
        assertPass: () => {
          sim004Passed++;
        },
        assertFail: (title: string) => {
          sim004Failed++;
          sim004Failures.push(title);
        },
        assertIncomplete: () => {
          sim004Incomplete++;
        },
      },
      { isOfflineMode: false, quiet: true }
    );

    const sim004Outcome = evaluateMigrationReleaseGateOutcome({
      passed: sim004Passed,
      failed: sim004Failed,
      incomplete: sim004Incomplete,
      isOfflineMode: false,
    });

    const missing004Detected = sim004Failures.some(f => f.includes('Live Check 5.9'));

    if (!sim004Outcome.approved && sim004Outcome.exitCode === 1 && sim004Failed === 1 && missing004Detected) {
      assertPass('Release Gate 6.12: Database missing migration 004 RPC fails release gate even when 001/002/003 pass');
    } else {
      assertFail(
        'Release Gate 6.12: Missing migration 004 gate regression check failed',
        JSON.stringify({ sim004Passed, sim004Failed, sim004Incomplete, sim004Outcome, sim004Failures })
      );
    }
  }

  // Test 6.13: Regression test - simulated database with 001/002/003/004 present but 005 RPCs absent CANNOT pass release gate
  {
    const baseSimClient = createMockSupabaseClient();
    const simNo005Client: any = {
      ...baseSimClient,
      rpc: async (fnName: string, params: Record<string, any> = {}) => {
        if (
          fnName === 'create_or_get_idempotent_notification' ||
          fnName === 'claim_or_create_in_app_delivery'
        ) {
          return {
            data: null,
            error: {
              code: 'PGRST202',
              message: `Could not find the function public.${fnName} in the schema cache`,
            },
          };
        }
        return baseSimClient.rpc(fnName, params);
      },
      auth: {
        admin: {
          createUser: async () => ({ data: { user: { id: crypto.randomUUID() } }, error: null }),
          deleteUser: async () => ({ error: null }),
        },
      },
    };

    let sim005Passed = 0;
    let sim005Failed = 0;
    let sim005Incomplete = 0;
    const sim005Failures: string[] = [];

    await runLiveSchemaVerificationGate(
      simNo005Client,
      {
        approvedRef,
        assertPass: () => {
          sim005Passed++;
        },
        assertFail: (title: string) => {
          sim005Failed++;
          sim005Failures.push(title);
        },
        assertIncomplete: () => {
          sim005Incomplete++;
        },
      },
      { isOfflineMode: false, quiet: true }
    );

    const sim005Outcome = evaluateMigrationReleaseGateOutcome({
      passed: sim005Passed,
      failed: sim005Failed,
      incomplete: sim005Incomplete,
      isOfflineMode: false,
    });

    const missing005Detected = sim005Failures.some(f => f.includes('Live Check 5.10'));

    if (!sim005Outcome.approved && sim005Outcome.exitCode === 1 && sim005Failed === 1 && missing005Detected) {
      assertPass('Release Gate 6.13: Database missing migration 005 RPC fails release gate even when 001/002/003/004 pass');
    } else {
      assertFail(
        'Release Gate 6.13: Missing migration 005 gate regression check failed',
        JSON.stringify({ sim005Passed, sim005Failed, sim005Incomplete, sim005Outcome, sim005Failures })
      );
    }
  }

  // =========================================================================
  // SUMMARY
  // =========================================================================
  console.log('\n========================================================================');
  console.log(' MIGRATION SAFETY TEST RESULTS:');
  console.log(` PASSED:     ${passed}`);
  console.log(` FAILED:     ${failed}`);
  console.log(` INCOMPLETE: ${incomplete}`);
  console.log('========================================================================');

  const releaseGateVerdict = evaluateMigrationReleaseGateOutcome({
    passed,
    failed,
    incomplete,
    isOfflineMode,
  });

  if (releaseGateVerdict.status === 'FAILED' && failed > 0) {
    console.error(`\n❌ [RELEASE GATE FAILED] Migration safety verification failed with ${failed} failure(s) and ${incomplete} incomplete check(s).\n`);
    process.exit(1);
  } else if (releaseGateVerdict.status === 'OFFLINE_NOT_LIVE_VERIFIED') {
    console.warn(`\n⚠️  OFFLINE CHECKS PASSED — NOT LIVE-VERIFIED (${incomplete} live database check(s) INCOMPLETE).`);
    console.warn(`⚠️  Live Supabase checks did NOT execute (--offline). Release gate is NOT satisfied.\n`);
    process.exit(0);
  } else if (releaseGateVerdict.status === 'FAILED') {
    console.error(`\n❌ [RELEASE GATE FAILED] ${incomplete} mandatory live database check(s) are INCOMPLETE (NOT PASSED).`);
    console.error(`❌ Release gate requires live Supabase verification when online. Re-run when the approved test host is reachable (or run test:migration:offline for offline-only checks).\n`);
    process.exit(1);
  } else {
    console.log(`\n✅ [RELEASE GATE PASSED] All offline migration safety checks AND live Supabase database checks (001, 002, 003, 004, 005) passed.\n`);
    process.exit(0);
  }
}

runMigrationSafetyTests().catch(err => {
  console.error('Unhandled failure in migration safety test suite:', err);
  process.exit(1);
});
