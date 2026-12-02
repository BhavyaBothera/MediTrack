import crypto from 'crypto';
import { assertSafeExecutionEnvironment } from '../utils/environmentGuard';
import { supabaseAdmin } from '../config/supabase';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { NotificationManager, evaluateQuietHours } from '../notifications/notificationManager';
import { InAppProvider } from '../notifications/inAppProvider';
import { NotificationProvider, NotificationPayload, DeliveryResult } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  cleanupSyntheticTestResources,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
} from '../notifications/syntheticTestBoundary';
import { analyticsService } from '../services/analyticsService';

assertSafeExecutionEnvironment('Notification Outbox & Quiet Hours Test Suite');

class MockFailingProvider implements NotificationProvider {
  channelName = 'email' as const;
  readonly isMockOrSandbox = true;
  public failAttempts = 0;
  public maxFails = 2;

  isConfigured(): boolean {
    return true;
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    this.failAttempts++;
    if (this.failAttempts <= this.maxFails) {
      throw new Error(`Transient mock SMTP connection timeout (attempt ${this.failAttempts})`);
    }
    return {
      channel: 'email',
      success: true,
      isTestMode: true,
      recipientAddress: payload.recipientAddress,
      providerResponse: { messageId: 'mock_smtp_ok_after_retry', isTestMode: true },
    };
  }
}

