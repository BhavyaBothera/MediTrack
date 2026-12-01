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
      throw new Error(`Failed provisioning synthetic patient user: ${pAuthErr?.message || 'Unknown DB/network error'}`);
    }
    patientId = pAuth.user.id;

    const { error: pProfErr } = await supabaseAdmin.from('profiles').insert({
      id: patientId,
      email: patientEmail,
      full_name: 'Scheduler Synthetic Patient',
      role: 'patient',
      timezone: 'Asia/Kolkata',
    });
    if (pProfErr) {
      throw new Error(`Failed provisioning synthetic patient profile: ${pProfErr.message}`);
    }

    const { data: cAuth, error: cAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: caretakerEmail,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Scheduler Synthetic Caretaker', role: 'caretaker' },
    });
    if (cAuthErr || !cAuth?.user?.id) {
      throw new Error(`Failed provisioning synthetic caretaker user: ${cAuthErr?.message || 'Unknown DB/network error'}`);
    }
    caretakerId = cAuth.user.id;

    const { error: cProfErr } = await supabaseAdmin.from('profiles').insert({
      id: caretakerId,
      email: caretakerEmail,
      full_name: 'Scheduler Synthetic Caretaker',
      role: 'caretaker',
      timezone: 'Asia/Kolkata',
    });
    if (cProfErr) {
      throw new Error(`Failed provisioning synthetic caretaker profile: ${cProfErr.message}`);
    }

    await supabaseAdmin.from('notification_preferences').upsert([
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
    ]);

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
      throw new Error(`Failed provisioning synthetic caretaker relationship: ${relErr?.message}`);
    }
    relationshipId = rel.id;

    await supabaseAdmin.from('caretaker_permissions').insert({
      relationship_id: relationshipId,
      permission_level: 'primary',
      can_receive_overdue_alerts: true,
      can_receive_stock_alerts: true,
      can_confirm_doses: true,
      notification_channels: ['in_app', 'email', 'whatsapp', 'sms'],
    });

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

    if (medErr || !testMed) throw new Error(`Failed to create test medicine: ${medErr?.message}`);

    await isolatedInventoryService.getOrCreateInventory(testMed.id, patientId, 20, 5, 'capsules');
    console.log('✓ Test medicine and inventory initialized (Stock: 20)');

    // -----------------------------------------------------------------
    // SCENARIO A: Initial Reminder Trigger (scoped strictly to synthetic patientId)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario A: Initial Reminder Delivery (Synthetic Isolated) ---');
    const pastTime = new Date(Date.now() - 2 * 60 * 1000);
    const schedTimeStr = pastTime.toISOString().slice(11, 19);

    const { data: schedA } = await supabaseAdmin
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

    const { data: doseA } = await supabaseAdmin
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

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const { data: updatedDoseA } = await supabaseAdmin
      .from('scheduled_doses')
      .select('initial_reminder_sent, status')
      .eq('id', doseA.id)
      .single();

    assert('Scenario A: Initial reminder flagged in database', updatedDoseA?.initial_reminder_sent === true);

    // -----------------------------------------------------------------
    // SCENARIO B: Follow-up Reminder (15 mins past scheduled time)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario B: Follow-up Reminder Delivery ---');
    const twentyMinsAgo = new Date(Date.now() - 20 * 60 * 1000);
    const { data: doseB } = await supabaseAdmin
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

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const { data: updatedDoseB } = await supabaseAdmin
      .from('scheduled_doses')
      .select('follow_up_reminder_sent, status')
      .eq('id', doseB.id)
      .single();

    assert('Scenario B: Follow-up reminder triggered at 15+ min lead', updatedDoseB?.follow_up_reminder_sent === true);

    // -----------------------------------------------------------------
    // SCENARIO C: Grace Period Expired -> Overdue & Caretaker Alert (Isolated)
    // -----------------------------------------------------------------
    console.log('\n--- Testing Scenario C: Grace Period Expired -> Overdue Status & Isolated Caretaker Alert ---');
    const thirtyFiveMinsAgo = new Date(Date.now() - 35 * 60 * 1000);
    const graceExpiredTime = new Date(Date.now() - 5 * 60 * 1000);

    const { data: doseC } = await supabaseAdmin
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

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const { data: updatedDoseC } = await supabaseAdmin
      .from('scheduled_doses')
      .select('status, caretaker_alert_sent')
      .eq('id', doseC.id)
      .single();

    const { data: notifCaretakerList } = await supabaseAdmin
      .from('notifications')
      .select('id, status')
      .eq('recipient_id', caretakerId)
      .eq('dose_id', doseC.id)
      .eq('type', 'caretaker_overdue_alert')
      .limit(1);

    const notifCaretaker = notifCaretakerList?.[0];
    if (notifCaretaker?.id) createdNotificationIds.push(notifCaretaker.id);

    assert(
      'Scenario C: Dose transitioned to OVERDUE and synthetic caretaker alert recorded with status "sent" (never live delivered)',
      updatedDoseC?.status === 'overdue' &&
        updatedDoseC?.caretaker_alert_sent === true &&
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

    const stockBefore = Number(doseBeforeTaken.data?.current_stock);

    await isolatedDoseService.markAsTaken(doseC.id, patientId, 'Confirmed late in synthetic scheduler test');

    const { data: confirmedDose } = await supabaseAdmin
      .from('scheduled_doses')
      .select('status, confirmed_at, late_confirmation_notified')
      .eq('id', doseC.id)
      .single();

    const { data: invAfter } = await supabaseAdmin
      .from('medicine_inventory')
      .select('current_stock')
      .eq('medicine_id', testMed.id)
      .single();

    const stockAfter = Number(invAfter?.current_stock);

    const { data: lateNotifList } = await supabaseAdmin
      .from('notifications')
      .select('id, status')
      .eq('recipient_id', caretakerId)
      .eq('dose_id', doseC.id)
      .eq('type', 'caretaker_late_confirmation')
      .limit(1);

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
    const notifCountBefore =
      (
        await supabaseAdmin
          .from('notifications')
          .select('*', { count: 'exact', head: true })
          .eq('patient_id', patientId)
      ).count || 0;

    await isolatedScheduler.processMedicationChecks({
      patientIds: [patientId],
      syntheticCapability: testCap,
    });

    const notifCountAfter =
      (
        await supabaseAdmin
          .from('notifications')
          .select('*', { count: 'exact', head: true })
          .eq('patient_id', patientId)
      ).count || 0;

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
    if (userIds.length > 0 || createdNotificationIds.length > 0 || relationshipIds.length > 0) {
      console.log('\n--- CLEANUP: REMOVING SYNTHETIC SCHEDULER FIXTURES ---');
      const cleanupRes = await cleanupSyntheticTestResources({
        client: supabaseAdmin,
        userIds,
        notificationIds: createdNotificationIds,
        relationshipIds,
      });

      if (!cleanupRes.success) {
        console.error(`\n🚨 [CLEANUP FAILURE] Scheduler test fixture cleanup failed:\n${cleanupRes.errors.join('\n')}\n`);
        assert('Deterministic scheduler cleanup completed with zero errors', false, cleanupRes.errors.join('; '));
      } else {
        assert(
          `Deterministic scheduler cleanup completed across all resources (${cleanupRes.cleanedOperations} operations)`,
          true
        );
      }
    }
  }

  console.log('===============================================================');
  console.log(` SCHEDULER SUITE RESULTS: PASSED=${passed}, FAILED=${failed}`);
  console.log('===============================================================');

  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

runSchedulerTestSuite().catch(err => {
  console.error('FATAL TEST ERROR:', err);
  process.exit(1);
});
