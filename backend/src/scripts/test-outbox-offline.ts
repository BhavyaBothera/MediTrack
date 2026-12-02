import path from 'path';
import dotenv from 'dotenv';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { NotificationManager } from '../notifications/notificationManager';
import { EmailProvider } from '../notifications/emailProvider';
import { SMSProvider } from '../notifications/smsProvider';
import { WhatsAppProvider } from '../notifications/whatsappProvider';
import { PushProvider } from '../notifications/pushProvider';
import { InAppProvider } from '../notifications/inAppProvider';
import { NotificationProvider, NotificationPayload, DeliveryResult } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  buildTrustedSyntheticOutboxFlags,
  cleanupSyntheticTestResources,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
  verifyTrustedSyntheticOutboxMetadata,
} from '../notifications/syntheticTestBoundary';
import { createMockSupabaseClient } from './helpers/mockSupabaseClient';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

class MockConfigurableFailureProvider implements NotificationProvider {
  channelName = 'email' as const;
  readonly isMockOrSandbox = true;
  public calls = 0;
  public shouldFail = true;

  isConfigured(): boolean {
    return true;
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    this.calls++;
    if (this.shouldFail) {
      throw new Error(`Simulated transient SMTP timeout (call ${this.calls})`);
    }
    return {
      channel: 'email',
      success: true,
      isTestMode: false,
      recipientAddress: payload.recipientAddress,
      providerResponse: { messageId: `mock-msg-${this.calls}` },
    };
  }
}

