import path from 'path';
import dotenv from 'dotenv';
import { MedicationScheduler } from '../schedulers/medicationScheduler';
import { ScheduleService } from '../services/scheduleService';
import { InventoryService } from '../services/inventoryService';
import { DoseService } from '../services/doseService';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { NotificationManager } from '../notifications/notificationManager';
import { InAppProvider } from '../notifications/inAppProvider';
import { NotificationProvider, DeliveryResult } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  cleanupSyntheticTestResources,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
} from '../notifications/syntheticTestBoundary';
import { createMockSupabaseClient } from './helpers/mockSupabaseClient';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

interface OfflineFixtureDeps {
  mockClient: ReturnType<typeof createMockSupabaseClient>;
  mockEmail: ReturnType<typeof createSafeMockExternalProvider>;
  notifier: NotificationManager;
  outbox: NotificationOutbox;
  scheduleService: ScheduleService;
}

function buildIsolatedStack(
  mockClient: ReturnType<typeof createMockSupabaseClient>,
  workerId: string
): OfflineFixtureDeps {
  const mockEmail = createSafeMockExternalProvider('email');
  const providers = new Map<string, NotificationProvider>([
    ['in_app', new InAppProvider(mockClient)],
    ['email', mockEmail],
    ['whatsapp', createSafeMockExternalProvider('whatsapp')],
    ['sms', createSafeMockExternalProvider('sms')],
    ['push', createSafeMockExternalProvider('push')],
  ]);
  const outbox = new NotificationOutbox(`${workerId}_outbox`, mockClient, {
    forbidLiveExternalProviders: true,
  });
  const notifier = new NotificationManager(mockClient, outbox, providers, {
    requireMockOrSandboxExternalProviders: true,
  });
  const scheduleService = new ScheduleService(mockClient);

  return { mockClient, mockEmail, notifier, outbox, scheduleService };
}

function seedOverdueFixture(options: {
  doseId: string;
  patientId?: string;
  caretakerIds?: string[];
  extraDoseFields?: Record<string, any>;
}) {
  const patientId = options.patientId || 'off-patient-1';
  const caretakerIds = options.caretakerIds || ['off-caretaker-1'];
  const pastScheduled = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  const expiredGrace = new Date(Date.now() - 5 * 60 * 1000).toISOString();

  const profiles: any[] = [
    {
      id: patientId,
      email: `${patientId}@synthetic.invalid`,
      full_name: 'Offline Synthetic Patient',
      role: 'patient',
      timezone: 'Asia/Kolkata',
    },
  ];
  const preferences: any[] = [
    { user_id: patientId, in_app_enabled: true, email_enabled: true },
  ];
  const relationships: any[] = [];
  const permissions: any[] = [];

  caretakerIds.forEach((cid, idx) => {
    const relId = `rel-${options.doseId}-${idx}`;
    profiles.push({
      id: cid,
      email: `${cid}@synthetic.invalid`,
      full_name: `Offline Caretaker ${idx + 1}`,
      role: 'caretaker',
      timezone: 'Asia/Kolkata',
    });
    preferences.push({
      user_id: cid,
      in_app_enabled: true,
      email_enabled: true,
    });
    relationships.push({
      id: relId,
      patient_id: patientId,
      caretaker_id: cid,
      status: 'accepted',
    });
    permissions.push({
      id: `perm-${options.doseId}-${idx}`,
      relationship_id: relId,
      can_receive_overdue_alerts: true,
      notification_channels: ['in_app', 'email'],
    });
  });

  const mockClient = createMockSupabaseClient({
    profiles,
    preferences,
    patient_caretaker_relationships: relationships,
    caretaker_permissions: permissions,
    medicines: [
      {
        id: 'med-off-1',
        patient_id: patientId,
        name: 'Metformin Test',
        prescribed_dosage: '500mg',
        units_per_intake: 1,
        food_timing: 'after_food',
        status: 'active',
      },
    ],
    medication_schedules: [
      {
        id: 'sched-off-1',
        medicine_id: 'med-off-1',
        patient_id: patientId,
        scheduled_time: '08:00:00',
        dose_quantity: 1,
        grace_period_minutes: 30,
        is_active: true,
      },
    ],
    scheduled_doses: [
      {
        id: options.doseId,
        schedule_id: 'sched-off-1',
        medicine_id: 'med-off-1',
        patient_id: patientId,
        scheduled_date: '2026-01-10',
        scheduled_time: '08:00:00',
        scheduled_timestamp: pastScheduled,
        grace_period_expires_at: expiredGrace,
        dose_quantity: 1,
        status: 'pending',
        initial_reminder_sent: true,
        follow_up_reminder_sent: true,
        caretaker_alert_sent: false,
        patient_overdue_alert_sent: false,
        overdue_alert_state: 'pending',
        overdue_processing_started_at: null,
        overdue_worker_id: null,
        overdue_claim_token: null,
        overdue_last_error: null,
        ...(options.extraDoseFields || {}),
      },
    ],
  });

  return { mockClient, patientId, caretakerIds };
}

