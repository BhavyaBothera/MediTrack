import fs from 'fs';
import path from 'path';
import http from 'http';
import express from 'express';
import nodemailer from 'nodemailer';
import { assertSafeExecutionEnvironment, validateAndExtractSupabaseUrl } from '../utils/environmentGuard';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { NotificationManager } from '../notifications/notificationManager';
import { InAppProvider } from '../notifications/inAppProvider';
import { EmailProvider } from '../notifications/emailProvider';
import { SMSProvider } from '../notifications/smsProvider';
import { WhatsAppProvider } from '../notifications/whatsappProvider';
import { PushProvider } from '../notifications/pushProvider';
import { NotificationProvider } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  buildTrustedSyntheticOutboxFlags,
  cleanupSyntheticTestResources,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
  verifyTrustedSyntheticOutboxMetadata,
} from '../notifications/syntheticTestBoundary';
import { MedicationScheduler } from '../schedulers/medicationScheduler';
import { DoseService } from '../services/doseService';
import { ScheduleService } from '../services/scheduleService';
import { InventoryService } from '../services/inventoryService';
import { notificationController } from '../controllers/notificationController';
import { caretakerController } from '../controllers/caretakerController';
import { doseController } from '../controllers/doseController';
import { inventoryController } from '../controllers/inventoryController';
import { createMockSupabaseClient } from './helpers/mockSupabaseClient';

assertSafeExecutionEnvironment('Notification Isolation & Trust Boundary Audit');

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function httpJsonRequest(
  baseUrl: string,
  method: string,
  routePath: string,
  body: Record<string, any>
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(`${baseUrl}${routePath}`);
    const payloadStr = JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr),
        },
      },
      res => {
        let data = '';
        res.on('data', chunk => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, body: JSON.parse(data || '{}') });
          } catch {
            resolve({ status: res.statusCode || 0, body: data });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payloadStr);
    req.end();
  });
}

