import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { supabaseAdmin } from '../config/supabase';
import { NotificationManager } from '../notifications/notificationManager';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { InAppProvider } from '../notifications/inAppProvider';
import { NotificationProvider } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  cleanupSyntheticTestResources,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
} from '../notifications/syntheticTestBoundary';
import { assertSafeExecutionEnvironment } from '../utils/environmentGuard';
import { deriveAndValidateDatabaseTarget } from './migrate';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

interface PostgresLockEvidence {
  waitEventType: string;
  waitEvent: string;
  blockingPids: number[];
  lockType: string;
  lockMode: string;
  granted: boolean;
}

/**
 * Deterministically waits for PostgreSQL catalogs (`pg_stat_activity`, `pg_locks`, and `pg_blocking_pids`)
 * to prove that `blockedPid` is actively blocked waiting on a lock held by `blockerPid` prior to `COMMIT`.
 */
async function awaitPostgresLockWait(
  connMon: Client,
  blockerPid: number,
  blockedPid: number,
  hasBlockedResolved: () => boolean,
  label: string,
  timeoutMs = 10000
): Promise<PostgresLockEvidence> {
  const deadline = Date.now() + timeoutMs;
  let lastObservation: any = null;

  while (Date.now() < deadline) {
    if (hasBlockedResolved()) {
      throw new Error(
        `[${label}] Blocked connection PID ${blockedPid} resolved prematurely before lock wait was observed`
      );
    }

    const res = await connMon.query(
      `
      SELECT
        a.state,
        a.wait_event_type,
        a.wait_event,
        pg_blocking_pids(a.pid) AS blocking_pids,
        COALESCE(l.locktype, '') AS locktype,
        COALESCE(l.mode, '') AS lock_mode,
        l.granted
      FROM pg_stat_activity a
      LEFT JOIN pg_locks l
        ON l.pid = a.pid
       AND l.granted = false
      WHERE a.pid = $1
      `,
      [blockedPid]
    );

    const row = res.rows[0];
    if (row) {
      lastObservation = row;
      const blockingPids = Array.isArray(row.blocking_pids)
        ? row.blocking_pids.map((p: any) => Number(p))
        : [];
      const isLockWaiting =
        row.state === 'active' &&
        row.wait_event_type === 'Lock' &&
        blockingPids.includes(blockerPid) &&
        row.granted === false;

      if (isLockWaiting && !hasBlockedResolved()) {
        return {
          waitEventType: String(row.wait_event_type),
          waitEvent: String(row.wait_event || ''),
          blockingPids,
          lockType: String(row.locktype || ''),
          lockMode: String(row.lock_mode || ''),
          granted: Boolean(row.granted),
        };
      }
    }

    await new Promise(resolve => setTimeout(resolve, 15));
  }

  throw new Error(
    `[${label}] Timed out after ${timeoutMs}ms waiting for pg_stat_activity/pg_locks confirmation ` +
    `(blockerPid=${blockerPid}, blockedPid=${blockedPid}, lastObservation=${JSON.stringify(lastObservation)})`
  );
}