async function runOfflineSchedulerSuite() {
  console.log('========================================================================');
  console.log(' MEDITRACK – OFFLINE SCHEDULER RELIABILITY & CONCURRENCY SUITE');
  console.log(' [OFFLINE MODE: MockSupabaseClient + Safe Mock Providers]');
  console.log('========================================================================\n');

  activateRealProviderTripwire('test-scheduler-offline');
  const testCap = createTrustedSyntheticCapability('test-scheduler-offline');

  let passed = 0;
  let failed = 0;
  let cleanupFailed = 0;
  let cleanupOperations = 0;
  const cleanupErrors: string[] = [];

  function assert(title: string, condition: boolean, details?: string) {
    if (condition) {
      console.log(`✓ PASS ${title}`);
      passed++;
    } else {
      console.error(`✕ FAIL ${title}${details ? ` -> ${details}` : ''}`);
      failed++;
    }
  }

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Successful patient and caretaker alert dispatch
    // -------------------------------------------------------------------------
    console.log('--- Test 1: Successful patient and caretaker alert dispatch ---');
    {
      const { mockClient, patientId, caretakerIds } = seedOverdueFixture({
        doseId: 'dose-test-1',
        caretakerIds: ['ct-1-a', 'ct-1-b'],
      });
      const stack = buildIsolatedStack(mockClient, 'sched-1');
      const scheduler = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
        workerId: 'sched-worker-1',
      });

      await scheduler.processMedicationChecks({
        patientIds: [patientId],
        syntheticCapability: testCap,
      });

      const dose = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-1');
      const dispatches = mockClient._store.overdue_alert_dispatches.filter(d => d.dose_id === 'dose-test-1');
      const patientNotifs = mockClient._store.notifications.filter(
        n => n.recipient_id === patientId && n.type === 'caretaker_overdue_alert'
      );
      const caretakerNotifs = mockClient._store.notifications.filter(
        n => caretakerIds.includes(n.recipient_id) && n.type === 'caretaker_overdue_alert'
      );

      // Re-run scheduler cycle to confirm idempotency
      await scheduler.processMedicationChecks({
        patientIds: [patientId],
        syntheticCapability: testCap,
      });

      const totalNotifsAfterSecondRun = mockClient._store.notifications.length;

      assert(
        'Test 1: Transitions dose to overdue (never taken), dispatches patient & all caretakers once, marks completed',
        dose?.status === 'overdue' &&
          dose?.status !== 'taken' &&
          dose?.patient_overdue_alert_sent === true &&
          dose?.caretaker_alert_sent === true &&
          dose?.overdue_alert_state === 'completed' &&
          dispatches.length === 3 &&
          dispatches.every(d => d.status === 'dispatched') &&
          patientNotifs.length === 1 &&
          caretakerNotifs.length === 2 &&
          totalNotifsAfterSecondRun === 3 &&
          stack.mockEmail.sentPayloads.length === 0,
        JSON.stringify({ dose, dispatchesCount: dispatches.length, totalNotifsAfterSecondRun })
      );
    }

    // -------------------------------------------------------------------------
    // TEST 2: Patient dispatch failure -> Retry succeeds without duplicating caretaker
    // -------------------------------------------------------------------------
    console.log('\n--- Test 2: Patient dispatch failure ---');
    {
      const { mockClient, patientId, caretakerIds } = seedOverdueFixture({
        doseId: 'dose-test-2',
        caretakerIds: ['ct-2'],
      });
      const stack = buildIsolatedStack(mockClient, 'sched-2');
      let failPatient = true;
      const originalSynth = stack.notifier.notifySyntheticTest.bind(stack.notifier);
      (stack.notifier as any).notifySyntheticTest = async (params: any, cap: any) => {
        if (failPatient && params.recipientId === patientId && params.type === 'caretaker_overdue_alert') {
          throw new Error('Simulated patient gateway outage');
        }
        return originalSynth(params, cap);
      };

      const scheduler = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
        workerId: 'sched-worker-2',
      });

      await scheduler.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const doseAfterFail = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-2');
      const patDispatch1 = mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-test-2' && d.recipient_role === 'patient'
      );
      const ctDispatch1 = mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-test-2' && d.recipient_role === 'caretaker'
      );

      assert(
        'Test 2a: Patient dispatch failure keeps patient_overdue_alert_sent=false and overdue_alert_state=partial_failure (retry not suppressed)',
        doseAfterFail?.status === 'overdue' &&
          doseAfterFail?.patient_overdue_alert_sent === false &&
          doseAfterFail?.overdue_alert_state === 'partial_failure' &&
          patDispatch1?.status === 'failed' &&
          ctDispatch1?.status === 'dispatched',
        JSON.stringify({ doseAfterFail, patDispatch1, ctDispatch1 })
      );

      // Heal patient dispatch and retry
      failPatient = false;
      await scheduler.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const doseAfterRetry = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-2');
      const patNotifs = mockClient._store.notifications.filter(n => n.recipient_id === patientId);
      const ctNotifs = mockClient._store.notifications.filter(n => n.recipient_id === caretakerIds[0]);

      assert(
        'Test 2b: Retry delivers patient alert without resending already-dispatched caretaker alert',
        doseAfterRetry?.status === 'overdue' &&
          doseAfterRetry?.patient_overdue_alert_sent === true &&
          doseAfterRetry?.caretaker_alert_sent === true &&
          doseAfterRetry?.overdue_alert_state === 'completed' &&
          patNotifs.length === 1 &&
          ctNotifs.length === 1,
        JSON.stringify({ doseAfterRetry, patCount: patNotifs.length, ctCount: ctNotifs.length })
      );
    }

    // -------------------------------------------------------------------------
    // TEST 3 & TEST 4: Caretaker dispatch failure after patient succeeds + Retry after partial failure
    // -------------------------------------------------------------------------
    console.log('\n--- Test 3 & Test 4: Caretaker dispatch failure after patient succeeds & Partial-failure retry ---');
    {
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-test-34',
        caretakerIds: ['ct-34-ok', 'ct-34-fail'],
      });
      const stack = buildIsolatedStack(mockClient, 'sched-34');
      let failSecondCaretaker = true;
      const originalSynth = stack.notifier.notifySyntheticTest.bind(stack.notifier);
      (stack.notifier as any).notifySyntheticTest = async (params: any, cap: any) => {
        if (failSecondCaretaker && params.recipientId === 'ct-34-fail' && params.type === 'caretaker_overdue_alert') {
          return {
            notificationId: 'failed-synth-ct-id',
            results: [{ channel: 'email', success: false, isTestMode: true, error: 'Caretaker 2 transport unavailable' }] as DeliveryResult[],
          };
        }
        return originalSynth(params, cap);
      };

      const scheduler = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
        workerId: 'sched-worker-34',
      });

      await scheduler.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const dosePartial = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-34');
      const dispPat = mockClient._store.overdue_alert_dispatches.find(d => d.recipient_id === patientId);
      const dispCt1 = mockClient._store.overdue_alert_dispatches.find(d => d.recipient_id === 'ct-34-ok');
      const dispCt2 = mockClient._store.overdue_alert_dispatches.find(d => d.recipient_id === 'ct-34-fail');

      assert(
        'Test 3: Patient success + Caretaker 2 failure sets patient_overdue_alert_sent=true, caretaker_alert_sent=false, overdue_alert_state=partial_failure',
        dosePartial?.status === 'overdue' &&
          dosePartial?.patient_overdue_alert_sent === true &&
          dosePartial?.caretaker_alert_sent === false &&
          dosePartial?.overdue_alert_state === 'partial_failure' &&
          dispPat?.status === 'dispatched' &&
          dispCt1?.status === 'dispatched' &&
          dispCt2?.status === 'failed',
        JSON.stringify({ dosePartial, dispPat: dispPat?.status, dispCt1: dispCt1?.status, dispCt2: dispCt2?.status })
      );

      // Heal Caretaker 2 and retry
      failSecondCaretaker = false;
      await scheduler.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const doseComplete = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-34');
      const patNotifs = mockClient._store.notifications.filter(n => n.recipient_id === patientId);
      const ct1Notifs = mockClient._store.notifications.filter(n => n.recipient_id === 'ct-34-ok');
      const ct2Notifs = mockClient._store.notifications.filter(n => n.recipient_id === 'ct-34-fail');

      assert(
        'Test 4: Retry dispatches ONLY failed Caretaker 2 (patient and Caretaker 1 are NOT resent) and completes dose',
        doseComplete?.status === 'overdue' &&
          doseComplete?.patient_overdue_alert_sent === true &&
          doseComplete?.caretaker_alert_sent === true &&
          doseComplete?.overdue_alert_state === 'completed' &&
          patNotifs.length === 1 &&
          ct1Notifs.length === 1 &&
          ct2Notifs.length === 1,
        JSON.stringify({ doseComplete, counts: [patNotifs.length, ct1Notifs.length, ct2Notifs.length] })
      );
    }

    // -------------------------------------------------------------------------
    // TEST 5: Two scheduler instances attempting the same overdue dose concurrently
    // -------------------------------------------------------------------------
    console.log('\n--- Test 5: Two scheduler instances racing on the same overdue dose ---');
    {
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-test-5',
        caretakerIds: ['ct-5'],
      });
      const stackA = buildIsolatedStack(mockClient, 'sched-race-a');
      const stackB = buildIsolatedStack(mockClient, 'sched-race-b');

      // Add a tiny async delay during dispatch on both instances to overlap execution
      const wrapDelay = (mgr: NotificationManager) => {
        const orig = mgr.notifySyntheticTest.bind(mgr);
        (mgr as any).notifySyntheticTest = async (params: any, cap: any) => {
          await new Promise(r => setTimeout(r, 15));
          return orig(params, cap);
        };
      };
      wrapDelay(stackA.notifier);
      wrapDelay(stackB.notifier);

      const schedulerA = new MedicationScheduler({
        client: mockClient,
        scheduleService: stackA.scheduleService,
        notificationManager: stackA.notifier,
        notificationOutbox: stackA.outbox,
        workerId: 'concurrent-sched-A',
      });
      const schedulerB = new MedicationScheduler({
        client: mockClient,
        scheduleService: stackB.scheduleService,
        notificationManager: stackB.notifier,
        notificationOutbox: stackB.outbox,
        workerId: 'concurrent-sched-B',
      });

      await Promise.all([
        schedulerA.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap }),
        schedulerB.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap }),
      ]);

      const doseAfterRace = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-5');
      const patNotifs = mockClient._store.notifications.filter(n => n.recipient_id === patientId);
      const ctNotifs = mockClient._store.notifications.filter(n => n.recipient_id === 'ct-5');

      assert(
        'Test 5: Concurrent scheduler instances emit ZERO duplicate patient or caretaker alerts',
        doseAfterRace?.status === 'overdue' &&
          doseAfterRace?.patient_overdue_alert_sent === true &&
          doseAfterRace?.caretaker_alert_sent === true &&
          doseAfterRace?.overdue_alert_state === 'completed' &&
          patNotifs.length === 1 &&
          ctNotifs.length === 1,
        JSON.stringify({ patCount: patNotifs.length, ctCount: ctNotifs.length, doseAfterRace })
      );
    }

    // -------------------------------------------------------------------------
    // TEST 6: Recovery after worker interruption (+ stale worker fencing + never auto-taken)
    // -------------------------------------------------------------------------
    console.log('\n--- Test 6: Recovery after worker interruption & stale claim fencing ---');
    {
      const stalledStartedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const staleClaimToken = 'crashed-worker-claim-token-001';
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-test-6',
        caretakerIds: ['ct-6'],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'processing',
          overdue_processing_started_at: stalledStartedAt,
          overdue_worker_id: 'crashed-scheduler-1',
          overdue_claim_token: staleClaimToken,
          patient_overdue_alert_sent: false,
          caretaker_alert_sent: false,
        },
      });

      // Simulate that the crashed worker already delivered the patient alert before crashing mid-dose
      mockClient._store.notifications.push({
        id: 'existing-pat-notif-6',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-test-6',
        type: 'caretaker_overdue_alert',
        status: 'sent',
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-pat-6',
        dose_id: 'dose-test-6',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'dispatched',
        notification_id: 'existing-pat-notif-6',
        attempts: 1,
      });

      const stackRecovery = buildIsolatedStack(mockClient, 'sched-rec-2');
      const recoveryScheduler = new MedicationScheduler({
        client: mockClient,
        scheduleService: stackRecovery.scheduleService,
        notificationManager: stackRecovery.notifier,
        notificationOutbox: stackRecovery.outbox,
        workerId: 'recovery-scheduler-2',
        overdueStallTimeoutMs: 120000,
      });

      await recoveryScheduler.processMedicationChecks({
        patientIds: [patientId],
        syntheticCapability: testCap,
      });

      // Simulate crashed worker waking up later and attempting stale CAS finalize
      const { data: staleFinalizeRows } = await mockClient
        .from('scheduled_doses')
        .update({ overdue_alert_state: 'partial_failure', caretaker_alert_sent: false })
        .eq('id', 'dose-test-6')
        .eq('status', 'overdue')
        .eq('overdue_claim_token', staleClaimToken)
        .select('id');

      const recoveredDose = mockClient._store.scheduled_doses.find(d => d.id === 'dose-test-6');
      const patNotifs = mockClient._store.notifications.filter(n => n.recipient_id === patientId);
      const ctNotifs = mockClient._store.notifications.filter(n => n.recipient_id === 'ct-6');

      assert(
        'Test 6: Reclaims stalled dose, completes missing caretaker alert, preserves patient alert without resending, fences out stale claim',
        recoveredDose?.status === 'overdue' &&
          recoveredDose?.status !== 'taken' &&
          recoveredDose?.patient_overdue_alert_sent === true &&
          recoveredDose?.caretaker_alert_sent === true &&
          recoveredDose?.overdue_alert_state === 'completed' &&
          recoveredDose?.overdue_claim_token !== staleClaimToken &&
          staleFinalizeRows.length === 0 &&
          patNotifs.length === 1 &&
          ctNotifs.length === 1,
        JSON.stringify({ recoveredDose, staleRows: staleFinalizeRows.length, counts: [patNotifs.length, ctNotifs.length] })
      );
    }

    // -------------------------------------------------------------------------
    // TEST 7: Fail closed when migration 003 columns are missing + cleanup error separation
    // -------------------------------------------------------------------------
    console.log('\n--- Test 7: Missing migration 003 fail-closed & deterministic cleanup ---');
    {
      const baseEmptyClient = createMockSupabaseClient();
      const unmigratedClient: any = {
        from: (table: string) => {
          const qb = baseEmptyClient.from(table);
          const origSelect = qb.select.bind(qb);
          qb.select = (fields?: string, opts?: any) => {
            const inner = origSelect(fields, opts);
            if (typeof fields === 'string' && fields.includes('overdue_alert_state')) {
              inner.then = (resolve: any, reject: any) =>
                Promise.resolve({
                  data: null,
                  error: {
                    code: '42703',
                    message: 'column scheduled_doses.overdue_alert_state does not exist',
                  },
                }).then(resolve, reject);
            }
            return inner;
          };
          return qb;
        },
      };

      const { mockClient: okClient } = seedOverdueFixture({ doseId: 'dose-test-clean' });
      const stack = buildIsolatedStack(okClient, 'unmigrated-check');
      const unmigratedScheduler = new MedicationScheduler({
        client: unmigratedClient,
        scheduleService: new ScheduleService(unmigratedClient),
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
      });

      let threwMigrationErr = false;
      try {
        await unmigratedScheduler.processMedicationChecks();
      } catch (err: any) {
        threwMigrationErr = err.message.includes('[DATABASE MIGRATION REQUIRED]') && err.message.includes('003_overdue_alert_reliability.sql');
      }

      assert('Missing 003 migration fails closed with [DATABASE MIGRATION REQUIRED]', threwMigrationErr);

      // Verify DoseService.markAsTaken works cleanly offline too and never conflicts with cleanup
      const cleanInvService = new InventoryService({
        client: okClient,
        notificationManager: stack.notifier,
        syntheticCapability: testCap,
      });
      const cleanDoseService = new DoseService({
        client: okClient,
        inventoryService: cleanInvService,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        syntheticCapability: testCap,
      });
      okClient._store.medicine_inventory.push({
        id: 'inv-clean-1',
        medicine_id: 'med-off-1',
        patient_id: 'off-patient-1',
        current_stock: 10,
        low_stock_threshold: 2,
        unit_name: 'tablets',
        low_stock_alert_sent: false,
      });
      await cleanDoseService.markAsTaken('dose-test-clean', 'off-patient-1');

      const notifIds = okClient._store.notifications.map(n => n.id);
      const cleanupRes = await cleanupSyntheticTestResources({
        client: okClient,
        userIds: ['off-patient-1', 'off-caretaker-1'],
        doseIds: ['dose-test-clean'],
        notificationIds: notifIds,
        relationshipIds: ['rel-dose-test-clean-0'],
      });
      cleanupOperations = cleanupRes.cleanedOperations;
      if (!cleanupRes.success) {
        cleanupFailed += cleanupRes.errors.length;
        cleanupErrors.push(...cleanupRes.errors);
      }

      assert(
        'Offline cleanup removes overdue dispatches, notifications, doses, schedules, and profiles completely',
        cleanupRes.success &&
          okClient._store.overdue_alert_dispatches.length === 0 &&
          okClient._store.notifications.length === 0 &&
          okClient._store.scheduled_doses.length === 0 &&
          okClient._store.profiles.length === 0
      );
    }
  } finally {
    const violations = deactivateRealProviderTripwire();
    assert(
      'Real external provider tripwire recorded ZERO invocations during offline scheduler suite',
      violations.length === 0,
      JSON.stringify(violations)
    );
  }

  console.log('\n========================================================================');
  console.log(' OFFLINE SCHEDULER SUITE RESULTS (MOCK DB + MOCK PROVIDERS):');
  console.log(` PASSED: ${passed}, FAILED: ${failed}`);
  console.log(` CLEANUP STATUS: ${cleanupFailed === 0 ? `SUCCESS (${cleanupOperations} operations)` : `FAILED (${cleanupFailed} errors)`}`);
  if (cleanupErrors.length > 0) {
    console.error(` CLEANUP ERRORS:\n  - ${cleanupErrors.join('\n  - ')}`);
  }
  console.log('========================================================================\n');

  if (failed > 0 || cleanupFailed > 0 || passed === 0) {
    process.exit(1);
  }
}

runOfflineSchedulerSuite().catch(err => {
  console.error('Fatal offline scheduler suite error:', err);
  process.exit(1);
});