async function runNotificationIsolationAudit() {
  console.log('========================================================================');
  console.log(' MEDITRACK – NOTIFICATION TEST ISOLATION & TRUST BOUNDARY AUDIT');
  console.log('========================================================================\n');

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

  activateRealProviderTripwire('test-notification-isolation');

  try {
    const testCap = createTrustedSyntheticCapability('test-notification-isolation');

    // =======================================================================
    // SECTION 1: REAL PROVIDER TRIPWIRE & SANDBOX TRANSPORT GUARANTEES
    // =======================================================================
    console.log('--- SECTION 1: Real External Provider Tripwires & Sandbox Transport ---');

    // 1.1 Real EmailProvider, SMSProvider, WhatsAppProvider, PushProvider blocked by tripwire
    const liveProviders: NotificationProvider[] = [
      new EmailProvider(),
      new SMSProvider(),
      new WhatsAppProvider(),
      new PushProvider(),
    ];

    for (const lp of liveProviders) {
      let tripwireCaught = false;
      try {
        await lp.send({
          notificationId: 'n-tripwire',
          recipientId: 'u-tripwire',
          patientId: 'u-tripwire',
          type: 'initial_reminder',
          title: 'Tripwire check',
          message: 'Must never invoke real external provider',
          severity: 'info',
          recipientAddress: lp.channelName === 'email' ? 'patient@example.com' : '+15550199',
          metadata: { pushSubscription: { endpoint: 'https://push.example/sub' } },
        });
      } catch (err: any) {
        tripwireCaught = err.message.includes('[REAL PROVIDER TRIPWIRE VIOLATION]');
      }
      assert(
        `Tripwire blocks direct live ${lp.channelName} provider .send() during test execution`,
        tripwireCaught
      );
    }

    // Clear recorded tripwire entries after deliberately probing the tripwire itself
    deactivateRealProviderTripwire();
    activateRealProviderTripwire('test-notification-isolation');

    // 1.2 NotificationManager with requireMockOrSandboxExternalProviders=true rejects live providers
    {
      const mixedProviders = new Map<string, NotificationProvider>([
        ['in_app', new InAppProvider(createMockSupabaseClient())],
        ['email', new EmailProvider()],
      ]);
      let rejectedLiveMgr = false;
      try {
        new NotificationManager(
          createMockSupabaseClient(),
          new NotificationOutbox('iso-w', createMockSupabaseClient(), { forbidLiveExternalProviders: true }),
          mixedProviders,
          { requireMockOrSandboxExternalProviders: true }
        );
      } catch (err: any) {
        rejectedLiveMgr = err.message.includes('[TEST ISOLATION VIOLATION]');
      }
      assert(
        'Isolated NotificationManager rejects registration of live EmailProvider',
        rejectedLiveMgr
      );
    }

    // 1.3 NotificationOutbox with forbidLiveExternalProviders=true refuses live providers on executeJob & processPending
    {
      const mockClient = createMockSupabaseClient({
        logs: [
          {
            id: 'log-iso-1',
            notification_id: 'n-iso-1',
            channel: 'email',
            status: 'pending',
            provider_response: { outbox_state: 'queued', idempotency_key: 'iso-k1', isSynthetic: false },
          },
        ],
        notifications: [{ id: 'n-iso-1', status: 'queued' }],
      });
      const guardedOutbox = new NotificationOutbox('guarded-worker', mockClient, {
        forbidLiveExternalProviders: true,
      });

      let rejectedExec = false;
      try {
        await guardedOutbox.executeJob(
          {
            id: 'log-iso-1',
            notification_id: 'n-iso-1',
            channel: 'email',
            status: 'pending',
            provider_response: { outbox_state: 'processing', idempotency_key: 'iso-k1' },
          },
          new EmailProvider()
        );
      } catch (err: any) {
        rejectedExec = err.message.includes('[TEST ISOLATION VIOLATION]');
      }
      assert('Test-isolated NotificationOutbox.executeJob refuses live EmailProvider', rejectedExec);

      let rejectedBatch = false;
      try {
        await guardedOutbox.processPending(new Map([['email', new SMSProvider()]]));
      } catch (err: any) {
        rejectedBatch = err.message.includes('[TEST ISOLATION VIOLATION]');
      }
      assert('Test-isolated NotificationOutbox.processPending refuses live external provider map', rejectedBatch);
    }

    // 1.4 Dedicated sandbox test transport on EmailProvider sends via nodemailer jsonTransport with zero network I/O
    {
      const jsonTransport = nodemailer.createTransport({ jsonTransport: true });
      const sandboxEmailProvider = new EmailProvider({ testTransport: jsonTransport, isSandbox: true });
      const sandboxRes = await sandboxEmailProvider.send({
        notificationId: 'n-sandbox-1',
        recipientId: 'u-sandbox-1',
        patientId: 'u-sandbox-1',
        type: 'initial_reminder',
        title: 'Sandbox Transport Check',
        message: 'Verify nodemailer test transport renders envelope locally.',
        severity: 'info',
        recipientAddress: 'sandbox_sink@synthetic.invalid',
      });
      assert(
        'EmailProvider explicit jsonTransport sandbox dispatches locally without live SMTP',
        sandboxEmailProvider.isMockOrSandbox === true &&
          sandboxRes.success === true &&
          sandboxRes.isTestMode === true &&
          typeof sandboxRes.providerResponse?.message === 'string' &&
          sandboxRes.providerResponse.message.includes('Sandbox Transport Check')
      );
    }

    // 1.5 Static audit regression check on test scripts for real-provider hygiene
    {
      const stripComments = (src: string) =>
        src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

      const outboxScriptSrc = stripComments(
        fs.readFileSync(path.resolve(__dirname, 'test-notification-outbox.ts'), 'utf-8')
      );
      const outboxOfflineScriptSrc = stripComments(
        fs.readFileSync(path.resolve(__dirname, 'test-outbox-offline.ts'), 'utf-8')
      );
      const schedScriptSrc = stripComments(
        fs.readFileSync(path.resolve(__dirname, 'test-scheduler.ts'), 'utf-8')
      );
      const schedOfflineScriptSrc = stripComments(
        fs.readFileSync(path.resolve(__dirname, 'test-scheduler-offline.ts'), 'utf-8')
      );
      const usesDangerousDemoQuery =
        schedScriptSrc.includes('meditrack.local') ||
        outboxScriptSrc.includes('meditrack.local') ||
        outboxOfflineScriptSrc.includes('meditrack.local') ||
        schedOfflineScriptSrc.includes('meditrack.local');
      const usesUnisolatedManagerInOutbox =
        outboxScriptSrc.includes('notificationManager.notifyUser(') ||
        outboxScriptSrc.includes("notificationManager.getProvider('email')") ||
        outboxOfflineScriptSrc.includes('notificationManager.notifyUser(') ||
        outboxOfflineScriptSrc.includes("notificationManager.getProvider('email')");
      const usesGlobalSchedulerInTest =
        schedScriptSrc.includes('medicationScheduler.processMedicationChecks') ||
        schedOfflineScriptSrc.includes('medicationScheduler.processMedicationChecks');

      assert(
        'Static test audit confirms outbox and scheduler suites (live + offline) never invoke live notificationManager or demo accounts',
        !usesDangerousDemoQuery && !usesUnisolatedManagerInOutbox && !usesGlobalSchedulerInTest,
        JSON.stringify({ usesDangerousDemoQuery, usesUnisolatedManagerInOutbox, usesGlobalSchedulerInTest })
      );
    }

    // =======================================================================
    // SECTION 2: PUBLIC API & TRUST BOUNDARY PROTECTION
    // =======================================================================
    console.log('\n--- SECTION 2: Untrusted API Rejection & Synthetic Metadata Trust Boundary ---');

    // 2.1 Ephemeral HTTP Express server testing real controller rejection of synthetic-control fields
    {
      const app = express();
      app.use(express.json());
      // Stub authenticated operator for isolated controller boundary check
      app.use((req: any, _res, next) => {
        req.user = {
          id: 'api-test-user-001',
          email: 'api-user@example.com',
          profile: { full_name: 'API Patient' },
        };
        next();
      });
      app.post('/api/notifications/test-trigger', (req, res) => notificationController.testTrigger(req as any, res));
      app.put('/api/notifications/preferences', (req, res) => notificationController.updatePreferences(req as any, res));
      app.post('/api/caretakers/invite', (req, res) => caretakerController.inviteCaretaker(req as any, res));
      app.post('/api/doses/:id/take', (req, res) => doseController.markAsTaken(req as any, res));
      app.post('/api/inventory/refill', (req, res) => inventoryController.refillStock(req as any, res));

      const server = app.listen(0);
      try {
        const addr = server.address() as any;
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const probes = [
          { method: 'POST', path: '/api/notifications/test-trigger', body: { type: 'initial_reminder', isSynthetic: true } },
          { method: 'POST', path: '/api/notifications/test-trigger', body: { type: 'initial_reminder', isTestMode: true } },
          { method: 'POST', path: '/api/notifications/test-trigger', body: { type: 'initial_reminder', metadata: { isSynthetic: true } } },
          { method: 'PUT', path: '/api/notifications/preferences', body: { email_enabled: true, isSynthetic: true } },
          { method: 'POST', path: '/api/caretakers/invite', body: { inviteEmail: 'c@example.com', permissionLevel: 'primary', isTestMode: true } },
          { method: 'POST', path: '/api/doses/00000000-0000-0000-0000-000000000001/take', body: { notes: 'taken', syntheticFixture: true } },
          { method: 'POST', path: '/api/inventory/refill', body: { medicineId: 'med-1', quantity: 5, isSynthetic: true } },
        ];

        for (const p of probes) {
          const resp = await httpJsonRequest(baseUrl, p.method, p.path, p.body);
          assert(
            `HTTP ${p.method} ${p.path} rejects synthetic-control payload with 400`,
            resp.status === 400 && Boolean(resp.body?.error?.includes('UNTRUSTED SYNTHETIC CONTROL REJECTION')),
            `Got status=${resp.status}, body=${JSON.stringify(resp.body)}`
          );
        }
      } finally {
        server.close();
      }
    }

    // 2.2 Public notifyUser() ignores spoofed synthetic fields even if coerced dynamically; ordinary alerts reach provider
    {
      const prevAuth = process.env.TEST_EXECUTION_AUTHORIZED;
      try {
        process.env.TEST_EXECUTION_AUTHORIZED = 'true';

        const normalTypes = [
          'initial_reminder',
          'follow_up_reminder',
          'caretaker_overdue_alert',
          'caretaker_late_confirmation',
          'low_stock_alert',
          'refill_reminder',
        ] as const;

        const mockClient = createMockSupabaseClient({
          profiles: [
            {
              id: 'patient-real-01',
              email: 'real_patient@example.test',
              phone: '+15550101',
              full_name: 'SYNTHETIC_TEST Spoofed Name',
              timezone: 'Asia/Kolkata',
            },
          ],
          preferences: [{ user_id: 'patient-real-01', in_app_enabled: true, email_enabled: true }],
        });

        const mockEmail = createSafeMockExternalProvider('email', { configured: true, isTestModeResult: false });
        const providersMap = new Map<string, NotificationProvider>([
          ['in_app', new InAppProvider(mockClient)],
          ['email', mockEmail],
          ['whatsapp', createSafeMockExternalProvider('whatsapp')],
          ['sms', createSafeMockExternalProvider('sms')],
          ['push', createSafeMockExternalProvider('push')],
        ]);

        const outbox = new NotificationOutbox('norm-worker', mockClient, { forbidLiveExternalProviders: true });
        const mgr = new NotificationManager(mockClient, outbox, providersMap, {
          requireMockOrSandboxExternalProviders: true,
        });

        for (const nType of normalTypes) {
          mockEmail.reset();
          const res = await (mgr.notifyUser as any)({
            recipientId: 'patient-real-01',
            patientId: 'patient-real-01',
            doseId: `dose-${nType}`,
            type: nType,
            title: `[TEST ONLY - SPOOFED] Alert ${nType}`,
            message: 'Real alert body',
            severity: nType === 'caretaker_overdue_alert' ? 'critical' : 'warning',
            channelsOverride: ['email'],
            // Untrusted spoof attempts:
            isSynthetic: true,
            isTestMode: true,
            metadata: { isSynthetic: true, isTestMode: true, syntheticFixture: true },
          });

          const dbNotif = mockClient._store.notifications.find(n => n.id === res.notificationId);
          const dbLog = mockClient._store.notification_delivery_logs.find(
            l => l.notification_id === res.notificationId
          );

          assert(
            `Ordinary "${nType}" follows provider delivery path even with spoofed fields & TEST_EXECUTION_AUTHORIZED=true`,
            mockEmail.sentPayloads.length === 1 &&
              dbLog?.status === 'delivered' &&
              dbLog?.provider_response?.isSynthetic === false &&
              dbNotif?.status === 'delivered',
            JSON.stringify({ sent: mockEmail.sentPayloads.length, logStatus: dbLog?.status, notifStatus: dbNotif?.status })
          );
        }
      } finally {
        restoreEnv('TEST_EXECUTION_AUTHORIZED', prevAuth);
      }
    }

    // 2.3 Trusted capability & HMAC verification boundaries
    {
      // Plain JSON fake capability fails notifySyntheticTest & enqueueSyntheticTest
      const mockClient = createMockSupabaseClient({
        profiles: [{ id: 'p-cap', email: 'p@synthetic.invalid', timezone: 'Asia/Kolkata' }],
        preferences: [{ user_id: 'p-cap', email_enabled: true }],
      });
      const mockEmail = createSafeMockExternalProvider('email');
      const providersMap = new Map<string, NotificationProvider>([
        ['in_app', new InAppProvider(mockClient)],
        ['email', mockEmail],
      ]);
      const outbox = new NotificationOutbox('cap-worker', mockClient, { forbidLiveExternalProviders: true });
      const mgr = new NotificationManager(mockClient, outbox, providersMap, {
        requireMockOrSandboxExternalProviders: true,
      });

      const forgedCapability: any = { suiteName: 'forged', issuedAt: new Date().toISOString() };
      let mgrRejectedForged = false;
      try {
        await mgr.notifySyntheticTest(
          {
            recipientId: 'p-cap',
            patientId: 'p-cap',
            type: 'initial_reminder',
            title: 'Forged check',
            message: 'Should fail',
          },
          forgedCapability
        );
      } catch (err: any) {
        mgrRejectedForged = err.message.includes('[SECURITY REJECTION]');
      }
      assert('notifySyntheticTest strictly rejects forged plain-object capability', mgrRejectedForged);

      let outboxRejectedForged = false;
      try {
        await outbox.enqueueSyntheticTest(
          {
            notificationId: 'n-forged',
            channel: 'email',
            recipientId: 'p-cap',
            patientId: 'p-cap',
            type: 'initial_reminder',
            title: 'Forged check',
            message: 'Should fail',
            severity: 'info',
            idempotencyKey: 'forged-key',
          },
          forgedCapability
        );
      } catch (err: any) {
        outboxRejectedForged = err.message.includes('[SECURITY REJECTION]');
      }
      assert('enqueueSyntheticTest strictly rejects forged plain-object capability', outboxRejectedForged);

      // Creating synthetic capability in NODE_ENV=production fails closed
      const prevEnv = process.env.NODE_ENV;
      let prodRejectedCap = false;
      try {
        process.env.NODE_ENV = 'production';
        createTrustedSyntheticCapability('prod-attempt');
      } catch (err: any) {
        prodRejectedCap = err.message.includes('[CRITICAL SECURITY REJECTION]');
      } finally {
        restoreEnv('NODE_ENV', prevEnv);
      }
      assert('createTrustedSyntheticCapability is unconditionally blocked in NODE_ENV=production', prodRejectedCap);

      // Tampered HMAC in DB metadata cannot suppress real notification delivery
      const tamperedMockClient = createMockSupabaseClient({
        logs: [
          {
            id: 'log-tampered-1',
            notification_id: 'n-tampered-1',
            channel: 'email',
            status: 'pending',
            provider_response: {
              outbox_state: 'processing',
              idempotency_key: 'k-tampered',
              worker_id: 'cap-worker',
              claim_token: 'ct-tampered',
              isSynthetic: true,
              isTestMode: true,
              synthetic_source: 'internal_test_capability',
              synthetic_hmac: 'deadbeef000011112222333344445555',
            },
          },
        ],
        notifications: [{ id: 'n-tampered-1', status: 'queued' }],
      });
      const tamperedOutbox = new NotificationOutbox('cap-worker', tamperedMockClient, {
        forbidLiveExternalProviders: true,
      });
      const tamperedMockProvider = createSafeMockExternalProvider('email');
      const resTampered = await tamperedOutbox.executeJob(
        {
          id: 'log-tampered-1',
          notification_id: 'n-tampered-1',
          channel: 'email',
          recipient_address: 'patient@clinic.org',
          status: 'pending',
          provider_response: tamperedMockClient._store.notification_delivery_logs[0].provider_response,
          notification: { id: 'n-tampered-1', title: 'Alert' },
        },
        tamperedMockProvider
      );
      assert(
        'Tampered synthetic metadata with invalid HMAC does NOT suppress provider delivery',
        tamperedMockProvider.sentPayloads.length === 1 && resTampered.isTestMode === false
      );

      // Missing stable HMAC secret fails closed (no ephemeral key fallback)
      const signedBeforeSecretRemoval = buildTrustedSyntheticOutboxFlags('k-tampered', 'n-tampered-1', testCap);
      const prevHmac1 = process.env.SYNTHETIC_TEST_HMAC_SECRET;
      const prevHmac2 = process.env.SUPABASE_SECRET_KEY;
      const prevHmac3 = process.env.SUPABASE_SERVICE_ROLE_KEY;
      try {
        delete process.env.SYNTHETIC_TEST_HMAC_SECRET;
        delete process.env.SUPABASE_SECRET_KEY;
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;

        let capBlocked = false;
        try {
          createTrustedSyntheticCapability('no-secret');
        } catch (e: any) {
          capBlocked = e.message.includes('[CONFIGURATION ERROR]');
        }

        let flagsBlocked = false;
        try {
          buildTrustedSyntheticOutboxFlags('k-no-secret', 'n-no-secret', testCap);
        } catch (e: any) {
          flagsBlocked = e.message.includes('[CONFIGURATION ERROR]');
        }

        const verifyRejected =
          verifyTrustedSyntheticOutboxMetadata(
            { ...signedBeforeSecretRemoval, idempotency_key: 'k-tampered' },
            'n-tampered-1'
          ) === false;

        assert(
          'Missing stable HMAC secret fails closed without ephemeral key fallback',
          capBlocked && flagsBlocked && verifyRejected
        );
      } finally {
        restoreEnv('SYNTHETIC_TEST_HMAC_SECRET', prevHmac1);
        restoreEnv('SUPABASE_SECRET_KEY', prevHmac2);
        restoreEnv('SUPABASE_SERVICE_ROLE_KEY', prevHmac3);
      }
    }

    // 2.4 Full synthetic lifecycle survival: enqueueSyntheticTest -> claimBatch -> retry -> recover -> executeJob
    {
      const pastIso = new Date(Date.now() - 300000).toISOString();
      const mockClient = createMockSupabaseClient({
        notifications: [{ id: 'n-life-1', status: 'queued' }],
      });
      const mockEmail = createSafeMockExternalProvider('email');
      const worker1 = new NotificationOutbox('life-worker-1', mockClient, { forbidLiveExternalProviders: true });

      const idempKey = NotificationOutbox.generateIdempotencyKey('initial_reminder', 'u-life', 'd-life', 'email');
      const enqueued = await worker1.enqueueSyntheticTest(
        {
          notificationId: 'n-life-1',
          channel: 'email',
          recipientId: 'u-life',
          patientId: 'u-life',
          type: 'initial_reminder',
          title: 'Synthetic Lifecycle',
          message: 'Test',
          severity: 'info',
          recipientAddress: 'synthetic_life@synthetic.invalid',
          idempotencyKey: idempKey,
          maxAttempts: 3,
        },
        testCap
      );

      // Claim batch
      const claimed = await worker1.claimBatch(10);
      assert(
        'Lifecycle Step 1: claimBatch preserves verified synthetic flags and HMAC',
        claimed.length === 1 && claimed[0].provider_response?.isSynthetic === true
      );

      // Simulate retry via handleJobFailure
      await (worker1 as any).handleJobFailure(
        claimed[0],
        claimed[0].provider_response,
        1,
        3,
        'Simulated timeout'
      );
      const afterRetry = mockClient._store.notification_delivery_logs.find(l => l.id === enqueued.outboxId);
      assert(
        'Lifecycle Step 2: Retry retains synthetic classification & HMAC',
        afterRetry?.provider_response?.outbox_state === 'retry_scheduled' &&
          afterRetry?.provider_response?.isSynthetic === true &&
          typeof afterRetry?.provider_response?.synthetic_hmac === 'string'
      );

      // Simulate stall during second attempt and recover via worker2
      afterRetry.provider_response.outbox_state = 'processing';
      afterRetry.provider_response.processing_started_at = pastIso;
      const worker2 = new NotificationOutbox('life-worker-2', mockClient, { forbidLiveExternalProviders: true });
      const recCount = await worker2.recoverCrashedJobs(120000);
      const afterRec = mockClient._store.notification_delivery_logs.find(l => l.id === enqueued.outboxId);
      assert(
        'Lifecycle Step 3: Crash recovery preserves verified synthetic metadata',
        recCount === 1 &&
          afterRec?.provider_response?.outbox_state === 'retry_scheduled' &&
          afterRec?.provider_response?.isSynthetic === true
      );

      // Claim after recovery and execute
      const finalClaims = await worker2.claimBatch(10);
      mockEmail.reset();
      const execRes = await worker2.executeJob(finalClaims[0], mockEmail);
      const finalNotif = mockClient._store.notifications.find(n => n.id === 'n-life-1');
      assert(
        'Lifecycle Step 4: Final execution suppresses provider.send(), logs simulated_test_mode, and sets parent status "sent"',
        execRes.success === true &&
          execRes.isTestMode === true &&
          mockEmail.sentPayloads.length === 0 &&
          finalNotif?.status === 'sent'
      );
    }

    // =======================================================================
    // SECTION 3: LOCAL END-TO-END SCHEDULER + DOSE ISOLATION (MOCK DB & MOCK PROVIDERS)
    // =======================================================================
    console.log('\n--- SECTION 3: Local Scheduler & Dose Service Isolation Verification ---');
    {
      const patientId = 'sched-synth-patient-01';
      const caretakerId = 'sched-synth-caretaker-01';
      const today = new Date().toISOString().split('T')[0];

      const mockClient = createMockSupabaseClient({
        profiles: [
          { id: patientId, email: 'sched_p@synthetic.invalid', full_name: 'Synth Patient', role: 'patient', timezone: 'Asia/Kolkata' },
          { id: caretakerId, email: 'sched_c@synthetic.invalid', full_name: 'Synth Caretaker', role: 'caretaker', timezone: 'Asia/Kolkata' },
        ],
        preferences: [
          { user_id: patientId, in_app_enabled: true, email_enabled: true },
          { user_id: caretakerId, in_app_enabled: true, email_enabled: true, whatsapp_enabled: true, sms_enabled: true },
        ],
        patient_caretaker_relationships: [
          { id: 'rel-sched-1', patient_id: patientId, caretaker_id: caretakerId, status: 'accepted' },
        ],
        caretaker_permissions: [
          {
            relationship_id: 'rel-sched-1',
            can_receive_overdue_alerts: true,
            can_receive_stock_alerts: true,
            notification_channels: ['in_app', 'email'],
          },
        ],
        medicines: [
          { id: 'med-sched-1', patient_id: patientId, name: 'SynthMed', prescribed_dosage: '10mg', units_per_intake: 1, food_timing: 'after_food', status: 'active' },
        ],
        medication_schedules: [
          { id: 'sched-row-1', medicine_id: 'med-sched-1', patient_id: patientId, scheduled_time: '09:00:00', dose_quantity: 1, grace_period_minutes: 30, is_active: true },
        ],
        medicine_inventory: [
          { id: 'inv-sched-1', medicine_id: 'med-sched-1', patient_id: patientId, current_stock: 20, low_stock_threshold: 5, unit_name: 'capsules', low_stock_alert_sent: false },
        ],
        scheduled_doses: [
          // Due initial reminder + due follow-up + expired overdue dose
          {
            id: 'dose-due-1',
            schedule_id: 'sched-row-1',
            medicine_id: 'med-sched-1',
            patient_id: patientId,
            scheduled_date: today,
            scheduled_time: '09:00:00',
            scheduled_timestamp: new Date(Date.now() - 2 * 60000).toISOString(),
            grace_period_expires_at: new Date(Date.now() + 28 * 60000).toISOString(),
            dose_quantity: 1,
            status: 'pending',
            initial_reminder_sent: false,
            follow_up_reminder_sent: false,
          },
          {
            id: 'dose-overdue-1',
            schedule_id: 'sched-row-1',
            medicine_id: 'med-sched-1',
            patient_id: patientId,
            scheduled_date: '2026-01-03',
            scheduled_time: '09:00:00',
            scheduled_timestamp: new Date(Date.now() - 40 * 60000).toISOString(),
            grace_period_expires_at: new Date(Date.now() - 5 * 60000).toISOString(),
            dose_quantity: 1,
            status: 'pending',
            initial_reminder_sent: true,
            follow_up_reminder_sent: true,
            caretaker_alert_sent: false,
          },
        ],
      });

      const mockEmail = createSafeMockExternalProvider('email');
      const providers = new Map<string, NotificationProvider>([
        ['in_app', new InAppProvider(mockClient)],
        ['email', mockEmail],
        ['whatsapp', createSafeMockExternalProvider('whatsapp')],
        ['sms', createSafeMockExternalProvider('sms')],
        ['push', createSafeMockExternalProvider('push')],
      ]);
      const isoOutbox = new NotificationOutbox('local-sched-outbox', mockClient, { forbidLiveExternalProviders: true });
      const isoNotifier = new NotificationManager(mockClient, isoOutbox, providers, {
        requireMockOrSandboxExternalProviders: true,
      });
      const isoSchedService = new ScheduleService(mockClient);
      const isoInvService = new InventoryService({
        client: mockClient,
        notificationManager: isoNotifier,
        syntheticCapability: testCap,
      });
      const isoDoseService = new DoseService({
        client: mockClient,
        inventoryService: isoInvService,
        scheduleService: isoSchedService,
        notificationManager: isoNotifier,
        syntheticCapability: testCap,
      });
      const isoScheduler = new MedicationScheduler({
        client: mockClient,
        scheduleService: isoSchedService,
        notificationManager: isoNotifier,
        notificationOutbox: isoOutbox,
      });

      await isoScheduler.processMedicationChecks({
        patientIds: [patientId],
        syntheticCapability: testCap,
      });

      // Confirm overdue dose late
      await isoDoseService.markAsTaken('dose-overdue-1', patientId, 'Confirmed late in isolated audit');

      const overdueDoseAfter = mockClient._store.scheduled_doses.find(d => d.id === 'dose-overdue-1');
      const invAfter = mockClient._store.medicine_inventory.find(i => i.id === 'inv-sched-1');
      const externalLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel !== 'in_app');
      const allSimMode = externalLogs.length > 0 && externalLogs.every(l => l.status === 'simulated_test_mode');

      assert(
        'Local Scheduler + DoseService cycle processes reminders, caretaker alert & late confirmation with 0 external sends',
        mockEmail.sentPayloads.length === 0 &&
          allSimMode &&
          overdueDoseAfter?.status === 'taken' &&
          invAfter?.current_stock === 19,
        JSON.stringify({
          mockEmailSends: mockEmail.sentPayloads.length,
          externalLogsCount: externalLogs.length,
          allSimMode,
          doseStatus: overdueDoseAfter?.status,
          stock: invAfter?.current_stock,
        })
      );

      // Verify cleanup helper cleans all mock store entities cleanly
      const cleanupRes = await cleanupSyntheticTestResources({
        client: mockClient,
        userIds: [patientId, caretakerId],
        relationshipIds: ['rel-sched-1'],
      });
      assert(
        'Shared cleanup helper removes all scheduler/dose/notification fixtures with zero errors',
        cleanupRes.success &&
          mockClient._store.notifications.length === 0 &&
          mockClient._store.scheduled_doses.length === 0 &&
          mockClient._store.medicines.length === 0 &&
          mockClient._store.profiles.length === 0
      );
    }
  } finally {
    const violations = deactivateRealProviderTripwire();
    assert(
      'Real external provider tripwire recorded ZERO unauthorized invocations across entire isolation audit',
      violations.length === 0,
      JSON.stringify(violations)
    );
  }

  console.log('\n========================================================================');
  console.log(' NOTIFICATION TEST ISOLATION & TRUST BOUNDARY RESULTS:');
  console.log(` PASSED: ${passed}`);
  console.log(` FAILED: ${failed}`);
  console.log('========================================================================');

  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

runNotificationIsolationAudit().catch(err => {
  console.error('Fatal notification isolation audit error:', err);
  process.exit(1);
});
