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

    // -------------------------------------------------------------------------
    // TEST 8 - TEST 12: Existing notification_id Delivery-Log Handling & Fail-Closed Reads
    // -------------------------------------------------------------------------
    console.log('\n--- Tests 8-12: Delivery-Log Read/Refresh Error Fail-Closed & Pending/Failed Logs ---');
    {
      // Test 8 (Case 1): Existing notification with successful delivery logs promotes without dispatchAlert
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-log-1',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
        },
      });
      mockClient._store.notifications.push({
        id: 'notif-exist-1',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-log-1',
        type: 'caretaker_overdue_alert',
        status: 'delivered',
      });
      mockClient._store.notification_delivery_logs.push({
        id: 'dlog-exist-1',
        notification_id: 'notif-exist-1',
        channel: 'email',
        status: 'simulated_test_mode',
        attempts: 1,
        provider_response: { outbox_state: 'delivered' },
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-exist-1',
        dose_id: 'dose-log-1',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: 'notif-exist-1',
        attempts: 1,
      });

      const stack1 = buildIsolatedStack(mockClient, 'log-case-1');
      let dispatchCalls1 = 0;
      const origSynth1 = stack1.notifier.notifySyntheticTest.bind(stack1.notifier);
      (stack1.notifier as any).notifySyntheticTest = async (p: any, c: any) => {
        dispatchCalls1++;
        return origSynth1(p, c);
      };

      const sched1 = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack1.scheduleService,
        notificationManager: stack1.notifier,
        notificationOutbox: stack1.outbox,
      });
      await sched1.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const dose1 = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-1');
      const disp1 = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-1');
      assert(
        'Test 8 (Case 1): Existing notification with terminal delivered logs promotes to dispatched without duplicate notify calls',
        dispatchCalls1 === 0 &&
          mockClient._store.notifications.length === 1 &&
          disp1?.status === 'dispatched' &&
          dose1?.patient_overdue_alert_sent === true &&
          dose1?.overdue_alert_state === 'completed'
      );
    }

    {
      // Test 9 (Case 2): Existing notification with pending channel log processes outbox on ready retry without duplicate notification
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-log-2',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
        },
      });
      mockClient._store.notifications.push({
        id: 'notif-exist-2',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-log-2',
        type: 'caretaker_overdue_alert',
        status: 'sent',
      });
      mockClient._store.notification_delivery_logs.push({
        id: 'dlog-exist-2',
        notification_id: 'notif-exist-2',
        channel: 'email',
        recipient_address: `${patientId}@synthetic.invalid`,
        status: 'pending',
        attempts: 1,
        provider_response: {
          outbox_state: 'retry_scheduled',
          idempotency_key: 'k-pend-2',
          attempts: 1,
          max_attempts: 3,
          next_retry_at: new Date(Date.now() + 60000).toISOString(), // still backing off in future
        },
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-exist-2',
        dose_id: 'dose-log-2',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: 'notif-exist-2',
        attempts: 1,
      });

      const stack2 = buildIsolatedStack(mockClient, 'log-case-2');
      let dispatchCalls2 = 0;
      (stack2.notifier as any).notifySyntheticTest = async () => {
        dispatchCalls2++;
        throw new Error('Should not call dispatchAlert when existing logs exist');
      };

      const sched2 = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack2.scheduleService,
        notificationManager: stack2.notifier,
        notificationOutbox: stack2.outbox,
      });

      // Cycle A: next_retry_at is in future -> remains pending/failed, 0 duplicate dispatches
      await sched2.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const dispPendingAfterA = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-2');
      const doseAfterA = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-2');

      // Advance retry timestamp so Cycle B delivers the pending log cleanly
      mockClient._store.notification_delivery_logs[0].provider_response.next_retry_at = new Date(
        Date.now() - 1000
      ).toISOString();
      await sched2.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const dispPendingAfterB = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-2');
      const doseAfterB = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-2');
      const finalLogB = mockClient._store.notification_delivery_logs[0];

      assert(
        'Test 9 (Case 2): Pending channel logs wait cleanly, complete via outbox when due, and never call dispatchAlert',
        dispatchCalls2 === 0 &&
          mockClient._store.notifications.length === 1 &&
          dispPendingAfterA?.status === 'failed' &&
          doseAfterA?.overdue_alert_state === 'partial_failure' &&
          dispPendingAfterB?.status === 'dispatched' &&
          doseAfterB?.overdue_alert_state === 'completed' &&
          finalLogB?.status === 'delivered'
      );
    }

    {
      // Test 10 (Case 3): Existing notification with failed (dead-letter) channel log keeps failed state without dispatchAlert
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-log-3',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
        },
      });
      mockClient._store.notifications.push({
        id: 'notif-exist-3',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-log-3',
        type: 'caretaker_overdue_alert',
        status: 'failed',
      });
      mockClient._store.notification_delivery_logs.push({
        id: 'dlog-exist-3',
        notification_id: 'notif-exist-3',
        channel: 'email',
        status: 'failed',
        error_message: 'Dead Letter: permanent 550 bounce',
        attempts: 3,
        provider_response: { outbox_state: 'dead_letter' },
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-exist-3',
        dose_id: 'dose-log-3',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: 'notif-exist-3',
        attempts: 1,
      });

      const stack3 = buildIsolatedStack(mockClient, 'log-case-3');
      let dispatchCalls3 = 0;
      (stack3.notifier as any).notifySyntheticTest = async () => {
        dispatchCalls3++;
        return { notificationId: 'unexpected-dup', results: [] };
      };

      const sched3 = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack3.scheduleService,
        notificationManager: stack3.notifier,
        notificationOutbox: stack3.outbox,
      });
      await sched3.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const disp3 = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-3');
      const dose3 = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-3');
      assert(
        'Test 10 (Case 3): Existing notification with failed channel logs stays failed, preserves notification_id, and calls dispatchAlert 0 times',
        dispatchCalls3 === 0 &&
          mockClient._store.notifications.length === 1 &&
          disp3?.status === 'failed' &&
          disp3?.notification_id === 'notif-exist-3' &&
          Boolean(disp3?.last_error?.includes('550 bounce')) &&
          dose3?.patient_overdue_alert_sent === false &&
          dose3?.overdue_alert_state === 'partial_failure'
      );
    }

    {
      // Test 11 (Case 4): Initial delivery-log read error FAILS CLOSED without creating a duplicate notification
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-log-4',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
        },
      });
      mockClient._store.notifications.push({
        id: 'notif-exist-4',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-log-4',
        type: 'caretaker_overdue_alert',
        status: 'delivered',
      });
      mockClient._store.notification_delivery_logs.push({
        id: 'dlog-exist-4',
        notification_id: 'notif-exist-4',
        channel: 'email',
        status: 'delivered',
        attempts: 1,
        provider_response: { outbox_state: 'delivered' },
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-exist-4',
        dose_id: 'dose-log-4',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: 'notif-exist-4',
        attempts: 1,
      });

      let failInitialLogRead = true;
      const baseFrom4 = mockClient.from.bind(mockClient);
      const wrappedClient4: any = {
        ...mockClient,
        from: (table: string) => {
          const qb = baseFrom4(table);
          if (table === 'notification_delivery_logs' && failInitialLogRead) {
            const origSelect = qb.select.bind(qb);
            qb.select = (fields?: string, opts?: any) => {
              const inner = origSelect(fields, opts);
              inner.then = (resolve: any, reject: any) =>
                Promise.resolve({ data: null, error: { message: 'transient delivery_logs read timeout' } }).then(
                  resolve,
                  reject
                );
              return inner;
            };
          }
          return qb;
        },
      };

      const stack4 = buildIsolatedStack(wrappedClient4, 'log-case-4');
      let dispatchCalls4 = 0;
      (stack4.notifier as any).notifySyntheticTest = async () => {
        dispatchCalls4++;
        return { notificationId: 'dup-notif-4', results: [{ channel: 'in_app', success: true, isTestMode: false }] };
      };

      const sched4 = new MedicationScheduler({
        client: wrappedClient4,
        scheduleService: stack4.scheduleService,
        notificationManager: stack4.notifier,
        notificationOutbox: stack4.outbox,
      });

      // Cycle 1: log read fails -> fails closed, ZERO calls to dispatchAlert
      await sched4.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const disp4AfterFail = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-4');
      const dose4AfterFail = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-4');

      // Cycle 2: log read succeeds -> safely promotes without calling dispatchAlert
      failInitialLogRead = false;
      await sched4.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const disp4AfterRecover = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-4');
      const dose4AfterRecover = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-4');

      assert(
        'Test 11 (Case 4): Initial log query failure does NOT call dispatchAlert or create duplicates, preserves notification_id, and retries safely',
        dispatchCalls4 === 0 &&
          mockClient._store.notifications.length === 1 &&
          disp4AfterFail?.status === 'failed' &&
          disp4AfterFail?.notification_id === 'notif-exist-4' &&
          Boolean(disp4AfterFail?.last_error?.includes('transient delivery_logs read timeout')) &&
          dose4AfterFail?.patient_overdue_alert_sent === false &&
          dose4AfterFail?.overdue_alert_state === 'partial_failure' &&
          disp4AfterRecover?.status === 'dispatched' &&
          dose4AfterRecover?.patient_overdue_alert_sent === true &&
          dose4AfterRecover?.overdue_alert_state === 'completed'
      );
    }

    {
      // Test 12 (Case 5): Refreshed delivery-log query error does NOT use stale results and does NOT call dispatchAlert
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-log-5',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
        },
      });
      mockClient._store.notifications.push({
        id: 'notif-exist-5',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-log-5',
        type: 'caretaker_overdue_alert',
        status: 'delivered',
      });
      // Already delivered log, though we simulate refresh select error on 2nd select call
      mockClient._store.notification_delivery_logs.push({
        id: 'dlog-exist-5',
        notification_id: 'notif-exist-5',
        channel: 'email',
        status: 'delivered',
        attempts: 1,
        provider_response: { outbox_state: 'delivered' },
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-exist-5',
        dose_id: 'dose-log-5',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: 'notif-exist-5',
        attempts: 1,
      });

      let logSelectSeq = 0;
      let failRefreshQuery = true;
      const baseFrom5 = mockClient.from.bind(mockClient);
      const wrappedClient5: any = {
        ...mockClient,
        from: (table: string) => {
          const qb = baseFrom5(table);
          if (table === 'notification_delivery_logs' && failRefreshQuery) {
            const origSelect = qb.select.bind(qb);
            qb.select = (fields?: string, opts?: any) => {
              const inner = origSelect(fields, opts);
              if (typeof fields === 'string' && fields.includes('error_message')) {
                // This is specifically the refreshedLogs query
                logSelectSeq++;
                inner.then = (resolve: any, reject: any) =>
                  Promise.resolve({ data: null, error: { message: 'refreshedLogs DB timeout' } }).then(resolve, reject);
              }
              return inner;
            };
          }
          return qb;
        },
      };

      const stack5 = buildIsolatedStack(wrappedClient5, 'log-case-5');
      let dispatchCalls5 = 0;
      (stack5.notifier as any).notifySyntheticTest = async () => {
        dispatchCalls5++;
        return { notificationId: 'dup-notif-5', results: [] };
      };

      const sched5 = new MedicationScheduler({
        client: wrappedClient5,
        scheduleService: stack5.scheduleService,
        notificationManager: stack5.notifier,
        notificationOutbox: stack5.outbox,
      });

      await sched5.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const disp5AfterRefreshFail = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-5');
      const dose5AfterRefreshFail = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-5');

      // Retry with refresh query restored -> recovers cleanly
      failRefreshQuery = false;
      await sched5.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const disp5AfterHeal = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-exist-5');
      const dose5AfterHeal = mockClient._store.scheduled_doses.find(d => d.id === 'dose-log-5');

      assert(
        'Test 12 (Case 5): Refreshed log query error ignores stale logs, refuses dispatchAlert (0 duplicates), and retries cleanly',
        logSelectSeq === 1 &&
          dispatchCalls5 === 0 &&
          mockClient._store.notifications.length === 1 &&
          disp5AfterRefreshFail?.status === 'failed' &&
          Boolean(disp5AfterRefreshFail?.last_error?.includes('refreshedLogs DB timeout')) &&
          dose5AfterRefreshFail?.patient_overdue_alert_sent === false &&
          dose5AfterRefreshFail?.overdue_alert_state === 'partial_failure' &&
          disp5AfterHeal?.status === 'dispatched' &&
          dose5AfterHeal?.overdue_alert_state === 'completed'
      );
    }

    // -------------------------------------------------------------------------
    // TEST 13 - TEST 16: Durable State-Update Failure Handling on overdue_alert_dispatches
    // -------------------------------------------------------------------------
    console.log('\n--- Tests 13-16: Failure Injection on overdue_alert_dispatches State Updates ---');
    function wrapDispatchUpdateFailure(
      mockClient: ReturnType<typeof createMockSupabaseClient>,
      shouldFailUpdate: (fields: any) => string | null
    ) {
      const baseFrom = mockClient.from.bind(mockClient);
      const baseRpc = mockClient.rpc.bind(mockClient);
      return {
        ...mockClient,
        rpc: async (fnName: string, params: Record<string, any> = {}) => {
          if (fnName === 'fenced_update_overdue_dispatch') {
            const errMsg = shouldFailUpdate({
              status: params.p_status,
              notification_id: params.p_notification_id,
              attempts: params.p_attempts,
              last_error: params.p_last_error,
              dispatched_at: params.p_dispatched_at,
            });
            if (errMsg) {
              return { data: null, error: { code: 'XX000', message: errMsg } };
            }
          }
          return baseRpc(fnName, params);
        },
        from: (table: string) => {
          const qb = baseFrom(table);
          if (table === 'overdue_alert_dispatches') {
            const origUpdate = qb.update.bind(qb);
            qb.update = (payload: any) => {
              const errMsg = shouldFailUpdate(payload);
              const uq = origUpdate(payload);
              if (errMsg) {
                uq.then = (resolve: any, reject: any) =>
                  Promise.resolve({ data: null, error: { message: errMsg } }).then(resolve, reject);
                const origSelect = uq.select.bind(uq);
                uq.select = () => ({
                  then: (resolve: any, reject: any) =>
                    Promise.resolve({ data: null, error: { message: errMsg } }).then(resolve, reject),
                  single: async () => ({ data: null, error: { message: errMsg } }),
                });
              }
              return uq;
            };
          }
          return qb;
        },
      };
    }

    {
      // Test 13: Successful-dispatch state update fails -> must NOT report ok/completed -> retries without duplicate notif
      const { mockClient, patientId } = seedOverdueFixture({ doseId: 'dose-upd-1', caretakerIds: [] });
      let failDispatchedWrite = true;
      const wrapped = wrapDispatchUpdateFailure(mockClient, fields =>
        failDispatchedWrite && fields.status === 'dispatched' ? 'DB write failed saving dispatched status' : null
      );
      const stack = buildIsolatedStack(wrapped, 'upd-fail-1');
      const sched = new MedicationScheduler({
        client: wrapped,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
      });

      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const doseAfterWriteErr = mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-1');
      const dispAfterWriteErr = mockClient._store.overdue_alert_dispatches.find(d => d.dose_id === 'dose-upd-1');

      // Allow DB write on next cycle -> recovers created notification without creating a second notification
      failDispatchedWrite = false;
      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const doseRecovered = mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-1');
      const dispRecovered = mockClient._store.overdue_alert_dispatches.find(d => d.dose_id === 'dose-upd-1');

      assert(
        'Test 13: Failed dispatched state update blocks completed status and recovers cleanly on retry without duplicate notifications',
        doseAfterWriteErr?.patient_overdue_alert_sent === false &&
          doseAfterWriteErr?.overdue_alert_state === 'partial_failure' &&
          Boolean(doseAfterWriteErr?.overdue_last_error?.includes('DB write failed saving dispatched status')) &&
          dispAfterWriteErr?.status === 'pending' &&
          doseRecovered?.patient_overdue_alert_sent === true &&
          doseRecovered?.overdue_alert_state === 'completed' &&
          dispRecovered?.status === 'dispatched' &&
          mockClient._store.notifications.length === 1
      );
    }

    {
      // Test 14 & 15: Failed-dispatch state update fails AND retry-attempt update fails
      const { mockClient, patientId } = seedOverdueFixture({ doseId: 'dose-upd-23', caretakerIds: [] });
      let failFailedWrite = true;
      const attemptsSeenInDbErrors: number[] = [];
      const wrapped = wrapDispatchUpdateFailure(mockClient, fields => {
        if (failFailedWrite && fields.status === 'failed') {
          attemptsSeenInDbErrors.push(fields.attempts);
          return `DB write failure on failed-status attempt ${fields.attempts}`;
        }
        return null;
      });
      const stack = buildIsolatedStack(wrapped, 'upd-fail-23');
      let shouldDispatchFail = true;
      const origSynth = stack.notifier.notifySyntheticTest.bind(stack.notifier);
      (stack.notifier as any).notifySyntheticTest = async (p: any, c: any) => {
        if (shouldDispatchFail) throw new Error('Provider gateway timeout');
        return origSynth(p, c);
      };
      const sched = new MedicationScheduler({
        client: wrapped,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
      });

      // Attempt 1 fails dispatch AND fails state write
      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const dose1 = { ...mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-23') };

      // Attempt 2 (retry) fails dispatch AND fails retry-attempt update
      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const dose2 = { ...mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-23') };

      // Heal both and verify retry succeeds
      failFailedWrite = false;
      shouldDispatchFail = false;
      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const dose3 = mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-23');

      assert(
        'Tests 14 & 15: Failed-dispatch and retry-attempt DB write errors are surfaced and never misreported as dispatched',
        dose1.patient_overdue_alert_sent === false &&
          dose1.overdue_alert_state === 'partial_failure' &&
          Boolean(dose1.overdue_last_error?.includes('Provider gateway timeout')) &&
          Boolean(dose1.overdue_last_error?.includes('DB write failure on failed-status attempt 1')) &&
          dose2.overdue_alert_state === 'partial_failure' &&
          attemptsSeenInDbErrors.length === 2 &&
          dose3?.patient_overdue_alert_sent === true &&
          dose3?.overdue_alert_state === 'completed'
      );
    }

    {
      // Test 16: Existing-log recovery update fails -> must NOT mark completed, must retry and succeed later
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-upd-4',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
        },
      });
      mockClient._store.notifications.push({
        id: 'notif-rec-upd-4',
        recipient_id: patientId,
        patient_id: patientId,
        dose_id: 'dose-upd-4',
        type: 'caretaker_overdue_alert',
        status: 'sent',
      });
      mockClient._store.notification_delivery_logs.push({
        id: 'dlog-rec-upd-4',
        notification_id: 'notif-rec-upd-4',
        channel: 'email',
        status: 'simulated_test_mode',
        attempts: 1,
        provider_response: { outbox_state: 'delivered' },
      });
      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-rec-upd-4',
        dose_id: 'dose-upd-4',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: 'notif-rec-upd-4',
        attempts: 1,
      });

      let failRecoveryWrite = true;
      const wrapped = wrapDispatchUpdateFailure(mockClient, fields =>
        failRecoveryWrite && fields.status === 'dispatched' ? 'DB write failed on recovered dispatched row' : null
      );
      const stack = buildIsolatedStack(wrapped, 'upd-fail-4');
      let dispatchCalls = 0;
      (stack.notifier as any).notifySyntheticTest = async () => {
        dispatchCalls++;
        return { notificationId: 'dup', results: [] };
      };
      const sched = new MedicationScheduler({
        client: wrapped,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
      });

      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const doseAfterFail = { ...mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-4') };
      const dispAfterFail = { ...mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-rec-upd-4') };

      failRecoveryWrite = false;
      await sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      const doseAfterHeal = mockClient._store.scheduled_doses.find(d => d.id === 'dose-upd-4');
      const dispAfterHeal = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-rec-upd-4');

      assert(
        'Test 16: Failed existing-log recovery update refuses ok=true, keeps partial_failure, and finishes on next cycle with 0 dispatchAlert calls',
        dispatchCalls === 0 &&
          doseAfterFail.patient_overdue_alert_sent === false &&
          doseAfterFail.overdue_alert_state === 'partial_failure' &&
          dispAfterFail.status === 'failed' &&
          doseAfterHeal?.patient_overdue_alert_sent === true &&
          doseAfterHeal?.overdue_alert_state === 'completed' &&
          dispAfterHeal?.status === 'dispatched'
      );
    }

    // -------------------------------------------------------------------------
    // TEST 17 & TEST 18: Mid-Processing Claim Loss & Dose Confirmed Taken Race Fences
    // -------------------------------------------------------------------------
    console.log('\n--- Tests 17-18: Claim Loss While Processing & Concurrent Dose Taken Fencing ---');
    {
      // Test 17: Worker A loses claim while paused inside dispatchAlert -> Worker B reclaims & completes -> Worker A cannot overwrite
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-fence-loss',
        caretakerIds: [],
      });
      const stackA = buildIsolatedStack(mockClient, 'fence-worker-a');
      const stackB = buildIsolatedStack(mockClient, 'fence-worker-b');

      let releaseWorkerA!: () => void;
      const workerAGate = new Promise<void>(resolve => {
        releaseWorkerA = resolve;
      });
      let notifyStarted!: () => void;
      const workerAEnteredNotify = new Promise<void>(resolve => {
        notifyStarted = resolve;
      });

      (stackA.notifier as any).notifySyntheticTest = async () => {
        notifyStarted();
        await workerAGate;
        // Simulate Worker A subsequently failing or returning after losing claim
        throw new Error('Stale Worker A post-claim-loss error');
      };

      const schedA = new MedicationScheduler({
        client: mockClient,
        scheduleService: stackA.scheduleService,
        notificationManager: stackA.notifier,
        notificationOutbox: stackA.outbox,
        workerId: 'worker-A-midloss',
        overdueStallTimeoutMs: 100,
      });
      const schedB = new MedicationScheduler({
        client: mockClient,
        scheduleService: stackB.scheduleService,
        notificationManager: stackB.notifier,
        notificationOutbox: stackB.outbox,
        workerId: 'worker-B-takeover',
        overdueStallTimeoutMs: 100,
      });

      const workerAPromise = schedA.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      await workerAEnteredNotify;

      // Age Worker A's claim timestamp beyond stallTimeout so Worker B reclaims & completes the dose
      const claimedDose = mockClient._store.scheduled_doses.find(d => d.id === 'dose-fence-loss');
      claimedDose.overdue_processing_started_at = new Date(Date.now() - 5000).toISOString();
      await schedB.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });

      const stateAfterB = { ...mockClient._store.scheduled_doses.find(d => d.id === 'dose-fence-loss') };
      const dispAfterB = { ...mockClient._store.overdue_alert_dispatches.find(d => d.dose_id === 'dose-fence-loss') };

      // Now unblock stale Worker A and await completion
      releaseWorkerA();
      await workerAPromise;

      const finalDose = mockClient._store.scheduled_doses.find(d => d.id === 'dose-fence-loss');
      const finalDisp = mockClient._store.overdue_alert_dispatches.find(d => d.dose_id === 'dose-fence-loss');

      assert(
        'Test 17: Worker A losing claim while processing cannot overwrite Worker B dispatch or completed dose state',
        stateAfterB.overdue_alert_state === 'completed' &&
          dispAfterB.status === 'dispatched' &&
          finalDose?.overdue_alert_state === 'completed' &&
          finalDose?.patient_overdue_alert_sent === true &&
          finalDose?.overdue_worker_id === 'worker-B-takeover' &&
          finalDisp?.status === 'dispatched'
      );
    }

    {
      // Test 18: Patient confirms dose as taken while overdue worker is active -> dose remains taken and worker is fenced out
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-taken-race',
        caretakerIds: ['ct-taken-race'],
      });
      mockClient._store.medicine_inventory.push({
        id: 'inv-taken-race',
        medicine_id: 'med-off-1',
        patient_id: patientId,
        current_stock: 15,
        low_stock_threshold: 3,
        unit_name: 'tablets',
        low_stock_alert_sent: false,
      });

      const stack = buildIsolatedStack(mockClient, 'taken-race');
      const invSvc = new InventoryService({
        client: mockClient,
        notificationManager: stack.notifier,
        syntheticCapability: testCap,
      });
      const doseSvc = new DoseService({
        client: mockClient,
        inventoryService: invSvc,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        syntheticCapability: testCap,
      });

      let releaseWorker!: () => void;
      const workerGate = new Promise<void>(resolve => {
        releaseWorker = resolve;
      });
      let enteredDispatch!: () => void;
      const workerEntered = new Promise<void>(resolve => {
        enteredDispatch = resolve;
      });

      const origSynth = stack.notifier.notifySyntheticTest.bind(stack.notifier);
      (stack.notifier as any).notifySyntheticTest = async (p: any, c: any) => {
        if (p.doseId === 'dose-taken-race' && p.recipientId === patientId) {
          enteredDispatch();
          await workerGate;
        }
        return origSynth(p, c);
      };

      const sched = new MedicationScheduler({
        client: mockClient,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
        workerId: 'worker-taken-race',
      });

      const schedPromise = sched.processMedicationChecks({ patientIds: [patientId], syntheticCapability: testCap });
      await workerEntered;

      // Patient marks dose taken while overdue worker is mid-flight
      await doseSvc.markAsTaken('dose-taken-race', patientId, 'Taken while scheduler worker active');

      // Resume scheduler worker
      releaseWorker();
      await schedPromise;

      const doseAfterRace = mockClient._store.scheduled_doses.find(d => d.id === 'dose-taken-race');
      const ctOverdueNotifs = mockClient._store.notifications.filter(
        n => n.recipient_id === 'ct-taken-race' && n.type === 'caretaker_overdue_alert'
      );
      const dispPat = mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-taken-race' && d.recipient_role === 'patient'
      );

      assert(
        'Test 18: Dose confirmed taken while overdue worker active stays "taken", skips remaining caretaker overdue alert, and fences dispatch write',
        doseAfterRace?.status === 'taken' &&
          ctOverdueNotifs.length === 0 &&
          dispPat?.status === 'pending'
      );
    }

    // -------------------------------------------------------------------------
    // TEST 19 - TEST 21: Atomic DB Claim-Fencing RPC TOCTOU Prevention
    // -------------------------------------------------------------------------
    console.log('\n--- Tests 19-21: Atomic RPC Claim-Fencing Against TOCTOU Races ---');
    {
      // Test 19: Deterministic TOCTOU race — Worker A passes entry/pre-dispatch ownership checks,
      // pauses at RPC DB persistence -> Worker B reclaims & completes without duplicates -> Worker A stale RPC rejected
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-toctou-19',
        caretakerIds: ['ct-toctou-19'],
      });

      let releaseRpcA!: () => void;
      const rpcGateA = new Promise<void>(resolve => {
        releaseRpcA = resolve;
      });
      let rpcEnteredA!: () => void;
      const workerAEnteredRpc = new Promise<void>(resolve => {
        rpcEnteredA = resolve;
      });
      const workerARpcCalls: Array<{ params: any; result: any }> = [];
      const origRpc = mockClient.rpc.bind(mockClient);

      const clientA = {
        ...mockClient,
        rpc: async (fnName: string, params: Record<string, any> = {}) => {
          if (fnName === 'fenced_update_overdue_dispatch') {
            rpcEnteredA();
            await rpcGateA;
            const result = await origRpc(fnName, params);
            workerARpcCalls.push({ params, result });
            return result;
          }
          return origRpc(fnName, params);
        },
      };

      const stackA = buildIsolatedStack(clientA, 'toctou-worker-a');
      const stackB = buildIsolatedStack(mockClient, 'toctou-worker-b');

      const schedA = new MedicationScheduler({
        client: clientA,
        scheduleService: stackA.scheduleService,
        notificationManager: stackA.notifier,
        notificationOutbox: stackA.outbox,
        workerId: 'worker-A-toctou',
        overdueStallTimeoutMs: 100,
      });
      const schedB = new MedicationScheduler({
        client: mockClient,
        scheduleService: stackB.scheduleService,
        notificationManager: stackB.notifier,
        notificationOutbox: stackB.outbox,
        workerId: 'worker-B-toctou',
        overdueStallTimeoutMs: 100,
      });

      const workerAPromise = schedA.processMedicationChecks({
        patientIds: [patientId],
        syntheticCapability: testCap,
      });
      await workerAEnteredRpc;

      // Worker A has passed all TS ownership checks and created the patient notification,
      // and is paused right before the RPC write. Age claim so Worker B reclaims safely.
      const doseDuringPause = mockClient._store.scheduled_doses.find(d => d.id === 'dose-toctou-19');
      const claimTokenA = doseDuringPause.overdue_claim_token;
      doseDuringPause.overdue_processing_started_at = new Date(Date.now() - 5000).toISOString();

      await new Promise(resolve => setTimeout(resolve, 15));
      await schedB.processMedicationChecks({
        patientIds: [patientId],
        syntheticCapability: testCap,
      });

      const doseAfterB = mockClient._store.scheduled_doses.find(d => d.id === 'dose-toctou-19');
      const claimTokenB = doseAfterB.overdue_claim_token;
      const dispPatAfterB = mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-toctou-19' && d.recipient_role === 'patient'
      );
      const workerBDispatchedAt = dispPatAfterB?.dispatched_at;

      // Resume stale Worker A -> RPC executes under new claimTokenB and MUST be fenced out
      releaseRpcA();
      await workerAPromise;

      const finalDose = mockClient._store.scheduled_doses.find(d => d.id === 'dose-toctou-19');
      const finalDispPat = mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-toctou-19' && d.recipient_role === 'patient'
      );
      const finalDispCt = mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-toctou-19' && d.recipient_role === 'caretaker'
      );
      const patientNotifs = mockClient._store.notifications.filter(
        n => n.dose_id === 'dose-toctou-19' && n.recipient_id === patientId
      );
      const caretakerNotifs = mockClient._store.notifications.filter(
        n => n.dose_id === 'dose-toctou-19' && n.recipient_id === 'ct-toctou-19'
      );

      assert(
        'Test 19: Stale worker pausing at RPC persistence after passing initial checks is fenced out atomically; Worker B state and zero-duplicate outcome stay intact',
        Boolean(claimTokenA) &&
          Boolean(claimTokenB) &&
          claimTokenA !== claimTokenB &&
          workerARpcCalls.length === 1 &&
          workerARpcCalls[0].params.p_claim_token === claimTokenA &&
          workerARpcCalls[0].result?.data?.[0]?.fenced_out === true &&
          workerARpcCalls[0].result?.data?.[0]?.rows_updated === 0 &&
          finalDispPat?.status === 'dispatched' &&
          finalDispPat?.dispatched_at === workerBDispatchedAt &&
          finalDispCt?.status === 'dispatched' &&
          finalDose?.overdue_claim_token === claimTokenB &&
          finalDose?.overdue_alert_state === 'completed' &&
          finalDose?.patient_overdue_alert_sent === true &&
          finalDose?.caretaker_alert_sent === true &&
          patientNotifs.length === 1 &&
          caretakerNotifs.length === 1
      );
    }

    {
      // Test 20: Stale claim RPC rejection for both status='dispatched' and status='failed',
      // and scheduler non-completion when RPC fencing fires during dispatched transition
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-stale-rpc-20',
        caretakerIds: [],
        extraDoseFields: {
          status: 'overdue',
          overdue_alert_state: 'partial_failure',
          patient_overdue_alert_sent: false,
          overdue_claim_token: 'claim-token-B-active',
          overdue_processing_started_at: new Date().toISOString(),
        },
      });

      mockClient._store.overdue_alert_dispatches.push({
        id: 'disp-stale-failed-20',
        dose_id: 'dose-stale-rpc-20',
        recipient_id: patientId,
        recipient_role: 'patient',
        status: 'failed',
        notification_id: null,
        attempts: 1,
        last_error: 'Earlier provider failure',
        dispatched_at: null,
      });

      // Subtest 20a: Stale claim trying to set 'dispatched' is fenced out and preserves 'failed' row
      const staleDispRes = await mockClient.rpc('fenced_update_overdue_dispatch', {
        p_dose_id: 'dose-stale-rpc-20',
        p_claim_token: 'claim-token-A-stale',
        p_dispatch_id: 'disp-stale-failed-20',
        p_status: 'dispatched',
        p_attempts: 2,
        p_last_error: null,
        p_dispatched_at: new Date().toISOString(),
      });
      const rowAfter20a = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-stale-failed-20');

      // Subtest 20b: Active claim sets 'dispatched', then stale claim trying to set 'failed' cannot downgrade it
      await mockClient.rpc('fenced_update_overdue_dispatch', {
        p_dose_id: 'dose-stale-rpc-20',
        p_claim_token: 'claim-token-B-active',
        p_dispatch_id: 'disp-stale-failed-20',
        p_status: 'dispatched',
        p_attempts: 2,
        p_last_error: null,
        p_dispatched_at: new Date().toISOString(),
      });
      const staleFailRes = await mockClient.rpc('fenced_update_overdue_dispatch', {
        p_dose_id: 'dose-stale-rpc-20',
        p_claim_token: 'claim-token-A-stale',
        p_dispatch_id: 'disp-stale-failed-20',
        p_status: 'failed',
        p_attempts: 3,
        p_last_error: 'Stale worker error',
      });
      const rowAfter20b = mockClient._store.overdue_alert_dispatches.find(d => d.id === 'disp-stale-failed-20');

      // Subtest 20c: Full scheduler run loses claim right before RPC 'dispatched' write -> dose NOT marked sent/completed
      const fx20c = seedOverdueFixture({
        doseId: 'dose-stale-sched-20c',
        caretakerIds: [],
      });
      const origRpc20c = fx20c.mockClient.rpc.bind(fx20c.mockClient);
      const client20c = {
        ...fx20c.mockClient,
        rpc: async (fnName: string, params: Record<string, any> = {}) => {
          if (fnName === 'fenced_update_overdue_dispatch') {
            // Simulate Worker B reclaiming right before Worker A's RPC executes in PostgreSQL
            const d = fx20c.mockClient._store.scheduled_doses.find(r => r.id === 'dose-stale-sched-20c');
            d.overdue_claim_token = 'claim-token-B-reclaimed-in-flight';
          }
          return origRpc20c(fnName, params);
        },
      };
      const stack20c = buildIsolatedStack(client20c, 'stale-20c');
      const sched20c = new MedicationScheduler({
        client: client20c,
        scheduleService: stack20c.scheduleService,
        notificationManager: stack20c.notifier,
        notificationOutbox: stack20c.outbox,
        workerId: 'worker-A-20c',
      });
      await sched20c.processMedicationChecks({
        patientIds: [fx20c.patientId],
        syntheticCapability: testCap,
      });

      const dose20c = fx20c.mockClient._store.scheduled_doses.find(d => d.id === 'dose-stale-sched-20c');
      const disp20c = fx20c.mockClient._store.overdue_alert_dispatches.find(
        d => d.dose_id === 'dose-stale-sched-20c'
      );

      assert(
        'Test 20: Stale claim RPC rejects both dispatched and failed writes atomically and never marks dose sent or completed',
        staleDispRes.data?.[0]?.fenced_out === true &&
          staleDispRes.data?.[0]?.rows_updated === 0 &&
          rowAfter20a?.status === 'failed' &&
          rowAfter20a?.last_error === 'Earlier provider failure' &&
          rowAfter20a?.dispatched_at === null &&
          staleFailRes.data?.[0]?.fenced_out === true &&
          staleFailRes.data?.[0]?.rows_updated === 0 &&
          rowAfter20b?.status === 'dispatched' &&
          disp20c?.status === 'pending' &&
          dose20c?.patient_overdue_alert_sent === false &&
          dose20c?.overdue_alert_state !== 'completed'
      );
    }

    {
      // Test 21: Missing migration 004 RPC (PGRST202) fails closed with [DATABASE MIGRATION REQUIRED]
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-missing-004',
        caretakerIds: [],
      });
      const baseRpc21 = mockClient.rpc.bind(mockClient);
      const unmigratedRpcClient = {
        ...mockClient,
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
          return baseRpc21(fnName, params);
        },
      };
      const stack = buildIsolatedStack(unmigratedRpcClient, 'missing-004');
      const sched = new MedicationScheduler({
        client: unmigratedRpcClient,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
        workerId: 'worker-missing-004',
      });

      let threw004Err = false;
      try {
        await sched.processMedicationChecks({
          patientIds: [patientId],
          syntheticCapability: testCap,
        });
      } catch (err: any) {
        threw004Err =
          err.message.includes('[DATABASE MIGRATION REQUIRED]') &&
          err.message.includes('004_overdue_dispatch_atomic_fencing.sql');
      }

      assert('Test 21: Missing 004 RPC migration (PGRST202) fails closed with [DATABASE MIGRATION REQUIRED]', threw004Err);
    }

    {
      // Test 22: Missing migration 005 RPC (PGRST202) fails closed in MedicationScheduler
      const { mockClient, patientId } = seedOverdueFixture({
        doseId: 'dose-missing-005',
        caretakerIds: [],
      });
      const baseRpc22 = mockClient.rpc.bind(mockClient);
      const unmigrated005Client = {
        ...mockClient,
        rpc: async (fnName: string, params: Record<string, any> = {}) => {
          if (fnName === 'create_or_get_idempotent_notification') {
            return {
              data: null,
              error: {
                code: 'PGRST202',
                message: `Could not find the function public.${fnName} in the schema cache`,
              },
            };
          }
          return baseRpc22(fnName, params);
        },
      };
      const stack = buildIsolatedStack(unmigrated005Client, 'missing-005');
      const sched = new MedicationScheduler({
        client: unmigrated005Client,
        scheduleService: stack.scheduleService,
        notificationManager: stack.notifier,
        notificationOutbox: stack.outbox,
        workerId: 'worker-missing-005',
      });

      let threw005Err = false;
      try {
        await sched.processMedicationChecks({
          patientIds: [patientId],
          syntheticCapability: testCap,
        });
      } catch (err: any) {
        threw005Err =
          err.message.includes('[DATABASE MIGRATION REQUIRED]') &&
          err.message.includes('005_notification_creation_idempotency.sql');
      }

      assert('Test 22: Missing 005 RPC migration (PGRST202) fails closed with [DATABASE MIGRATION REQUIRED]', threw005Err);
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