async function runLiveNotificationIdempotencySuite() {
  assertSafeExecutionEnvironment('Live Notification Idempotency & PostgreSQL Concurrency Suite');

  console.log('========================================================================');
  console.log(' MEDITRACK – LIVE NOTIFICATION IDEMPOTENCY & POSTGRES CONCURRENCY SUITE');
  console.log('========================================================================\n');

  activateRealProviderTripwire('test-notification-idempotency-live');
  const testCap = createTrustedSyntheticCapability('test-notification-idempotency-live');

  let passed = 0;
  let failed = 0;
  let blocked = 0;

  function assertPass(title: string, details?: string) {
    console.log(`✓ PASS ${title}${details ? ` -> ${details}` : ''}`);
    passed++;
  }

  function assertFail(title: string, details?: string) {
    console.error(`✕ FAIL ${title}${details ? ` -> ${details}` : ''}`);
    failed++;
  }

  function assertBlocked(title: string, reason: string) {
    console.warn(`⚠️  [BLOCKED] ${title} -> ${reason}`);
    blocked++;
  }

  const ts = Date.now();
  const patientEmail = `live_idemp_pat_${ts}@synthetic.invalid`;
  const caretakerEmail = `live_idemp_ct_${ts}@synthetic.invalid`;
  let patientId = '';
  let caretakerId = '';
  const createdDoseIds: string[] = [];
  const createdNotifIds: string[] = [];

  try {
    // -------------------------------------------------------------------------
    // PART 1: Provision isolated synthetic fixtures on approved Supabase DB
    // -------------------------------------------------------------------------
    const { data: pAuth, error: pAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: patientEmail,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Live Idempotency Patient', role: 'patient' },
    });
    if (pAuthErr || !pAuth?.user?.id) {
      throw new Error(`Failed creating synthetic patient auth user: ${pAuthErr?.message || 'Missing user id'}`);
    }
    patientId = pAuth.user.id;

    const { error: pProfErr } = await supabaseAdmin.from('profiles').insert({
      id: patientId,
      email: patientEmail,
      full_name: 'Live Idempotency Patient',
      role: 'patient',
      timezone: 'Asia/Kolkata',
    });
    if (pProfErr) throw new Error(`Failed creating patient profile: ${pProfErr.message}`);

    const { data: cAuth, error: cAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: caretakerEmail,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Live Idempotency Caretaker', role: 'caretaker' },
    });
    if (cAuthErr || !cAuth?.user?.id) {
      throw new Error(`Failed creating synthetic caretaker auth user: ${cAuthErr?.message || 'Missing caretaker id'}`);
    }
    caretakerId = cAuth.user.id;

    const { error: cProfErr } = await supabaseAdmin.from('profiles').insert({
      id: caretakerId,
      email: caretakerEmail,
      full_name: 'Live Idempotency Caretaker',
      role: 'caretaker',
      timezone: 'Asia/Kolkata',
    });
    if (cProfErr) throw new Error(`Failed creating caretaker profile: ${cProfErr.message}`);

    await supabaseAdmin.from('notification_preferences').upsert([
      { user_id: patientId, in_app_enabled: true, email_enabled: true },
      { user_id: caretakerId, in_app_enabled: true, email_enabled: true },
    ]);

    const { data: med, error: medErr } = await supabaseAdmin
      .from('medicines')
      .insert({
        patient_id: patientId,
        name: `[SYNTHETIC-IDEMP] Med ${ts}`,
        medicine_type: 'tablet',
        prescribed_dosage: '10mg',
        units_per_intake: 1,
        frequency: 'once_daily',
        food_timing: 'after_food',
        start_date: new Date().toISOString().split('T')[0],
        status: 'active',
      })
      .select('id')
      .single();
    if (medErr || !med?.id) throw new Error(`Failed creating medicine: ${medErr?.message}`);

    const { data: sched, error: schedErr } = await supabaseAdmin
      .from('medication_schedules')
      .insert({
        medicine_id: med.id,
        patient_id: patientId,
        scheduled_time: '09:00:00',
        dose_quantity: 1,
        grace_period_minutes: 30,
        is_active: true,
      })
      .select('id')
      .single();
    if (schedErr || !sched?.id) throw new Error(`Failed creating schedule: ${schedErr?.message}`);

    const { data: dose, error: doseErr } = await supabaseAdmin
      .from('scheduled_doses')
      .insert({
        schedule_id: sched.id,
        medicine_id: med.id,
        patient_id: patientId,
        scheduled_date: new Date().toISOString().split('T')[0],
        scheduled_time: '09:00:00',
        scheduled_timestamp: new Date(Date.now() - 3600000).toISOString(),
        grace_period_expires_at: new Date(Date.now() - 1800000).toISOString(),
        dose_quantity: 1,
        status: 'overdue',
        overdue_alert_state: 'processing',
        overdue_claim_token: `live_claim_initial_${ts}`,
      })
      .select('id')
      .single();
    if (doseErr || !dose?.id) throw new Error(`Failed creating dose: ${doseErr?.message}`);
    createdDoseIds.push(dose.id);

    // -------------------------------------------------------------------------
    // PART 2: Live Supabase HTTP PostgREST Concurrent Notification + In-App Test
    // -------------------------------------------------------------------------
    console.log('--- Part 1: Live Supabase Concurrent PostgREST Notification & In-App Idempotency ---');
    try {
      const workerCount = 10;
      const mockEmail = createSafeMockExternalProvider('email');
      const mgrs = Array.from({ length: workerCount }, (_, idx) => {
        const providers = new Map<string, NotificationProvider>([
          ['in_app', new InAppProvider(supabaseAdmin)],
          ['email', mockEmail],
        ]);
        const outbox = new NotificationOutbox(`live_idemp_w_${idx}`, supabaseAdmin, {
          forbidLiveExternalProviders: true,
        });
        return new NotificationManager(supabaseAdmin, outbox, providers, {
          requireMockOrSandboxExternalProviders: true,
        });
      });

      const concurrentResults = await Promise.all(
        mgrs.map((mgr, idx) =>
          mgr.notifySyntheticTest(
            {
              recipientId: patientId,
              patientId,
              recipientRole: 'patient',
              doseId: dose.id,
              medicineId: med.id,
              type: 'caretaker_overdue_alert',
              title: `Live Overdue Alert Worker ${idx}`,
              message: `Worker ${idx} message body`,
              severity: 'critical',
            },
            testCap
          )
        )
      );

      const uniqueNotifIds = new Set(concurrentResults.map(r => r.notificationId));
      for (const id of uniqueNotifIds) createdNotifIds.push(id);

      const { data: dbNotifs, error: dbNotifErr } = await supabaseAdmin
        .from('notifications')
        .select('id')
        .eq('dose_id', dose.id)
        .eq('recipient_id', patientId)
        .eq('type', 'caretaker_overdue_alert');

      if (dbNotifErr) throw new Error(`Failed inspecting live notifications: ${dbNotifErr.message}`);

      const onlyNotifId = Array.from(uniqueNotifIds)[0];
      const { data: dbLogs, error: dbLogsErr } = await supabaseAdmin
        .from('notification_delivery_logs')
        .select('id, channel')
        .eq('notification_id', onlyNotifId);

      if (dbLogsErr) throw new Error(`Failed inspecting live delivery logs: ${dbLogsErr.message}`);

      const inAppLogCount = (dbLogs || []).filter((l: any) => l.channel === 'in_app').length;
      const emailLogCount = (dbLogs || []).filter((l: any) => l.channel === 'email').length;

      if (
        uniqueNotifIds.size === 1 &&
        dbNotifs?.length === 1 &&
        inAppLogCount === 1 &&
        emailLogCount === 1
      ) {
        assertPass(
          `Live PostgREST ${workerCount}-worker concurrency created exactly 1 notification, 1 in_app log, and 1 email log`
        );
      } else {
        assertFail(
          'Live PostgREST concurrent notification creation produced duplicates',
          JSON.stringify({ uniqueNotifIds: Array.from(uniqueNotifIds), dbNotifsLen: dbNotifs?.length, inAppLogCount, emailLogCount })
        );
      }
    } catch (part1Err: any) {
      assertFail('Live PostgREST notification idempotency check failed', part1Err?.message || String(part1Err));
    }

    // -------------------------------------------------------------------------
    // PART 3: True Multi-Connection PostgreSQL Transaction Overlap Verification
    // -------------------------------------------------------------------------
    console.log('\n--- Part 2: Real Multi-Connection PostgreSQL Overlapping Transactions ---');
    let dbConfig: ReturnType<typeof deriveAndValidateDatabaseTarget> | null = null;
    try {
      dbConfig = deriveAndValidateDatabaseTarget({
        approvedProjectRef: process.env.APPROVED_TEST_PROJECT_REF || 'zadepztpubocvhjivlvj',
      });
    } catch (cfgErr: any) {
      assertBlocked(
        'Real multi-connection PostgreSQL locking test requires direct database credentials (DB_PASSWORD or DATABASE_URL)',
        cfgErr.message
      );
    }

    if (dbConfig) {
      const clientOpts = {
        host: dbConfig.host,
        port: dbConfig.port,
        user: dbConfig.user,
        password: dbConfig.password,
        database: dbConfig.database,
        ssl: dbConfig.ssl,
      };
      const connA = new Client(clientOpts);
      const connB = new Client(clientOpts);
      const connMon = new Client(clientOpts);

      try {
        await Promise.all([connA.connect(), connB.connect(), connMon.connect()]);
        const [pidARes, pidBRes] = await Promise.all([
          connA.query('SELECT pg_backend_pid()::int AS pid'),
          connB.query('SELECT pg_backend_pid()::int AS pid'),
        ]);
        const pidA = Number(pidARes.rows[0].pid);
        const pidB = Number(pidBRes.rows[0].pid);

        // Seed overdue_alert_dispatches row for 004 FOR UPDATE contention test
        const claimTokenA = `pg_claim_a_${crypto.randomUUID()}`;
        const claimTokenB = `pg_claim_b_${crypto.randomUUID()}`;
        const dispSeed = await connA.query(
          `UPDATE public.scheduled_doses SET status = 'overdue', overdue_claim_token = $1 WHERE id = $2 RETURNING id`,
          [claimTokenA, dose.id]
        );
        if (dispSeed.rowCount !== 1) throw new Error('Failed seeding claimTokenA on live Postgres');

        const dispInsert = await connA.query(
          `INSERT INTO public.overdue_alert_dispatches (dose_id, recipient_id, recipient_role, status, attempts)
           VALUES ($1, $2, 'patient', 'pending', 0) RETURNING id`,
          [dose.id, patientId]
        );
        const dispId = dispInsert.rows[0].id;

        // 3a. True multi-connection FOR UPDATE contention on 004 RPC:
        // connA acquires FOR UPDATE row lock by updating overdue_claim_token inside uncommitted BEGIN;
        // connB calls fenced_update_overdue_dispatch with stale claimTokenA and MUST block inside PostgreSQL
        // as confirmed via pg_stat_activity / pg_locks / pg_blocking_pids before connA commits.
        await connA.query('BEGIN');
        await connA.query(
          `UPDATE public.scheduled_doses SET overdue_claim_token = $1 WHERE id = $2`,
          [claimTokenB, dose.id]
        );

        let connAResolved = false;
        let connBResolved = false;
        const connBRpcPromise = connB
          .query(
            `SELECT * FROM public.fenced_update_overdue_dispatch($1::uuid, $2::text, $3::uuid, 'dispatched', NULL, 1, NULL, NOW())`,
            [dose.id, claimTokenA, dispId]
          )
          .then(
            res => {
              connBResolved = true;
              return { res, resolvedAfterCommit: connAResolved };
            },
            err => {
              connBResolved = true;
              throw err;
            }
          );

        const lockEvidence3a = await awaitPostgresLockWait(
          connMon,
          pidA,
          pidB,
          () => connBResolved,
          'Case 3a: 004 fenced_update_overdue_dispatch FOR UPDATE'
        );
        const blockedBeforeCommit3a = !connBResolved;
        connAResolved = true;
        await connA.query('COMMIT');

        const { res: rpcBRes, resolvedAfterCommit } = await connBRpcPromise;
        const rpcBRow = rpcBRes.rows[0];
        const postBDisp = await connA.query(`SELECT status FROM public.overdue_alert_dispatches WHERE id = $1`, [dispId]);

        if (
          blockedBeforeCommit3a &&
          resolvedAfterCommit &&
          lockEvidence3a.waitEventType === 'Lock' &&
          lockEvidence3a.blockingPids.includes(pidA) &&
          lockEvidence3a.granted === false &&
          rpcBRow?.fenced_out === true &&
          rpcBRow?.rows_updated === 0 &&
          postBDisp.rows[0]?.status === 'pending'
        ) {
          assertPass(
            'Real Postgres Connection A/B FOR UPDATE overlap proved lock wait in pg_stat_activity/pg_locks and fenced stale claimTokenA',
            `blocker=${pidA}, blocked=${pidB}, wait=${lockEvidence3a.waitEventType}:${lockEvidence3a.waitEvent}, lockType=${lockEvidence3a.lockType}, mode=${lockEvidence3a.lockMode}`
          );
        } else {
          assertFail(
            'Real Postgres Connection A/B FOR UPDATE fencing check failed',
            JSON.stringify({ blockedBeforeCommit3a, resolvedAfterCommit, lockEvidence3a, rpcBRow, dispStatus: postBDisp.rows[0]?.status })
          );
        }

        // 3b. True multi-connection ON CONFLICT unique index lock on 005 notification creation RPC
        const pgNotifKey = `pg_notif_${ts}_${crypto.randomUUID()}`;
        await connA.query('BEGIN');
        const pgNotifA = await connA.query(
          `SELECT * FROM public.create_or_get_idempotent_notification($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'initial_reminder', 'PG Original', 'PG Body', 'info', 'queued', $5::text)`,
          [patientId, patientId, dose.id, med.id, pgNotifKey]
        );
        const pgNotifIdA = pgNotifA.rows[0].notification_id;
        createdNotifIds.push(pgNotifIdA);

        let notifCommitStarted = false;
        let notifBResolved = false;
        const pgNotifBPromise = connB
          .query(
            `SELECT * FROM public.create_or_get_idempotent_notification($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'initial_reminder', 'PG Overwrite', 'PG Body 2', 'critical', 'queued', $5::text)`,
            [patientId, patientId, dose.id, med.id, pgNotifKey]
          )
          .then(
            res => {
              notifBResolved = true;
              return { res, resolvedAfterCommit: notifCommitStarted };
            },
            err => {
              notifBResolved = true;
              throw err;
            }
          );

        const lockEvidence3b = await awaitPostgresLockWait(
          connMon,
          pidA,
          pidB,
          () => notifBResolved,
          'Case 3b: 005 create_or_get_idempotent_notification'
        );
        const blockedBeforeCommit3b = !notifBResolved;
        notifCommitStarted = true;
        await connA.query('COMMIT');

        const { res: pgNotifBRes, resolvedAfterCommit: notifBlockedUntilCommit } = await pgNotifBPromise;
        const pgRowB = pgNotifBRes.rows[0];

        if (
          blockedBeforeCommit3b &&
          notifBlockedUntilCommit &&
          lockEvidence3b.waitEventType === 'Lock' &&
          lockEvidence3b.blockingPids.includes(pidA) &&
          lockEvidence3b.granted === false &&
          pgNotifA.rows[0]?.created === true &&
          pgRowB?.created === false &&
          pgRowB?.notification_id === pgNotifIdA &&
          pgRowB?.notification?.title === 'PG Original'
        ) {
          assertPass(
            'Real Postgres Connection A/B create_or_get_idempotent_notification proved Lock wait in pg_stat_activity/pg_locks and recovered original row without overwrite',
            `blocker=${pidA}, blocked=${pidB}, wait=${lockEvidence3b.waitEventType}:${lockEvidence3b.waitEvent}, lockType=${lockEvidence3b.lockType}, mode=${lockEvidence3b.lockMode}`
          );
        } else {
          assertFail(
            'Real Postgres Connection A/B notification creation contention check failed',
            JSON.stringify({ blockedBeforeCommit3b, notifBlockedUntilCommit, lockEvidence3b, rowA: pgNotifA.rows[0], rowB: pgRowB })
          );
        }

        // 3c. True multi-connection in_app claim lock overlap on 005 RPC
        const pgInAppKey = `${pgNotifKey}:in_app`;
        await connA.query('BEGIN');
        const pgInAppA = await connA.query(
          `SELECT * FROM public.claim_or_create_in_app_delivery($1::uuid, $2::text, 'pg-w-a', $3::text, '{"isSynthetic":true}'::jsonb, 3, 300000)`,
          [pgNotifIdA, pgInAppKey, crypto.randomUUID()]
        );

        let inAppCommitStarted = false;
        let inAppBResolved = false;
        const pgInAppBPromise = connB
          .query(
            `SELECT * FROM public.claim_or_create_in_app_delivery($1::uuid, $2::text, 'pg-w-b', $3::text, '{"isSynthetic":true}'::jsonb, 3, 300000)`,
            [pgNotifIdA, pgInAppKey, crypto.randomUUID()]
          )
          .then(
            res => {
              inAppBResolved = true;
              return { res, resolvedAfterCommit: inAppCommitStarted };
            },
            err => {
              inAppBResolved = true;
              throw err;
            }
          );

        const lockEvidence3c = await awaitPostgresLockWait(
          connMon,
          pidA,
          pidB,
          () => inAppBResolved,
          'Case 3c: 005 claim_or_create_in_app_delivery'
        );
        const blockedBeforeCommit3c = !inAppBResolved;
        inAppCommitStarted = true;
        await connA.query('COMMIT');

        const { res: pgInAppB, resolvedAfterCommit: inAppBlockedUntilCommit } = await pgInAppBPromise;
        const inAppCountRes = await connA.query(
          `SELECT count(*)::int AS cnt FROM public.notification_delivery_logs WHERE notification_id = $1 AND channel = 'in_app'`,
          [pgNotifIdA]
        );

        if (
          blockedBeforeCommit3c &&
          inAppBlockedUntilCommit &&
          lockEvidence3c.waitEventType === 'Lock' &&
          lockEvidence3c.blockingPids.includes(pidA) &&
          lockEvidence3c.granted === false &&
          pgInAppA.rows[0]?.action === 'execute' &&
          pgInAppB.rows[0]?.action === 'in_progress' &&
          pgInAppB.rows[0]?.log_id === pgInAppA.rows[0]?.log_id &&
          inAppCountRes.rows[0]?.cnt === 1
        ) {
          assertPass(
            'Real Postgres Connection A/B claim_or_create_in_app_delivery proved Lock wait in pg_stat_activity/pg_locks and returned in_progress with exactly 1 in_app log row',
            `blocker=${pidA}, blocked=${pidB}, wait=${lockEvidence3c.waitEventType}:${lockEvidence3c.waitEvent}, lockType=${lockEvidence3c.lockType}, mode=${lockEvidence3c.lockMode}`
          );
        } else {
          assertFail(
            'Real Postgres Connection A/B in_app contention check failed',
            JSON.stringify({ blockedBeforeCommit3c, inAppBlockedUntilCommit, lockEvidence3c, inAppA: pgInAppA.rows[0], inAppB: pgInAppB.rows[0], cnt: inAppCountRes.rows[0]?.cnt })
          );
        }
      } finally {
        await connA.query('ROLLBACK').catch(() => {});
        await connA.end().catch(() => {});
        await connB.end().catch(() => {});
        await connMon.end().catch(() => {});
      }
    }
  } catch (err: any) {
    assertFail('Live notification idempotency suite encountered fatal error', err?.message || String(err));
  } finally {
    const tripwireViolations = deactivateRealProviderTripwire();
    if (tripwireViolations.length === 0) {
      assertPass('Real external provider tripwire recorded ZERO unauthorized invocations');
    } else {
      assertFail('Tripwire violation detected', JSON.stringify(tripwireViolations));
    }

    const userIds = [patientId, caretakerId].filter(Boolean);
    for (const uid of userIds) {
      const { data: rows } = await supabaseAdmin.from('notifications').select('id').eq('patient_id', uid);
      for (const r of rows || []) {
        if (r?.id && !createdNotifIds.includes(r.id)) createdNotifIds.push(r.id);
      }
    }

    if (userIds.length > 0 || createdNotifIds.length > 0 || createdDoseIds.length > 0) {
      const cleanup = await cleanupSyntheticTestResources({
        client: supabaseAdmin,
        userIds,
        doseIds: createdDoseIds,
        notificationIds: createdNotifIds,
      });
      if (cleanup.success) {
        assertPass(`Synthetic fixture cleanup succeeded (${cleanup.cleanedOperations} operations, 0 errors)`);
      } else {
        assertFail('Synthetic fixture cleanup failed', cleanup.errors.join('; '));
      }
    }
  }

  console.log('\n========================================================================');
  console.log(' LIVE NOTIFICATION IDEMPOTENCY & POSTGRES CONCURRENCY RESULTS:');
  console.log(` PASSED: ${passed}, FAILED: ${failed}, BLOCKED: ${blocked}`);
  console.log('========================================================================\n');

  if (failed > 0 || blocked > 0 || passed === 0) {
    process.exit(1);
  }
}

runLiveNotificationIdempotencySuite().catch(err => {
  console.error('Fatal live idempotency suite error:', err);
  process.exit(1);
});