async function runOfflineOutboxSuite() {
  console.log('========================================================================');
  console.log(' MEDITRACK – OFFLINE NOTIFICATION OUTBOX TEST SUITE');
  console.log(' [OFFLINE MODE: MockSupabaseClient + Safe Mock Providers]');
  console.log('========================================================================\n');

  activateRealProviderTripwire('test-outbox-offline');
  const testCap = createTrustedSyntheticCapability('test-outbox-offline');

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

  try {
    // -------------------------------------------------------------------------
    // 1. Enqueue and duplicate idempotency behavior (10 workers + 23505 recovery)
    // -------------------------------------------------------------------------
    console.log('--- 1. Enqueue & Duplicate Idempotency Behavior ---');
    {
      const mockClient = createMockSupabaseClient({
        notifications: [{ id: 'notif-off-1', status: 'queued' }],
      });
      const idempKey = NotificationOutbox.generateIdempotencyKey('initial_reminder', 'pat-1', 'dose-1', 'email');

      const workers = Array.from(
        { length: 10 },
        (_, idx) => new NotificationOutbox(`off_worker_${idx}`, mockClient, { forbidLiveExternalProviders: true })
      );

      const results = await Promise.all(
        workers.map(w =>
          w.enqueueSyntheticTest(
            {
              notificationId: 'notif-off-1',
              channel: 'email',
              recipientId: 'pat-1',
              patientId: 'pat-1',
              type: 'initial_reminder',
              title: 'Dose Reminder',
              message: 'Take dose',
              severity: 'info',
              recipientAddress: 'pat1@synthetic.invalid',
              idempotencyKey: idempKey,
            },
            testCap
          )
        )
      );

      const nonDup = results.filter(r => !r.isDuplicate).length;
      const dup = results.filter(r => r.isDuplicate).length;
      const uniqueIds = new Set(results.map(r => r.outboxId));

      assert(
        'Concurrent multi-worker enqueue creates 1 row, detects 9 duplicates, returns identical outboxId',
        nonDup === 1 && dup === 9 && uniqueIds.size === 1 && mockClient._store.notification_delivery_logs.length === 1,
        JSON.stringify({ nonDup, dup, uniqueIds: uniqueIds.size })
      );

      // Simulate race where initial pre-check sees null and DB insert raises 23505 unique conflict
      const baseFrom = mockClient.from.bind(mockClient);
      let firstSelect = true;
      const raceMockClient: any = {
        from: (table: string) => {
          const query = baseFrom(table);
          if (table === 'notification_delivery_logs' && firstSelect) {
            firstSelect = false;
            const origSelect = query.select.bind(query);
            query.select = (...args: any[]) => {
              const inner = origSelect(...args);
              const origMaybeSingle = inner.maybeSingle.bind(inner);
              let intercepted = false;
              inner.maybeSingle = async () => {
                if (!intercepted) {
                  intercepted = true;
                  return { data: null, error: null };
                }
                return origMaybeSingle();
              };
              return inner;
            };
          }
          return query;
        },
      };

      const raceWorker = new NotificationOutbox('race_23505_worker', raceMockClient, {
        forbidLiveExternalProviders: true,
      });
      const raceConflictRes = await raceWorker.enqueueSyntheticTest(
        {
          notificationId: 'notif-off-1',
          channel: 'email',
          recipientId: 'pat-1',
          patientId: 'pat-1',
          type: 'initial_reminder',
          title: 'Dose Reminder',
          message: 'Take dose',
          severity: 'info',
          recipientAddress: 'pat1@synthetic.invalid',
          idempotencyKey: idempKey,
        },
        testCap
      );

      assert(
        'Postgres 23505 conflict on concurrent insert recovers existing outboxId with isDuplicate=true',
        raceConflictRes.isDuplicate === true && raceConflictRes.outboxId === results[0].outboxId
      );
    }

    // -------------------------------------------------------------------------
    // 2. Missing idempotency_key schema behavior
    // -------------------------------------------------------------------------
    console.log('\n--- 2. Missing idempotency_key Schema Refusal ---');
    {
      const staleSchemaClient: any = {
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
      const worker = new NotificationOutbox('schema_fail_worker', staleSchemaClient, {
        forbidLiveExternalProviders: true,
      });

      let migrationRequiredThrown = false;
      try {
        await worker.enqueue({
          notificationId: 'n-missing-col',
          channel: 'email',
          recipientId: 'u-1',
          patientId: 'u-1',
          type: 'initial_reminder',
          title: 'Reminder',
          message: 'Msg',
          severity: 'info',
          idempotencyKey: 'k-missing-col',
        });
      } catch (err: any) {
        migrationRequiredThrown = err.message.includes('[DATABASE MIGRATION REQUIRED]');
      }

      assert('Missing idempotency_key fails closed with [DATABASE MIGRATION REQUIRED]', migrationRequiredThrown);
    }

    // -------------------------------------------------------------------------
    // 3. Single-job and batch claiming + Claim-token fencing
    // -------------------------------------------------------------------------
    console.log('\n--- 3. Single-Job, Batch Claiming & Claim-Token Fencing ---');
    {
      const pastIso = new Date(Date.now() - 60000).toISOString();
      const futureIso = new Date(Date.now() + 600000).toISOString();
      const mockClient = createMockSupabaseClient({
        notifications: [
          { id: 'n-claim-1', status: 'queued', recipient_id: 'u-1', patient_id: 'u-1', type: 'initial_reminder', title: 'A', message: 'A', severity: 'info' },
          { id: 'n-claim-2', status: 'queued', recipient_id: 'u-1', patient_id: 'u-1', type: 'initial_reminder', title: 'B', message: 'B', severity: 'info' },
          { id: 'n-claim-3', status: 'queued', recipient_id: 'u-1', patient_id: 'u-1', type: 'initial_reminder', title: 'C', message: 'C', severity: 'info' },
        ],
      });

      const workerA = new NotificationOutbox('worker_A', mockClient, { forbidLiveExternalProviders: true });
      const workerB = new NotificationOutbox('worker_B', mockClient, { forbidLiveExternalProviders: true });

      const j1 = await workerA.enqueue({
        notificationId: 'n-claim-1',
        channel: 'email',
        recipientId: 'u-1',
        patientId: 'u-1',
        type: 'initial_reminder',
        title: 'A',
        message: 'A',
        severity: 'info',
        idempotencyKey: 'k-claim-1',
      });
      await workerA.enqueue({
        notificationId: 'n-claim-2',
        channel: 'email',
        recipientId: 'u-1',
        patientId: 'u-1',
        type: 'initial_reminder',
        title: 'B',
        message: 'B',
        severity: 'info',
        idempotencyKey: 'k-claim-2',
      });
      await workerA.enqueue({
        notificationId: 'n-claim-3',
        channel: 'email',
        recipientId: 'u-1',
        patientId: 'u-1',
        type: 'initial_reminder',
        title: 'C',
        message: 'C',
        severity: 'info',
        idempotencyKey: 'k-claim-3',
        holdUntil: new Date(futureIso),
        holdReason: 'quiet_hours',
      });

      // Wrong key returns null
      const wrongKeyClaim = await workerA.claimSingleJob(j1.outboxId, 'wrong-key');
      const singleClaim = await workerA.claimSingleJob(j1.outboxId, 'k-claim-1');
      const duplicateSingleClaim = await workerB.claimSingleJob(j1.outboxId, 'k-claim-1');

      const batchClaims = await workerB.claimBatch(10);

      assert(
        'claimSingleJob claims matching queued row exclusively; claimBatch claims remaining ready row and skips held row',
        wrongKeyClaim === null &&
          singleClaim !== null &&
          singleClaim.provider_response?.outbox_state === 'processing' &&
          typeof singleClaim.provider_response?.claim_token === 'string' &&
          duplicateSingleClaim === null &&
          batchClaims.length === 1 &&
          batchClaims[0].id !== j1.outboxId,
        JSON.stringify({ wrongKeyClaim: Boolean(wrongKeyClaim), single: Boolean(singleClaim), dup: Boolean(duplicateSingleClaim), batchLen: batchClaims.length })
      );

      // Simulate workerA stalling on j1, workerB recovering it, and workerA being fenced out
      const row1 = mockClient._store.notification_delivery_logs.find(l => l.id === j1.outboxId);
      row1.provider_response.processing_started_at = pastIso;
      const recovered = await workerB.recoverCrashedJobs(30000);
      const reClaimedB = (await workerB.claimBatch(10)).find(j => j.id === j1.outboxId);

      const mockEmail = createSafeMockExternalProvider('email');
      const fencedResA = await workerA.executeJob(singleClaim, mockEmail);
      const successResB = await workerB.executeJob(reClaimedB, mockEmail);

      assert(
        'Claim-token fencing rejects stale workerA while recovered workerB completes delivery once',
        recovered === 1 &&
          reClaimedB?.provider_response?.claim_token !== singleClaim.provider_response?.claim_token &&
          fencedResA.success === false &&
          Boolean(fencedResA.error?.includes('Fenced out')) &&
          successResB.success === true,
        JSON.stringify({ recovered, fencedErr: fencedResA.error, successB: successResB.success })
      );
    }

    // -------------------------------------------------------------------------
    // 4. Retry scheduling & Dead-letter transition
    // -------------------------------------------------------------------------
    console.log('\n--- 4. Retry Scheduling & Dead-Letter State Transitions ---');
    {
      const mockClient = createMockSupabaseClient({
        notifications: [
          { id: 'n-dl-1', status: 'queued', recipient_id: 'u-dl', patient_id: 'u-dl', type: 'initial_reminder', title: 'DL', message: 'DL', severity: 'warning' },
        ],
      });
      const worker = new NotificationOutbox('dl_worker', mockClient, { forbidLiveExternalProviders: true });
      const enq = await worker.enqueue({
        notificationId: 'n-dl-1',
        channel: 'email',
        recipientId: 'u-dl',
        patientId: 'u-dl',
        type: 'initial_reminder',
        title: 'DL',
        message: 'DL',
        severity: 'warning',
        recipientAddress: 'user@synthetic.invalid',
        idempotencyKey: 'k-dl-1',
        maxAttempts: 2,
      });

      const failingProvider = new MockConfigurableFailureProvider();
      failingProvider.shouldFail = true;

      const claim1 = (await worker.claimBatch(10)).find(j => j.id === enq.outboxId);
      const res1 = await worker.executeJob(claim1, failingProvider);
      const logAfter1 = mockClient._store.notification_delivery_logs.find(l => l.id === enq.outboxId);

      assert(
        'First provider failure schedules retry with outbox_state="retry_scheduled" and pending status',
        res1.success === false &&
          Boolean(res1.error?.includes('Scheduled retry')) &&
          logAfter1?.status === 'pending' &&
          logAfter1?.attempts === 1 &&
          logAfter1?.provider_response?.outbox_state === 'retry_scheduled'
      );

      // Advance retry timestamp and exhaust attempt 2 -> dead_letter
      logAfter1.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
      const claim2 = (await worker.claimBatch(10)).find(j => j.id === enq.outboxId);
      const res2 = await worker.executeJob(claim2, failingProvider);
      const logAfter2 = mockClient._store.notification_delivery_logs.find(l => l.id === enq.outboxId);
      const parentNotif = mockClient._store.notifications.find(n => n.id === 'n-dl-1');

      assert(
        'Exhausting maxAttempts transitions log to dead_letter/failed and parent notification to failed',
        res2.success === false &&
          Boolean(res2.error?.includes('Dead Letter')) &&
          logAfter2?.status === 'failed' &&
          logAfter2?.provider_response?.outbox_state === 'dead_letter' &&
          parentNotif?.status === 'failed'
      );
    }

    // -------------------------------------------------------------------------
    // 5. Synthetic metadata preservation, HMAC tampering & missing HMAC secret fail-closed
    // -------------------------------------------------------------------------
    console.log('\n--- 5. Synthetic Metadata Preservation, HMAC Tampering & Secret Fail-Closed ---');
    {
      const mockClient = createMockSupabaseClient({
        notifications: [
          { id: 'n-syn-1', status: 'queued', recipient_id: 'u-s', patient_id: 'u-s', type: 'initial_reminder', title: 'S', message: 'S', severity: 'info' },
          { id: 'n-tamp-1', status: 'queued', recipient_id: 'u-t', patient_id: 'u-t', type: 'initial_reminder', title: 'T', message: 'T', severity: 'info' },
        ],
      });

      const w1 = new NotificationOutbox('syn_worker_1', mockClient, { forbidLiveExternalProviders: true });
      const w2 = new NotificationOutbox('syn_worker_2', mockClient, { forbidLiveExternalProviders: true });

      const synEnq = await w1.enqueueSyntheticTest(
        {
          notificationId: 'n-syn-1',
          channel: 'email',
          recipientId: 'u-s',
          patientId: 'u-s',
          type: 'initial_reminder',
          title: 'S',
          message: 'S',
          severity: 'info',
          recipientAddress: 'syn@synthetic.invalid',
          idempotencyKey: 'k-syn-life',
          maxAttempts: 3,
        },
        testCap
      );

      // Claim -> Simulate retry -> Crash -> Recover -> Execute
      const c1 = (await w1.claimBatch(10)).find(j => j.id === synEnq.outboxId);
      await (w1 as any).handleJobFailure(c1, c1.provider_response, 1, 3, 'Simulated outage');
      const retryRow = mockClient._store.notification_delivery_logs.find(l => l.id === synEnq.outboxId);
      const retryPreserved =
        retryRow?.provider_response?.outbox_state === 'retry_scheduled' &&
        retryRow?.provider_response?.isSynthetic === true &&
        verifyTrustedSyntheticOutboxMetadata(retryRow?.provider_response, 'n-syn-1');

      retryRow.provider_response.outbox_state = 'processing';
      retryRow.provider_response.processing_started_at = new Date(Date.now() - 300000).toISOString();
      const recCount = await w2.recoverCrashedJobs(120000);
      const recClaim = (await w2.claimBatch(10)).find(j => j.id === synEnq.outboxId);

      const mockEmail = createSafeMockExternalProvider('email');
      const synExec = await w2.executeJob(recClaim, mockEmail);
      const finalSynLog = mockClient._store.notification_delivery_logs.find(l => l.id === synEnq.outboxId);
      const finalSynNotif = mockClient._store.notifications.find(n => n.id === 'n-syn-1');

      assert(
        'Verified synthetic metadata survives claim, retry, and recovery, suppressing external provider send()',
        retryPreserved &&
          recCount === 1 &&
          synExec.success === true &&
          synExec.isTestMode === true &&
          mockEmail.sentPayloads.length === 0 &&
          finalSynLog?.status === 'simulated_test_mode' &&
          finalSynNotif?.status === 'sent'
      );

      // Tampered HMAC does NOT suppress provider delivery
      const validFlags = buildTrustedSyntheticOutboxFlags('k-tamp-life', 'n-tamp-1', testCap);
      mockClient._store.notification_delivery_logs.push({
        id: 'log-tamp-off',
        notification_id: 'n-tamp-1',
        channel: 'email',
        recipient_address: 'real_patient@hospital.org',
        status: 'pending',
        attempts: 0,
        idempotency_key: 'k-tamp-life',
        provider_response: {
          outbox_state: 'queued',
          idempotency_key: 'k-tamp-life',
          attempts: 0,
          max_attempts: 3,
          ...validFlags,
          synthetic_hmac: 'deadbeef'.repeat(8),
        },
      });

      const tampClaim = await w2.claimSingleJob('log-tamp-off', 'k-tamp-life');
      mockEmail.reset();
      const tampExec = await w2.executeJob(tampClaim, mockEmail);

      assert(
        'Tampered HMAC synthetic metadata is stripped during claim/execute and does NOT suppress provider delivery',
        mockEmail.sentPayloads.length === 1 && tampExec.isTestMode === false
      );

      // Missing stable HMAC secret fails closed (no silent ephemeral key fallback)
      const prevSec1 = process.env.SYNTHETIC_TEST_HMAC_SECRET;
      const prevSec2 = process.env.SUPABASE_SECRET_KEY;
      const prevSec3 = process.env.SUPABASE_SERVICE_ROLE_KEY;
      try {
        delete process.env.SYNTHETIC_TEST_HMAC_SECRET;
        delete process.env.SUPABASE_SECRET_KEY;
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;

        let mintFailed = false;
        try {
          createTrustedSyntheticCapability('no-secret-suite');
        } catch (e: any) {
          mintFailed = e.message.includes('[CONFIGURATION ERROR]');
        }

        let signFailed = false;
        try {
          buildTrustedSyntheticOutboxFlags('k-no-sec', 'n-no-sec', testCap);
        } catch (e: any) {
          signFailed = e.message.includes('[CONFIGURATION ERROR]');
        }

        const verifyFailedClosed =
          verifyTrustedSyntheticOutboxMetadata(
            { ...validFlags, idempotency_key: 'k-tamp-life' },
            'n-tamp-1'
          ) === false;

        assert(
          'Missing stable HMAC secret fails closed across capability issuance, signing, and verification',
          mintFailed && signFailed && verifyFailedClosed
        );
      } finally {
        if (prevSec1 !== undefined) process.env.SYNTHETIC_TEST_HMAC_SECRET = prevSec1;
        if (prevSec2 !== undefined) process.env.SUPABASE_SECRET_KEY = prevSec2;
        if (prevSec3 !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSec3;
      }
    }

    // -------------------------------------------------------------------------
    // 6. Live external provider rejection in isolated mode & syntheticOnlyMode
    // -------------------------------------------------------------------------
    console.log('\n--- 6. Live Provider Rejection in Isolated Mode ---');
    {
      const mockClient = createMockSupabaseClient({
        notifications: [{ id: 'n-live-rej', status: 'queued' }],
      });
      const isolatedOutbox = new NotificationOutbox('strict_iso_worker', mockClient, {
        forbidLiveExternalProviders: true,
      });

      const liveProviders: NotificationProvider[] = [
        new EmailProvider(),
        new SMSProvider(),
        new WhatsAppProvider(),
        new PushProvider(),
      ];

      let allRejectedExec = true;
      for (const lp of liveProviders) {
        try {
          await isolatedOutbox.executeJob(
            {
              id: `log-rej-${lp.channelName}`,
              notification_id: 'n-live-rej',
              channel: lp.channelName,
              status: 'pending',
              provider_response: { outbox_state: 'processing', idempotency_key: `k-${lp.channelName}` },
            },
            lp
          );
          allRejectedExec = false;
        } catch (err: any) {
          if (!err.message.includes('[TEST ISOLATION VIOLATION]')) allRejectedExec = false;
        }
      }

      let rejectedBatch = false;
      try {
        await isolatedOutbox.processPending(new Map([['sms', new SMSProvider()]]));
      } catch (err: any) {
        rejectedBatch = err.message.includes('[TEST ISOLATION VIOLATION]');
      }

      let rejectedMgr = false;
      try {
        new NotificationManager(
          mockClient,
          isolatedOutbox,
          new Map<string, NotificationProvider>([
            ['in_app', new InAppProvider(mockClient)],
            ['whatsapp', new WhatsAppProvider()],
          ]),
          { requireMockOrSandboxExternalProviders: true }
        );
      } catch (err: any) {
        rejectedMgr = err.message.includes('[TEST ISOLATION VIOLATION]');
      }

      const synthOnlyOutbox = new NotificationOutbox('synth_only', mockClient, {
        forbidLiveExternalProviders: true,
        syntheticOnlyMode: true,
      });
      let rejectedStandardEnqueue = false;
      try {
        await synthOnlyOutbox.enqueue({
          notificationId: 'n-live-rej',
          channel: 'email',
          recipientId: 'u',
          patientId: 'u',
          type: 'initial_reminder',
          title: 'T',
          message: 'M',
          severity: 'info',
          idempotencyKey: 'k-synth-only',
        });
      } catch (err: any) {
        rejectedStandardEnqueue = err.message.includes('[TEST ISOLATION VIOLATION]');
      }

      assert(
        'Isolated NotificationOutbox & NotificationManager refuse all live external providers and enforce syntheticOnlyMode',
        allRejectedExec && rejectedBatch && rejectedMgr && rejectedStandardEnqueue
      );
    }

    // -------------------------------------------------------------------------
    // 7. Cleanup error propagation
    // -------------------------------------------------------------------------
    console.log('\n--- 7. Deterministic Cleanup Error Propagation ---');
    {
      const failingCleanupClient: any = {
        from: (table: string) => ({
          delete: () => ({
            eq: async () => ({ error: { message: `Forced delete failure on ${table}` } }),
          }),
        }),
        auth: {
          admin: {
            deleteUser: async () => ({ error: { message: 'Forced auth admin failure' } }),
          },
        },
      };

      const cleanupRes = await cleanupSyntheticTestResources({
        client: failingCleanupClient,
        deliveryLogIds: ['log-c-1'],
        notificationIds: ['notif-c-1'],
        relationshipIds: ['rel-c-1'],
        doseIds: ['dose-c-1'],
        userIds: ['user-c-1'],
      });

      assert(
        'cleanupSyntheticTestResources propagates every DB/Auth deletion error attributed by [RESOURCE: ...]',
        cleanupRes.success === false &&
          cleanupRes.errors.some(e => e.includes('[RESOURCE: overdue_alert_dispatches]')) &&
          cleanupRes.errors.some(e => e.includes('[RESOURCE: delivery_log]')) &&
          cleanupRes.errors.some(e => e.includes('[RESOURCE: notification]')) &&
          cleanupRes.errors.some(e => e.includes('[RESOURCE: auth_user]'))
      );
    }
  } finally {
    const violations = deactivateRealProviderTripwire();
    assert(
      'Real external provider tripwire recorded ZERO unauthorized invocations across offline outbox suite',
      violations.length === 0,
      JSON.stringify(violations)
    );
  }

  console.log('\n========================================================================');
  console.log(' OFFLINE OUTBOX SUITE RESULTS (MOCK DB + MOCK PROVIDERS):');
  console.log(` PASSED: ${passed}`);
  console.log(` FAILED: ${failed}`);
  console.log('========================================================================\n');

  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

runOfflineOutboxSuite().catch(err => {
  console.error('Fatal offline outbox suite error:', err);
  process.exit(1);
});