async function runNotificationOutboxTests() {
  console.log('========================================================================');
  console.log(' MEDITRACK – P0 NOTIFICATION OUTBOX, IDEMPOTENCY & FENCING TEST SUITE');
  console.log('========================================================================\n');

  activateRealProviderTripwire('test-notification-outbox');
  const testCap = createTrustedSyntheticCapability('test-notification-outbox');

  const mockEmailProvider = createSafeMockExternalProvider('email');
  const mockWhatsAppProvider = createSafeMockExternalProvider('whatsapp');
  const mockSmsProvider = createSafeMockExternalProvider('sms');
  const mockPushProvider = createSafeMockExternalProvider('push');

  const safeProvidersMap = new Map<string, NotificationProvider>([
    ['in_app', new InAppProvider(supabaseAdmin)],
    ['email', mockEmailProvider],
    ['whatsapp', mockWhatsAppProvider],
    ['sms', mockSmsProvider],
    ['push', mockPushProvider],
  ]);

  const testOutbox = new NotificationOutbox('outbox_suite_primary_worker', supabaseAdmin, {
    forbidLiveExternalProviders: true,
  });
  const testManager = new NotificationManager(supabaseAdmin, testOutbox, safeProvidersMap, {
    requireMockOrSandboxExternalProviders: true,
  });

  let passed = 0;
  let failed = 0;

  function assert(title: string, condition: boolean, details?: string) {
    if (condition) {
      console.log(`[PASS] ${title}`);
      passed++;
    } else {
      console.error(`[FAIL] ${title}${details ? ` -> ${details}` : ''}`);
      failed++;
    }
  }

  // Track ALL created fixtures for deterministic error-checked cleanup
  let patientId = '';
  let patientAlphaId = '';
  let patientBetaId = '';
  const createdNotificationIds: string[] = [];
  const createdOutboxIds: string[] = [];

  let fatalError = '';
  try {
    // -------------------------------------------------------------------------
    // SETUP: Provision Dedicated Synthetic Test Fixtures (RFC 2606 .invalid domain)
    // -------------------------------------------------------------------------
    console.log('--- SETUP: PROVISIONING ISOLATED SYNTHETIC TEST FIXTURE ---');
    const timestamp = Date.now();
    const testEmail = `outbox_fixture_${timestamp}@synthetic.invalid`;

    const { data: userAuth, error: authErr } = await supabaseAdmin.auth.admin.createUser({
      email: testEmail,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Outbox Synthetic Patient', role: 'patient' },
    });

    if (authErr || !userAuth?.user?.id) {
      throw new Error(`Failed to create test user for outbox suite: ${authErr?.message || 'Unknown error'}`);
    }

    patientId = userAuth.user.id;

    const { error: profErr } = await supabaseAdmin.from('profiles').insert({
      id: patientId,
      email: testEmail,
      full_name: 'Outbox Synthetic Patient',
      role: 'patient',
      timezone: 'Asia/Kolkata',
    });
    if (profErr) {
      throw new Error(`Failed to provision test profile: ${profErr.message}`);
    }

    // Create test medicine, schedule, and dose
    const today = new Date().toISOString().split('T')[0];
    const { data: med, error: medErr } = await supabaseAdmin
      .from('medicines')
      .insert({
        patient_id: patientId,
        name: `OutboxTest Pill ${timestamp}`,
        medicine_type: 'tablet',
        prescribed_dosage: '10mg',
        units_per_intake: 1,
        frequency: 'once_daily',
        food_timing: 'before_food',
        start_date: today,
        status: 'active',
      })
      .select('id')
      .single();

    if (medErr || !med) {
      throw new Error(`Failed to provision test medicine: ${medErr?.message}`);
    }
    const medicineId = med.id;

    const { data: sched, error: schedErr } = await supabaseAdmin
      .from('medication_schedules')
      .insert({
        medicine_id: medicineId,
        patient_id: patientId,
        scheduled_time: '09:00:00',
        dose_quantity: 1,
        is_active: true,
      })
      .select('id')
      .single();

    if (schedErr || !sched) {
      throw new Error(`Failed to provision test schedule: ${schedErr?.message}`);
    }

    const { data: dose, error: doseErr } = await supabaseAdmin
      .from('scheduled_doses')
      .insert({
        patient_id: patientId,
        medicine_id: medicineId,
        schedule_id: sched.id,
        scheduled_date: today,
        scheduled_time: '09:00:00',
        scheduled_timestamp: new Date().toISOString(),
        grace_period_expires_at: new Date(Date.now() + 1800000).toISOString(),
        dose_quantity: 1,
        status: 'pending',
      })
      .select('id')
      .single();

    if (doseErr || !dose) {
      throw new Error(`Failed to provision test dose: ${doseErr?.message}`);
    }
    const doseId = dose.id;

    console.log(`Isolated synthetic test patient: ${testEmail} (ID: ${patientId})\n`);

    // -------------------------------------------------------------------------
    // 1. Real Database 20-Worker Concurrency Enqueue Test Across Separate Instances
    // -------------------------------------------------------------------------
    console.log('--- 1. DATABASE-ENFORCED OUTBOX IDEMPOTENCY: 20 CONCURRENT ENQUEUE CALLS (SEPARATE INSTANCES) ---');

    const { data: notif1, error: notif1Err } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientId,
        patient_id: patientId,
        type: 'initial_reminder',
        title: 'Concurrent Enqueue Test',
        message: 'Testing 20 simultaneous enqueue attempts across separate worker instances',
        severity: 'info',
        status: 'queued',
      })
      .select('id')
      .single();

    if (notif1Err || !notif1) {
      throw new Error(`Failed to insert notif1: ${notif1Err?.message}`);
    }
    const notifId1 = notif1.id;
    createdNotificationIds.push(notifId1);

    const concurrentKey = NotificationOutbox.generateIdempotencyKey('initial_reminder', patientId, doseId, 'email');

    console.log(`Firing 20 simultaneous enqueueSyntheticTest attempts across 20 SEPARATE instances with key: ${concurrentKey}`);
    const parallelCount = 20;
    const workerInstances = Array.from(
      { length: parallelCount },
      (_, i) => new NotificationOutbox(`separate_worker_${i}`, supabaseAdmin, { forbidLiveExternalProviders: true })
    );
    const enqueuePromises = workerInstances.map(inst =>
      inst.enqueueSyntheticTest(
        {
          notificationId: notifId1,
          channel: 'email',
          recipientId: patientId,
          patientId: patientId,
          type: 'initial_reminder',
          title: 'Concurrent Enqueue Test',
          message: 'Testing 20 simultaneous enqueue attempts across separate worker instances',
          severity: 'info',
          recipientAddress: testEmail,
          idempotencyKey: concurrentKey,
          maxAttempts: 3,
        },
        testCap
      )
    );

    const enqueueResults = await Promise.all(enqueuePromises);

    const nonDuplicateCount = enqueueResults.filter(r => r.isDuplicate === false).length;
    const duplicateCount = enqueueResults.filter(r => r.isDuplicate === true).length;
    const uniqueOutboxIds = new Set(enqueueResults.map(r => r.outboxId));

    assert(
      '20 concurrent separate-instance enqueue attempts: Exactly 1 record created (isDuplicate: false)',
      nonDuplicateCount === 1,
      `Expected nonDuplicateCount=1, got ${nonDuplicateCount}`
    );
    assert(
      '20 concurrent separate-instance enqueue attempts: Exactly 19 attempts detected as duplicate (isDuplicate: true)',
      duplicateCount === 19,
      `Expected duplicateCount=19, got ${duplicateCount}`
    );
    assert(
      '20 concurrent separate-instance enqueue attempts: All 20 returned the exact same outboxId',
      uniqueOutboxIds.size === 1,
      `Expected 1 unique ID, got ${uniqueOutboxIds.size}`
    );

    const winningOutboxId = enqueueResults[0].outboxId;
    createdOutboxIds.push(winningOutboxId);

    const { data: dbLogs } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('id')
      .eq('notification_id', notifId1)
      .eq('channel', 'email');

    assert(
      'Database verification: Exactly 1 delivery log exists in database for this notification attempt',
      dbLogs?.length === 1,
      `Expected 1 DB row, found ${dbLogs?.length}`
    );

    // -------------------------------------------------------------------------
    // 1.1 Missing Column / Schema Cache Refusal Test (P0-1)
    // -------------------------------------------------------------------------
    console.log('\n--- 1.1 TESTING MISSING COLUMN / SCHEMA CACHE REFUSAL (P0-1) ---');
    const schemaErrorMockClient = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: null,
              error: { code: 'PGRST204', message: 'Could not find the "idempotency_key" column in schema cache' },
            }),
          }),
        }),
      }),
    };
    const outboxSchemaTest = new NotificationOutbox('schema_cache_test_worker', schemaErrorMockClient, {
      forbidLiveExternalProviders: true,
    });
    let schemaCacheErrorCaught = false;
    let schemaCacheErrorMsg = '';

    try {
      await outboxSchemaTest.enqueueSyntheticTest(
        {
          notificationId: notifId1,
          channel: 'email',
          recipientId: patientId,
          patientId: patientId,
          type: 'schema_test',
          title: 'Schema Test',
          message: 'Testing schema refusal',
          severity: 'info',
          idempotencyKey: `schema:refusal:${Date.now()}`,
        },
        testCap
      );
    } catch (err: any) {
      schemaCacheErrorCaught = true;
      schemaCacheErrorMsg = err.message;
    }

    assert(
      'Missing column or stale schema cache error PGRST204 throws [DATABASE MIGRATION REQUIRED] and refuses external dispatch',
      schemaCacheErrorCaught && schemaCacheErrorMsg.includes('[DATABASE MIGRATION REQUIRED]'),
      `Error: ${schemaCacheErrorMsg}`
    );

    // -------------------------------------------------------------------------
    // 2. Outbox State Machine & Fencing Claim Verification
    // -------------------------------------------------------------------------
    console.log('\n--- 2. TESTING ATOMIC BATCH CLAIM, FENCING TOKEN & SYNTHETIC ISOLATION ---');
    const claimedJobs = await testOutbox.claimBatch(10);
    const claimedJob = claimedJobs.find(j => j.id === winningOutboxId);

    assert(
      'Atomic batch claim successfully claims queued item into "processing" state',
      claimedJob !== undefined && claimedJob.provider_response?.outbox_state === 'processing'
    );
    assert(
      'Claimed job contains a valid cryptographic UUID claim_token / fencing token',
      Boolean(claimedJob?.provider_response?.claim_token && claimedJob.provider_response.claim_token.length >= 32),
      `Token: ${claimedJob?.provider_response?.claim_token}`
    );
    assert(
      'Claimed synthetic job preserves internal trusted isSynthetic flag',
      claimedJob?.provider_response?.isSynthetic === true
    );

    // Execute job with mock provider injected (synthetic job must NOT even invoke mockProvider.send)
    mockEmailProvider.reset();
    const deliveryRes = await testOutbox.executeJob(claimedJob, mockEmailProvider);

    assert(
      'Executing synthetic job succeeds in simulated isolation without invoking external provider.send()',
      deliveryRes.success === true && deliveryRes.isTestMode === true && mockEmailProvider.sentPayloads.length === 0,
      `success=${deliveryRes.success}, isTestMode=${deliveryRes.isTestMode}, sends=${mockEmailProvider.sentPayloads.length}, err=${deliveryRes.error}`
    );

    const { data: deliveredLog } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('status, provider_response, delivered_at')
      .eq('id', winningOutboxId)
      .single();

    assert(
      'Job status in DB updated strictly to "simulated_test_mode" with outbox_state "delivered"',
      deliveredLog?.status === 'simulated_test_mode' &&
        deliveredLog?.provider_response?.outbox_state === 'delivered' &&
        !!deliveredLog?.delivered_at
    );

    // -------------------------------------------------------------------------
    // 2.1 Immediate-Dispatch vs Background Worker Claim Race Test (P0-2)
    // -------------------------------------------------------------------------
    console.log('\n--- 2.1 TESTING IMMEDIATE-DISPATCH VS BACKGROUND WORKER CLAIM RACE (P0-2) ---');
    const { data: notifRace, error: notifRaceErr } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientId,
        patient_id: patientId,
        type: 'initial_reminder',
        title: 'Claim Race Test',
        message: 'Testing simultaneous claim between background worker and immediate dispatch',
        severity: 'info',
        status: 'queued',
      })
      .select('id')
      .single();

    if (notifRaceErr || !notifRace?.id) {
      throw new Error(`Failed to provision notifRace fixture: ${notifRaceErr?.message || 'Missing notification ID'}`);
    }
    const notifRaceId = notifRace.id;
    createdNotificationIds.push(notifRaceId);

    const raceKey = NotificationOutbox.generateIdempotencyKey('initial_reminder', patientId, 'race_dose_p02', 'email');
    const workerBg = new NotificationOutbox('worker_bg_instance', supabaseAdmin, { forbidLiveExternalProviders: true });
    const workerImm = new NotificationOutbox('worker_imm_instance', supabaseAdmin, { forbidLiveExternalProviders: true });

    const raceEnqueue = await workerImm.enqueueSyntheticTest(
      {
        notificationId: notifRaceId,
        channel: 'email',
        recipientId: patientId,
        patientId: patientId,
        type: 'initial_reminder',
        title: 'Claim Race Test',
        message: 'Testing simultaneous claim between background worker and immediate dispatch',
        severity: 'info',
        recipientAddress: testEmail,
        idempotencyKey: raceKey,
        maxAttempts: 3,
      },
      testCap
    );
    createdOutboxIds.push(raceEnqueue.outboxId);

    console.log(`Racing workerBg.claimBatch vs workerImm.claimSingleJob for outboxId: ${raceEnqueue.outboxId}`);
    const [bgClaims, immClaim] = await Promise.all([
      workerBg.claimBatch(10),
      workerImm.claimSingleJob(raceEnqueue.outboxId, raceKey),
    ]);

    const bgClaimedRaceJob = bgClaims.find(j => j.id === raceEnqueue.outboxId);
    const immClaimedRaceJob = immClaim;

    const bgWon = Boolean(bgClaimedRaceJob);
    const immWon = Boolean(immClaimedRaceJob);

    assert(
      'Claim race: Exactly one worker wins the claim (bgWon XOR immWon)',
      (bgWon && !immWon) || (!bgWon && immWon),
      `bgWon=${bgWon}, immWon=${immWon}`
    );

    mockEmailProvider.reset();
    if (immWon) {
      const res = await workerImm.executeJob(immClaimedRaceJob, mockEmailProvider);
      assert(
        'Immediate worker execution succeeds in synthetic isolation (0 external sends)',
        res.success === true && res.isTestMode === true && mockEmailProvider.sentPayloads.length === 0
      );
    } else {
      const res = await workerBg.executeJob(bgClaimedRaceJob, mockEmailProvider);
      assert(
        'Background worker execution succeeds in synthetic isolation (0 external sends)',
        res.success === true && res.isTestMode === true && mockEmailProvider.sentPayloads.length === 0
      );
    }

    // -------------------------------------------------------------------------
    // 3. Bounded Exponential Backoff & Dead Letter State Machine (Mock Failing Provider)
    // -------------------------------------------------------------------------
    console.log('\n--- 3. TESTING BOUNDED EXPONENTIAL BACKOFF & DEAD LETTER WITH MOCK PROVIDER ---');
    const { data: notif2, error: notif2Err } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientId,
        patient_id: patientId,
        type: 'initial_reminder',
        title: 'Backoff Test',
        message: 'Testing backoff and retries against MockFailingProvider',
        severity: 'warning',
        status: 'queued',
      })
      .select('id')
      .single();

    if (notif2Err || !notif2?.id) {
      throw new Error(`Failed to provision notif2 fixture: ${notif2Err?.message || 'Missing notification ID'}`);
    }
    const notifId2 = notif2.id;
    createdNotificationIds.push(notifId2);

    const retryKey = NotificationOutbox.generateIdempotencyKey('initial_reminder', patientId, 'test_dose_backoff', 'email');
    const retryEnqueue = await testOutbox.enqueue({
      notificationId: notifId2,
      channel: 'email',
      recipientId: patientId,
      patientId: patientId,
      type: 'initial_reminder',
      title: 'Backoff Test',
      message: 'Testing backoff and retries against MockFailingProvider',
      severity: 'warning',
      recipientAddress: testEmail,
      idempotencyKey: retryKey,
      maxAttempts: 2,
    });
    createdOutboxIds.push(retryEnqueue.outboxId);

    const retryClaims = await testOutbox.claimBatch(10);
    const retryJob = retryClaims.find(j => j.id === retryEnqueue.outboxId);

    const mockFailing = new MockFailingProvider();
    mockFailing.maxFails = 5;
    const failRes1 = await testOutbox.executeJob(retryJob, mockFailing);

    assert(
      'Transient failure on attempt 1 transitions to "retry_scheduled" with next_retry_at scheduled',
      Boolean(failRes1.success === false && failRes1.error?.includes('Scheduled retry'))
    );

    const { data: retryLog1 } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('status, attempts, provider_response')
      .eq('id', retryEnqueue.outboxId)
      .single();

    assert(
      'Delivery log records outbox_state "retry_scheduled" and incremented attempt count = 1',
      Boolean(retryLog1?.provider_response?.outbox_state === 'retry_scheduled' && retryLog1?.attempts === 1)
    );

    retryLog1!.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
    await supabaseAdmin
      .from('notification_delivery_logs')
      .update({ provider_response: retryLog1!.provider_response })
      .eq('id', retryEnqueue.outboxId);

    const reClaims = await testOutbox.claimBatch(10);
    const reJob = reClaims.find(j => j.id === retryEnqueue.outboxId);

    const failRes2 = await testOutbox.executeJob(reJob, mockFailing);

    assert(
      'Exhausting maximum attempts transitions job to DEAD_LETTER state',
      Boolean(failRes2.success === false && failRes2.error?.includes('Dead Letter'))
    );

    const { data: deadLetterLog } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('status, provider_response')
      .eq('id', retryEnqueue.outboxId)
      .single();

    assert(
      'Delivery log DB status updated to "failed" with outbox_state "dead_letter"',
      Boolean(deadLetterLog?.status === 'failed' && deadLetterLog?.provider_response?.outbox_state === 'dead_letter')
    );

    // -------------------------------------------------------------------------
    // 4. Safe Crash Recovery & Distributed Fencing Tokens (Synthetic Survival)
    // -------------------------------------------------------------------------
    console.log('\n--- 4. SAFE WORKER CRASH RECOVERY, FENCING TOKENS & SYNTHETIC SURVIVAL ---');

    const { data: notif3, error: notif3Err } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientId,
        patient_id: patientId,
        type: 'follow_up_reminder',
        title: 'Fencing Token Recovery Test',
        message: 'Simulating slow worker A stall, recovery, and worker B takeover',
        severity: 'warning',
        status: 'queued',
      })
      .select('id')
      .single();

    if (notif3Err || !notif3?.id) {
      throw new Error(`Failed to provision notif3 fixture: ${notif3Err?.message || 'Missing notification ID'}`);
    }
    const notifId3 = notif3.id;
    createdNotificationIds.push(notifId3);

    const workerA = new NotificationOutbox('worker_alpha_instance', supabaseAdmin, { forbidLiveExternalProviders: true });
    const workerB = new NotificationOutbox('worker_bravo_instance', supabaseAdmin, { forbidLiveExternalProviders: true });

    const fencingKey = NotificationOutbox.generateIdempotencyKey('follow_up_reminder', patientId, 'test_fencing_dose', 'email');
    const fencingEnqueue = await workerA.enqueueSyntheticTest(
      {
        notificationId: notifId3,
        channel: 'email',
        recipientId: patientId,
        patientId: patientId,
        type: 'follow_up_reminder',
        title: 'Fencing Token Recovery Test',
        message: 'Simulating slow worker A stall, recovery, and worker B takeover',
        severity: 'warning',
        recipientAddress: testEmail,
        idempotencyKey: fencingKey,
        maxAttempts: 3,
      },
      testCap
    );
    createdOutboxIds.push(fencingEnqueue.outboxId);

    const claimsA = await workerA.claimBatch(10);
    const jobA = claimsA.find(j => j.id === fencingEnqueue.outboxId);

    assert(
      'Worker A successfully claims the synthetic job with claim token A',
      Boolean(jobA && jobA.provider_response?.claim_token && jobA.provider_response?.worker_id === 'worker_alpha_instance')
    );

    const tokenA = jobA.provider_response.claim_token;

    const stalledTime = new Date(Date.now() - 300000).toISOString();
    await supabaseAdmin
      .from('notification_delivery_logs')
      .update({
        provider_response: {
          ...jobA.provider_response,
          processing_started_at: stalledTime,
        },
      })
      .eq('id', fencingEnqueue.outboxId);

    const recoveredCount = await workerB.recoverCrashedJobs(120000);
    assert(
      'Crash recovery identifies stalled synthetic job and recovers to "retry_scheduled"',
      recoveredCount >= 1,
      `Recovered count: ${recoveredCount}`
    );

    const { data: recoveredLog } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('status, provider_response, error_message')
      .eq('id', fencingEnqueue.outboxId)
      .single();

    assert(
      'Recovered job retains trusted isSynthetic=true flag and increments recovery_attempts',
      Boolean(
        recoveredLog?.provider_response?.outbox_state === 'retry_scheduled' &&
          recoveredLog?.provider_response?.recovery_attempts >= 1 &&
          recoveredLog?.provider_response?.isSynthetic === true &&
          recoveredLog?.error_message?.includes('Recovered after worker stall')
      )
    );

    const claimsB = await workerB.claimBatch(10);
    const jobB = claimsB.find(j => j.id === fencingEnqueue.outboxId);

    assert(
      'Worker B claims recovered synthetic job with NEW claim token B',
      Boolean(
        jobB &&
          jobB.provider_response?.claim_token &&
          jobB.provider_response?.claim_token !== tokenA &&
          jobB.provider_response?.worker_id === 'worker_bravo_instance'
      )
    );

    const resA = await workerA.executeJob(jobA, mockEmailProvider);
    assert(
      'Worker A completion is strictly REJECTED due to fencing token mismatch',
      resA.success === false && Boolean(resA.error?.includes('Fenced out')),
      `Result: ${JSON.stringify(resA)}`
    );

    mockEmailProvider.reset();
    const resB = await workerB.executeJob(jobB, mockEmailProvider);
    assert(
      'Worker B completes recovered job in simulated synthetic isolation (0 external sends)',
      resB.success === true && resB.isTestMode === true && mockEmailProvider.sentPayloads.length === 0,
      resB.error
    );

    const { data: finalFencedLog } = await supabaseAdmin
      .from('notification_delivery_logs')
      .select('status, provider_response')
      .eq('id', fencingEnqueue.outboxId)
      .single();

    assert(
      'Final delivery log records status "simulated_test_mode" belonging to Worker B',
      finalFencedLog?.status === 'simulated_test_mode' &&
        finalFencedLog?.provider_response?.outbox_state === 'delivered' &&
        finalFencedLog?.provider_response?.worker_id === 'worker_bravo_instance'
    );

    // -------------------------------------------------------------------------
    // 5. Accurate Simulated Notification Status
    // -------------------------------------------------------------------------
    console.log('\n--- 5. ACCURATE SIMULATED NOTIFICATION STATUS AUDIT ---');
    assert(
      'Simulated delivery log records status "simulated_test_mode" (never marked as live delivered)',
      finalFencedLog?.status === 'simulated_test_mode' && deliveredLog?.status === 'simulated_test_mode'
    );

    // -------------------------------------------------------------------------
    // 6. Quiet Hours Evaluation Across Midnight and Timezones
    // -------------------------------------------------------------------------
    console.log('\n--- 6. TESTING QUIET HOURS EVALUATION (CROSS-MIDNIGHT & TIMEZONES) ---');

    const date2330 = new Date('2026-11-17T18:00:00.000Z');
    const qhEval1 = evaluateQuietHours('22:00', '07:00', 'Asia/Kolkata', date2330);
    assert('Cross-midnight quiet hours (22:00-07:00): 23:30 local IST is inQuietHours=true', qhEval1.inQuietHours === true);
    assert(
      'quietEndUtc is set to next day 07:00 IST (01:30 UTC)',
      qhEval1.quietEndUtc?.toISOString() === '2026-11-18T01:30:00.000Z',
      `Expected 2026-11-18T01:30:00.000Z, got ${qhEval1.quietEndUtc?.toISOString()}`
    );

    const date0515 = new Date('2026-11-17T23:45:00.000Z');
    const qhEval2 = evaluateQuietHours('22:00', '07:00', 'Asia/Kolkata', date0515);
    assert('Cross-midnight quiet hours (22:00-07:00): 05:15 local morning IST is inQuietHours=true', qhEval2.inQuietHours === true);

    const date1400 = new Date('2026-11-18T08:30:00.000Z');
    const qhEval3 = evaluateQuietHours('22:00', '07:00', 'Asia/Kolkata', date1400);
    assert('Cross-midnight quiet hours (22:00-07:00): 14:00 local daytime IST is inQuietHours=false', qhEval3.inQuietHours === false);

    const dateBoundary = new Date('2026-11-18T03:00:00.000Z');
    const nyEval = evaluateQuietHours('22:00', '07:00', 'America/New_York', dateBoundary);
    const kolkataEval = evaluateQuietHours('22:00', '07:00', 'Asia/Kolkata', dateBoundary);
    assert('Timezone boundary: At 03:00 UTC, America/New_York is INSIDE quiet hours', nyEval.inQuietHours === true);
    assert('Timezone boundary: At 03:00 UTC, Asia/Kolkata is OUTSIDE quiet hours', kolkataEval.inQuietHours === false);

    // -------------------------------------------------------------------------
    // 7. Synthetic Quiet Hours Dispatch & Critical Alert Bypass (Isolated Manager)
    // -------------------------------------------------------------------------
    console.log('\n--- 7. ISOLATED QUIET HOURS DISPATCH & CRITICAL ALERT BYPASS ---');

    const now = new Date();
    const currentHours = now.getHours();
    const startH = (currentHours + 23) % 24;
    const endH = (currentHours + 2) % 24;
    const qhStart = `${String(startH).padStart(2, '0')}:00`;
    const qhEnd = `${String(endH).padStart(2, '0')}:00`;

    const { error: qhPrefErr } = await supabaseAdmin.from('notification_preferences').upsert({
      user_id: patientId,
      in_app_enabled: true,
      email_enabled: true,
      quiet_hours_start: qhStart,
      quiet_hours_end: qhEnd,
    });
    if (qhPrefErr) {
      throw new Error(`Failed updating quiet hours preferences: ${qhPrefErr.message}`);
    }

    const nonCriticalRes = await testManager.notifySyntheticTest(
      {
        recipientId: patientId,
        patientId: patientId,
        type: 'initial_reminder',
        title: 'Bedtime reminder',
        message: 'Please take your scheduled pill',
        severity: 'info',
      },
      testCap
    );
    createdNotificationIds.push(nonCriticalRes.notificationId);

    const inAppResult = nonCriticalRes.results.find(r => r.channel === 'in_app');
    const emailResult = nonCriticalRes.results.find(r => r.channel === 'email');

    assert('Non-critical alert during quiet hours: In-app notification delivered immediately', Boolean(inAppResult?.success));
    assert(
      'Non-critical alert during quiet hours: External email is HELD in outbox until quiet hours expire',
      emailResult !== undefined && emailResult.providerResponse?.held === true && emailResult.providerResponse?.hold_reason === 'quiet_hours'
    );

    mockEmailProvider.reset();
    const criticalRes = await testManager.notifySyntheticTest(
      {
        recipientId: patientId,
        patientId: patientId,
        type: 'caretaker_overdue_alert',
        title: 'CRITICAL OVERDUE ALERT',
        message: 'Patient has missed medication grace period. Urgent follow-up required.',
        severity: 'critical',
      },
      testCap
    );
    createdNotificationIds.push(criticalRes.notificationId);

    const criticalEmailResult = criticalRes.results.find(r => r.channel === 'email');
    assert(
      'Critical alert BYPASSES quiet hours and executes synthetic isolation immediately (0 external sends)',
      criticalEmailResult !== undefined &&
        criticalEmailResult.providerResponse?.held === undefined &&
        criticalEmailResult.success === true &&
        criticalEmailResult.isTestMode === true &&
        mockEmailProvider.sentPayloads.length === 0
    );

    // -------------------------------------------------------------------------
    // 8. Verification: Dose Status is NEVER altered by notifications
    // -------------------------------------------------------------------------
    console.log('\n--- 8. VERIFYING DOSE STATUS INTEGRITY ---');

    const dNotif1 = await testManager.notifySyntheticTest(
      {
        recipientId: patientId,
        patientId: patientId,
        doseId: doseId,
        type: 'initial_reminder',
        title: 'Dose reminder',
        message: 'Take your dose',
        severity: 'info',
      },
      testCap
    );
    createdNotificationIds.push(dNotif1.notificationId);

    const dNotif2 = await testManager.notifySyntheticTest(
      {
        recipientId: patientId,
        patientId: patientId,
        doseId: doseId,
        type: 'follow_up_reminder',
        title: 'Follow-up dose reminder',
        message: 'Did you take your dose?',
        severity: 'warning',
      },
      testCap
    );
    createdNotificationIds.push(dNotif2.notificationId);

    const { data: refreshedDose } = await supabaseAdmin
      .from('scheduled_doses')
      .select('id, status')
      .eq('id', doseId)
      .single();

    assert(
      'Dose status remains "pending" after notifications (dose is NEVER marked taken by alerts)',
      refreshedDose?.status === 'pending',
      `Dose status was: ${refreshedDose?.status}`
    );

    // -------------------------------------------------------------------------
    // 9. Multi-Patient Notification Delivery Analytics Isolation (P1-4)
    // -------------------------------------------------------------------------
    console.log('\n--- 9. MULTI-PATIENT NOTIFICATION ANALYTICS ISOLATION (P1-4) ---');

    const { data: userAlpha, error: alphaAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: `alpha_${timestamp}@synthetic.invalid`,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Patient Alpha', role: 'patient' },
    });
    if (alphaAuthErr || !userAlpha?.user?.id) {
      throw new Error(`Failed to provision Patient Alpha: ${alphaAuthErr?.message}`);
    }
    patientAlphaId = userAlpha.user.id;

    const { error: alphaProfErr } = await supabaseAdmin.from('profiles').insert({
      id: patientAlphaId,
      email: `alpha_${timestamp}@synthetic.invalid`,
      full_name: 'Patient Alpha',
      role: 'patient',
    });
    if (alphaProfErr) {
      throw new Error(`Failed to provision Patient Alpha profile: ${alphaProfErr.message}`);
    }

    const { data: userBeta, error: betaAuthErr } = await supabaseAdmin.auth.admin.createUser({
      email: `beta_${timestamp}@synthetic.invalid`,
      password: 'Password@123',
      email_confirm: true,
      user_metadata: { full_name: 'Patient Beta', role: 'patient' },
    });
    if (betaAuthErr || !userBeta?.user?.id) {
      throw new Error(`Failed to provision Patient Beta: ${betaAuthErr?.message}`);
    }
    patientBetaId = userBeta.user.id;

    const { error: betaProfErr } = await supabaseAdmin.from('profiles').insert({
      id: patientBetaId,
      email: `beta_${timestamp}@synthetic.invalid`,
      full_name: 'Patient Beta',
      role: 'patient',
    });
    if (betaProfErr) {
      throw new Error(`Failed to provision Patient Beta profile: ${betaProfErr.message}`);
    }

    const { data: alphaNotif, error: alphaNotifErr } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientAlphaId,
        patient_id: patientAlphaId,
        type: 'initial_reminder',
        title: 'Alpha Reminder',
        message: 'Alpha notification message',
        status: 'delivered',
      })
      .select('id')
      .single();

    if (alphaNotifErr || !alphaNotif) throw new Error(`Failed to create Alpha notification: ${alphaNotifErr?.message}`);
    createdNotificationIds.push(alphaNotif.id);

    const { data: betaNotif1, error: betaNotif1Err } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientBetaId,
        patient_id: patientBetaId,
        type: 'initial_reminder',
        title: 'Beta Reminder 1',
        message: 'Beta notification message 1',
        status: 'delivered',
      })
      .select('id')
      .single();

    if (betaNotif1Err || !betaNotif1) throw new Error(`Failed to create Beta notification 1: ${betaNotif1Err?.message}`);
    createdNotificationIds.push(betaNotif1.id);

    const { data: betaNotif2, error: betaNotif2Err } = await supabaseAdmin
      .from('notifications')
      .insert({
        recipient_id: patientBetaId,
        patient_id: patientBetaId,
        type: 'follow_up_reminder',
        title: 'Beta Reminder 2',
        message: 'Beta notification message 2',
        status: 'sent',
      })
      .select('id')
      .single();

    if (betaNotif2Err || !betaNotif2) throw new Error(`Failed to create Beta notification 2: ${betaNotif2Err?.message}`);
    createdNotificationIds.push(betaNotif2.id);

    const { error: logsInsertErr } = await supabaseAdmin.from('notification_delivery_logs').insert([
      {
        notification_id: alphaNotif.id,
        channel: 'email',
        recipient_address: `alpha_${timestamp}@synthetic.invalid`,
        status: 'delivered',
        attempts: 1,
        idempotency_key: `alpha:analytics:${timestamp}`,
      },
      {
        notification_id: betaNotif1.id,
        channel: 'sms',
        recipient_address: '+15550100',
        status: 'delivered',
        attempts: 1,
        idempotency_key: `beta:analytics:1:${timestamp}`,
      },
      {
        notification_id: betaNotif2.id,
        channel: 'email',
        recipient_address: `beta_${timestamp}@synthetic.invalid`,
        status: 'simulated_test_mode',
        attempts: 1,
        idempotency_key: `beta:analytics:2:${timestamp}`,
      },
    ]);
    if (logsInsertErr) throw new Error(`Failed to insert delivery logs for analytics test: ${logsInsertErr.message}`);

    const alphaAnalytics = await analyticsService.getDeliveryAnalytics(patientAlphaId);
    assert(
      'Patient Alpha delivery analytics strictly returns Alpha delivery only',
      alphaAnalytics.totalDeliveries === 1 &&
        alphaAnalytics.totalDeliberations === 1 &&
        alphaAnalytics.liveDeliveries === 1 &&
        alphaAnalytics.simulatedDeliveries === 0,
      `Alpha analytics: ${JSON.stringify(alphaAnalytics)}`
    );

    const betaAnalytics = await analyticsService.getDeliveryAnalytics(patientBetaId);
    assert(
      'Patient Beta delivery analytics strictly returns Beta deliveries only',
      betaAnalytics.totalDeliveries === 2 &&
        betaAnalytics.totalDeliberations === 2 &&
        betaAnalytics.liveDeliveries === 1 &&
        betaAnalytics.simulatedDeliveries === 1,
      `Beta analytics: ${JSON.stringify(betaAnalytics)}`
    );

    const nonExistentPatientAnalytics = await analyticsService.getDeliveryAnalytics(crypto.randomUUID());
    assert(
      'Non-existent patient returns exactly 0 deliveries in scoped analytics',
      nonExistentPatientAnalytics.totalDeliveries === 0 && nonExistentPatientAnalytics.liveDeliveries === 0,
      `Non-existent analytics: ${JSON.stringify(nonExistentPatientAnalytics)}`
    );
  } catch (err: any) {
    fatalError = err?.message || String(err);
    console.error(`\n❌ [OUTBOX SUITE ERROR] Live database execution aborted: ${fatalError}`);
    failed++;
  } finally {
    // -------------------------------------------------------------------------
    // CLEANUP: Verify Tripwire & Remove All Isolated Synthetic Test Fixtures
    // -------------------------------------------------------------------------
    const tripwireViolations = deactivateRealProviderTripwire();
    assert(
      'Real external provider tripwire recorded ZERO invocations during outbox test suite',
      tripwireViolations.length === 0,
      JSON.stringify(tripwireViolations)
    );

    console.log('\n--- CLEANUP: REMOVING ISOLATED SYNTHETIC TEST FIXTURES ---');
    const userIds = [patientId, patientAlphaId, patientBetaId].filter(Boolean);
    if (userIds.length > 0 || createdNotificationIds.length > 0) {
      const cleanupRes = await cleanupSyntheticTestResources({
        client: supabaseAdmin,
        userIds,
        notificationIds: createdNotificationIds,
        deliveryLogIds: createdOutboxIds,
      });

      if (!cleanupRes.success) {
        console.error(`\n🚨 [CLEANUP FAILURE] Outbox test fixture cleanup failed:\n${cleanupRes.errors.join('\n')}\n`);
        assert('Deterministic cleanup completed with zero errors', false, cleanupRes.errors.join('; '));
      } else {
        assert(
          `Deterministic cleanup completed across all resources (${cleanupRes.cleanedOperations} operations)`,
          true
        );
      }
    }
  }

  console.log('========================================================================');
  console.log(' NOTIFICATION OUTBOX, IDEMPOTENCY & FENCING AUDIT SUMMARY');
  console.log('========================================================================');
  console.log(`Tests Passed: ${passed}`);
  console.log(`Tests Failed: ${failed}`);
  console.log('========================================================================\n');

  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

runNotificationOutboxTests().catch((err) => {
  console.error('Fatal notification outbox test error:', err);
  process.exit(1);
});
