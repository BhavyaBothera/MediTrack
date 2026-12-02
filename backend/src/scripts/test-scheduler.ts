import path from 'path';
import dotenv from 'dotenv';
import { supabaseAdmin } from '../config/supabase';
import { MedicationScheduler } from '../schedulers/medicationScheduler';
import { DoseService } from '../services/doseService';
import { ScheduleService } from '../services/scheduleService';
import { InventoryService } from '../services/inventoryService';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { NotificationManager } from '../notifications/notificationManager';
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

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function runSchedulerTestSuite() {
  assertSafeExecutionEnvironment('Scheduler Automated Test Suite');

  console.log('===============================================================');
  console.log(' MEDITRACK SCHEDULER & NOTIFICATION AUTOMATED TEST SUITE');
  console.log('===============================================================');

  activateRealProviderTripwire('test-scheduler');
  const testCap = createTrustedSyntheticCapability('test-scheduler');

  const mockEmailProvider = createSafeMockExternalProvider('email');
  const mockWhatsAppProvider = createSafeMockExternalProvider('whatsapp');
  const mockSmsProvider = createSafeMockExternalProvider('sms');
  const mockPushProvider = createSafeMockExternalProvider('push');

  const safeMockProviders = new Map<string, NotificationProvider>([
    ['in_app', new InAppProvider(supabaseAdmin)],
    ['email', mockEmailProvider],
    ['whatsapp', mockWhatsAppProvider],
    ['sms', mockSmsProvider],
    ['push', mockPushProvider],
  ]);

  const isolatedOutbox = new NotificationOutbox('scheduler_test_outbox_worker', supabaseAdmin, {
    forbidLiveExternalProviders: true,
  });
  const isolatedNotifier = new NotificationManager(supabaseAdmin, isolatedOutbox, safeMockProviders, {
    requireMockOrSandboxExternalProviders: true,
  });
  const isolatedScheduleService = new ScheduleService(supabaseAdmin);
  const isolatedInventoryService = new InventoryService({
    client: supabaseAdmin,
    notificationManager: isolatedNotifier,
    syntheticCapability: testCap,
  });
  const isolatedDoseService = new DoseService({
    client: supabaseAdmin,
    inventoryService: isolatedInventoryService,
    scheduleService: isolatedScheduleService,
    notificationManager: isolatedNotifier,
    syntheticCapability: testCap,
  });
  const isolatedScheduler = new MedicationScheduler({
    client: supabaseAdmin,
    scheduleService: isolatedScheduleService,
    notificationManager: isolatedNotifier,
    notificationOutbox: isolatedOutbox,
  });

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

  let patientId = '';
  let caretakerId = '';
  let relationshipId = '';
  const createdDoseIds: string[] = [];
  const createdNotificationIds: string[] = [];

  let fatalError = '';
  try {
    // -----------------------------------------------------------------
    // SETUP: Provision Dedicated Synthetic Patient & Synthetic Caretaker
    // Never reuse existing seeded demo or real patient/caretaker accounts.
    // -----------------------------------------------------------------
    const timestamp = Date.now();
    const patientEmail = `sched_patient_${timestamp}@synthetic.invalid`;
    const caretakerEmail = `sched_caretaker_${timestamp}@synthetic.invalid`;

    const { data: pAuth, error: pAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: patientEmail,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Scheduler Synthetic Patient', role: 'patient' },
    });
    if (pAuthErr || !pAuth?.user?.id) {
      throw new Error(`Failed provisioning synthetic patient user: ${pAuthErr?.message || 'Missing user ID'}`);
    }
    patientId = pAuth.user.id;

    const { data: pProf, error: pProfErr } = await supabaseAdmin
      .from('profiles')
      .insert({
        id: patientId,
        email: patientEmail,
        full_name: 'Scheduler Synthetic Patient',
        role: 'patient',
        timezone: 'Asia/Kolkata',
      })
      .select('id')
      .single();
    if (pProfErr || !pProf?.id) {
      throw new Error(`Failed provisioning synthetic patient profile: ${pProfErr?.message || 'Missing profile ID'}`);
    }

    const { data: cAuth, error: cAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: caretakerEmail,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Scheduler Synthetic Caretaker', role: 'caretaker' },
    });
    if (cAuthErr || !cAuth?.user?.id) {
      throw new Error(`Failed provisioning synthetic caretaker user: ${cAuthErr?.message || 'Missing caretaker ID'}`);
    }
    caretakerId = cAuth.user.id;

    const { data: cProf, error: cProfErr } = await supabaseAdmin
      .from('profiles')
      .insert({
        id: caretakerId,
        email: caretakerEmail,
        full_name: 'Scheduler Synthetic Caretaker',
        role: 'caretaker',
        timezone: 'Asia/Kolkata',
      })
      .select('id')
      .single();
    if (cProfErr || !cProf?.id) {
      throw new Error(`Failed provisioning synthetic caretaker profile: ${cProfErr?.message || 'Missing profile ID'}`);
    }

    const { data: prefRows, error: prefErr } = await supabaseAdmin
      .from('notification_preferences')
      .upsert([
        {
          user_id: patientId,
          in_app_enabled: true,
          email_enabled: true,
          whatsapp_enabled: false,
          sms_enabled: false,
        },
        {
          user_id: caretakerId,
          in_app_enabled: true,
          email_enabled: true,
          whatsapp_enabled: true,
          sms_enabled: true,
        },
      ])
      .select('user_id');

    if (prefErr || !prefRows || prefRows.length !== 2) {
      throw new Error(
        `Failed provisioning notification_preferences: ${prefErr?.message || `Expected 2 rows, got ${prefRows?.length ?? 0}`}`
      );
    }

    const { data: rel, error: relErr } = await supabaseAdmin
      .from('patient_caretaker_relationships')
      .insert({
        patient_id: patientId,
        caretaker_id: caretakerId,
        invite_email: caretakerEmail,
        relationship_type: 'Synthetic Test Caretaker',
        status: 'accepted',
      })
      .select('id')
      .single();

    if (relErr || !rel?.id) {
      throw new Error(`Failed provisioning synthetic caretaker relationship: ${relErr?.message || 'Missing relationship ID'}`);
    }
    relationshipId = rel.id;

    const { data: permRow, error: permErr } = await supabaseAdmin
      .from('caretaker_permissions')
      .insert({
        relationship_id: relationshipId,
        permission_level: 'primary',
        can_receive_overdue_alerts: true,
        can_receive_stock_alerts: true,
        can_confirm_doses: true,
        notification_channels: ['in_app', 'email', 'whatsapp', 'sms'],
      })
      .select('id')
      .single();

    if (permErr || !permRow?.id) {
      throw new Error(`Failed provisioning caretaker_permissions: ${permErr?.message || 'Missing permission ID'}`);
    }

    const today = new Date().toISOString().split('T')[0];

    console.log(`Testing with isolated synthetic Patient ID: ${patientId}`);
    console.log(`Testing with isolated synthetic Caretaker ID: ${caretakerId}`);

    // Create dedicated test medicine
    const testMedName = `[SCHED-TEST-${timestamp}] Test Capsule`;
    const { data: testMed, error: medErr } = await supabaseAdmin
      .from('medicines')
      .insert({
        patient_id: patientId,
        name: testMedName,
        medicine_type: 'capsule',
        prescribed_dosage: '25mg',
        units_per_intake: 1,
        frequency: 'custom',
        food_timing: 'after_food',
        start_date: today,
        status: 'active',
      })
      .select('*')
      .single();

    if (medErr || !testMed?.id) {
      throw new Error(`Failed to create test medicine: ${medErr?.message || 'Missing medicine row'}`);
    }

    const initInv = await isolatedInventoryService.getOrCreateInventory(testMed.id, patientId, 20, 5, 'capsules');
    if (!initInv?.id) {
      throw new Error('Failed to initialize medicine inventory record');
    }
    console.log('✓ Test medicine and inventory initialized (Stock: 20)');

    // -----------------------------------------------------------------
    // SCENARIO A: Initial Reminder Trigger (scoped strictly to synthetic patientId)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario A: Initial Reminder Delivery (Synthetic Isolated) ---');
    const pastTime = new Date(Date.now() - 2 * 60 * 1000);
    const schedTimeStr = pastTime.toISOString().slice(11, 19);

    const { data: schedA, error: schedAErr } = await supabaseAdmin
      .from('medication_schedules')
      .insert({
        medicine_id: testMed.id,
        patient_id: patientId,
        scheduled_time: schedTimeStr,
        dose_quantity: 1,
        grace_period_minutes: 30,
        is_active: true,
      })
      .select('*')
      .single();
    if (schedAErr || !schedA?.id) {
      throw new Error(`Failed provisioning medication schedule: ${schedAErr?.message || 'Missing schedule ID'}`);
    }

    const { data: doseA, error: doseAErr } = await supabaseAdmin
      .from('scheduled_doses')
      .insert({
        schedule_id: schedA.id,
        medicine_id: testMed.id,
        patient_id: patientId,
        scheduled_date: today,
        scheduled_time: schedTimeStr,
        scheduled_timestamp: pastTime.toISOString(),
        grace_period_expires_at: new Date(pastTime.getTime() + 30 * 60 * 1000).toISOString(),
        status: 'pending',
        initial_reminder_sent: false,
      })
      .select('*')
      .single();
    if (doseAErr || !doseA?.id) {
      throw new Error(`Failed provisioning dose A: ${doseAErr?.message || 'Missing dose A ID'}`);
    }
    createdDoseIds.push(doseA.id);

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const { data: updatedDoseA, error: updDoseAErr } = await supabaseAdmin
      .from('scheduled_doses')
      .select('initial_reminder_sent, status')
      .eq('id', doseA.id)
      .single();
    if (updDoseAErr) {
      throw new Error(`Failed querying updated dose A: ${updDoseAErr.message}`);
    }

    assert('Scenario A: Initial reminder flagged in database', updatedDoseA?.initial_reminder_sent === true);

    // -----------------------------------------------------------------
    // SCENARIO B: Follow-up Reminder (15 mins past scheduled time)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario B: Follow-up Reminder Delivery ---');
    const twentyMinsAgo = new Date(Date.now() - 20 * 60 * 1000);
    const { data: doseB, error: doseBErr } = await supabaseAdmin
      .from('scheduled_doses')
      .insert({
        schedule_id: schedA.id,
        medicine_id: testMed.id,
        patient_id: patientId,
        scheduled_date: '2026-01-02',
        scheduled_time: twentyMinsAgo.toISOString().slice(11, 19),
        scheduled_timestamp: twentyMinsAgo.toISOString(),
        grace_period_expires_at: new Date(twentyMinsAgo.getTime() + 30 * 60 * 1000).toISOString(),
        status: 'pending',
        initial_reminder_sent: true,
        follow_up_reminder_sent: false,
      })
      .select('*')
      .single();
    if (doseBErr || !doseB?.id) {
      throw new Error(`Failed provisioning dose B: ${doseBErr?.message || 'Missing dose B ID'}`);
    }
    createdDoseIds.push(doseB.id);

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const { data: updatedDoseB, error: updDoseBErr } = await supabaseAdmin
      .from('scheduled_doses')
      .select('follow_up_reminder_sent, status')
      .eq('id', doseB.id)
      .single();
    if (updDoseBErr) {
      throw new Error(`Failed querying updated dose B: ${updDoseBErr.message}`);
    }

    assert('Scenario B: Follow-up reminder triggered at 15+ min lead', updatedDoseB?.follow_up_reminder_sent === true);

    // -----------------------------------------------------------------
    // SCENARIO C: Grace Period Expired -> Overdue & Caretaker Alert (Isolated)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario C: Grace Period Expired -> Overdue Status & Isolated Caretaker Alert ---');
    const thirtyFiveMinsAgo = new Date(Date.now() - 35 * 60 * 1000);
    const graceExpiredTime = new Date(Date.now() - 5 * 60 * 1000);

    const { data: doseC, error: doseCErr } = await supabaseAdmin
      .from('scheduled_doses')
      .insert({
        schedule_id: schedA.id,
        medicine_id: testMed.id,
        patient_id: patientId,
        scheduled_date: '2026-01-03',
        scheduled_time: thirtyFiveMinsAgo.toISOString().slice(11, 19),
        scheduled_timestamp: thirtyFiveMinsAgo.toISOString(),
        grace_period_expires_at: graceExpiredTime.toISOString(),
        status: 'pending',
        initial_reminder_sent: true,
        follow_up_reminder_sent: true,
        caretaker_alert_sent: false,
      })
      .select('*')
      .single();
    if (doseCErr || !doseC?.id) {
      throw new Error(`Failed provisioning dose C: ${doseCErr?.message || 'Missing dose C ID'}`);
    }
    createdDoseIds.push(doseC.id);

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const { data: updatedDoseC, error: updDoseCErr } = await supabaseAdmin
      .from('scheduled_doses')
      .select('status, caretaker_alert_sent, patient_overdue_alert_sent, overdue_alert_state')
      .eq('id', doseC.id)
      .single();
    if (updDoseCErr) {
      throw new Error(`Failed querying updated dose C: ${updDoseCErr.message}`);
    }

    const { data: overdueDispatchesC, error: dispatchesErr } = await supabaseAdmin
      .from('overdue_alert_dispatches')
      .select('recipient_role, status')
      .eq('dose_id', doseC.id);
    if (dispatchesErr) {
      throw new Error(`Failed querying overdue_alert_dispatches for dose C: ${dispatchesErr.message}`);
    }

    const { data: notifCaretakerList, error: notifCtErr } = await supabaseAdmin
      .from('notifications')
      .select('id, status')
      .eq('recipient_id', caretakerId)
      .eq('dose_id', doseC.id)
      .eq('type', 'caretaker_overdue_alert')
      .limit(1);
    if (notifCtErr) {
      throw new Error(`Failed querying caretaker overdue notification: ${notifCtErr.message}`);
    }

    const notifCaretaker = notifCaretakerList?.[0];
    if (notifCaretaker?.id) createdNotificationIds.push(notifCaretaker.id);

    const patientDispatchOk = overdueDispatchesC?.some(d => d.recipient_role === 'patient' && d.status === 'dispatched');
    const caretakerDispatchOk = overdueDispatchesC?.some(d => d.recipient_role === 'caretaker' && d.status === 'dispatched');

    assert(
      'Scenario C: Dose transitioned to OVERDUE, per-recipient dispatches completed, and synthetic caretaker alert status is "sent"',
      updatedDoseC?.status === 'overdue' &&
        updatedDoseC?.patient_overdue_alert_sent === true &&
        updatedDoseC?.caretaker_alert_sent === true &&
        updatedDoseC?.overdue_alert_state === 'completed' &&
        Boolean(patientDispatchOk) &&
        Boolean(caretakerDispatchOk) &&
        Boolean(notifCaretaker) &&
        notifCaretaker?.status === 'sent'
    );

    // -----------------------------------------------------------------
    // SCENARIO D: Late Confirmation & Stock Deduction
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario D: Late Confirmation & Stock Deduction ---');
    const doseBeforeTaken = await supabaseAdmin
      .from('medicine_inventory')
      .select('current_stock')
      .eq('medicine_id', testMed.id)
      .single();
    if (doseBeforeTaken.error) {
      throw new Error(`Failed querying pre-taken stock: ${doseBeforeTaken.error.message}`);
    }

    const stockBefore = Number(doseBeforeTaken.data?.current_stock);

    await isolatedDoseService.markAsTaken(doseC.id, patientId, 'Confirmed late in synthetic scheduler test');

    const { data: confirmedDose, error: confDoseErr } = await supabaseAdmin
      .from('scheduled_doses')
      .select('status, confirmed_at, late_confirmation_notified')
      .eq('id', doseC.id)
      .single();
    if (confDoseErr) {
      throw new Error(`Failed querying confirmed dose C: ${confDoseErr.message}`);
    }

    const { data: invAfter, error: invAfterErr } = await supabaseAdmin
      .from('medicine_inventory')
      .select('current_stock')
      .eq('medicine_id', testMed.id)
      .single();
    if (invAfterErr) {
      throw new Error(`Failed querying post-taken stock: ${invAfterErr.message}`);
    }

    const stockAfter = Number(invAfter?.current_stock);

    const { data: lateNotifList, error: lateNotifErr } = await supabaseAdmin
      .from('notifications')
      .select('id, status')
      .eq('recipient_id', caretakerId)
      .eq('dose_id', doseC.id)
      .eq('type', 'caretaker_late_confirmation')
      .limit(1);
    if (lateNotifErr) {
      throw new Error(`Failed querying late confirmation notification: ${lateNotifErr.message}`);
    }

    const lateNotif = lateNotifList?.[0];
    if (lateNotif?.id) createdNotificationIds.push(lateNotif.id);

    assert(
      'Scenario D: Overdue dose confirmed, stock decremented once, caretaker notified synthetically',
      confirmedDose?.status === 'taken' &&
        stockAfter === stockBefore - 1 &&
        Boolean(lateNotif) &&
        lateNotif?.status === 'sent'
    );

    // -----------------------------------------------------------------
    // SCENARIO E: Server Restart & Duplicate Notification Prevention (Scoped)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario E: Deduplication on Repeated / Post-Restart Cycles ---');
    const beforeCountRes = await supabaseAdmin
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('patient_id', patientId);
    if (beforeCountRes.error) {
      throw new Error(`Failed counting notifications before Scenario E: ${beforeCountRes.error.message}`);
    }
    const notifCountBefore = beforeCountRes.count || 0;

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const afterCountRes = await supabaseAdmin
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('patient_id', patientId);
    if (afterCountRes.error) {
      throw new Error(`Failed counting notifications after Scenario E: ${afterCountRes.error.message}`);
    }
    const notifCountAfter = afterCountRes.count || 0;

    assert('Scenario E: No duplicate notifications generated on subsequent cycle', notifCountBefore === notifCountAfter);

    // -----------------------------------------------------------------
    // SCENARIO F: Idempotent Dose Generation
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario F: Dose Generation Idempotency ---');
    const gen1 = await isolatedScheduleService.generateDailyDoses(patientId, today);
    const gen2 = await isolatedScheduleService.generateDailyDoses(patientId, today);

    assert(
      'Scenario F: Dose generation is completely idempotent',
      gen2.created === 0 && gen2.existing >= 0,
      `Run1 created=${gen1.created}, Run2 created=${gen2.created}, existing=${gen2.existing}`
    );

    // Confirm ZERO external notifications were dispatched by mock providers (synthetic bypass)
    assert(
      'Zero external provider send() invocations occurred during scheduler synthetic test execution',
      mockEmailProvider.sentPayloads.length === 0 &&
        mockWhatsAppProvider.sentPayloads.length === 0 &&
        mockSmsProvider.sentPayloads.length === 0 &&
        mockPushProvider.sentPayloads.length === 0
    );
  } catch (err: any) {
    fatalError = err?.message || String(err);
    console.error(`\n❌ [SCHEDULER SUITE ERROR] Live database execution aborted: ${fatalError}`);
    failed++;
  } finally {
    const tripwireViolations = deactivateRealProviderTripwire();
    assert(
      'Real external provider tripwire recorded ZERO invocations during scheduler test suite',
      tripwireViolations.length === 0,
      JSON.stringify(tripwireViolations)
    );

    const userIds = [patientId, caretakerId].filter(Boolean);
    const relationshipIds = relationshipId ? [relationshipId] : [];
    if (userIds.length > 0 || createdNotificationIds.length > 0 || relationshipIds.length > 0 || createdDoseIds.length > 0) {
      console.log('\n--- CLEANUP: REMOVING SYNTHETIC SCHEDULER FIXTURES ---');

      // Discover all generated notification IDs for deterministic child delivery_log deletion
      for (const uid of userIds) {
        try {
          const { data: uidNotifs, error: notifScanErr } = await supabaseAdmin
            .from('notifications')
            .select('id')
            .eq('patient_id', uid);
          if (notifScanErr) {
            cleanupErrors.push(`[RESOURCE: notifications_lookup] Failed listing notifications for ${uid}: ${notifScanErr.message}`);
            cleanupFailed++;
          } else {
            for (const row of uidNotifs || []) {
              if (row?.id && !createdNotificationIds.includes(row.id)) {
                createdNotificationIds.push(row.id);
              }
            }
          }
        } catch (scanErr: any) {
          cleanupErrors.push(`[RESOURCE: notifications_lookup] Exception listing notifications for ${uid}: ${scanErr.message}`);
          cleanupFailed++;
        }
      }

      const cleanupRes = await cleanupSyntheticTestResources({
        client: supabaseAdmin,
        userIds,
        doseIds: createdDoseIds,
        notificationIds: createdNotificationIds,
        relationshipIds,
      });

      cleanupOperations = cleanupRes.cleanedOperations;
      if (!cleanupRes.success) {
        cleanupFailed += cleanupRes.errors.length;
        cleanupErrors.push(...cleanupRes.errors);
        console.error(`\n🚨 [CLEANUP FAILURE] Scheduler test fixture cleanup failed:\n${cleanupErrors.join('\n')}\n`);
      } else {
        console.log(`✓ Deterministic scheduler cleanup succeeded (${cleanupOperations} operations, 0 errors)`);
      }
    }
  }

  console.log('===============================================================');
  console.log(` SCHEDULER SUITE RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log(` CLEANUP STATUS: ${cleanupFailed === 0 ? `SUCCESS (${cleanupOperations} operations)` : `FAILED (${cleanupFailed} errors)`}`);
  if (cleanupErrors.length > 0) {
    console.error(` CLEANUP ERRORS:\n  - ${cleanupErrors.join('\n  - ')}`);
  }
  console.log('===============================================================');

  if (failed > 0 || cleanupFailed > 0 || passed === 0) {
    process.exit(1);
  }
}

runSchedulerTestSuite().catch(err => {
  console.error('FATAL TEST ERROR:', err);
  process.exit(1);
});
