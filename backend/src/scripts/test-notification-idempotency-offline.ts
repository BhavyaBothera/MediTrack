import path from 'path';
import dotenv from 'dotenv';
import { NotificationManager } from '../notifications/notificationManager';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { InAppProvider } from '../notifications/inAppProvider';
import { MedicationScheduler } from '../schedulers/medicationScheduler';
import { ScheduleService } from '../services/scheduleService';
import { NotificationProvider, NotificationPayload, DeliveryResult } from '../notifications/provider.interface';
import {
  activateRealProviderTripwire,
  cleanupSyntheticTestResources,
  createSafeMockExternalProvider,
  createTrustedSyntheticCapability,
  deactivateRealProviderTripwire,
} from '../notifications/syntheticTestBoundary';
import { createMockSupabaseClient } from './helpers/mockSupabaseClient';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

class ControllableMockInAppProvider implements NotificationProvider {
  channelName = 'in_app' as const;
  readonly isMockOrSandbox = true;
  public calls = 0;
  public shouldFail = false;
  public onBeforeSend?: () => Promise<void>;
  private client: any;

  constructor(client: any) {
    this.client = client;
  }

  isConfigured(): boolean {
    return true;
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    this.calls++;
    if (this.onBeforeSend) {
      await this.onBeforeSend();
    }
    if (this.shouldFail) {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: false,
        error: `Simulated in-app delivery failure (attempt ${this.calls})`,
      };
    }
    const { error } = await this.client
      .from('notifications')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', payload.notificationId);

    if (error) {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: false,
        error: error.message,
      };
    }

    return {
      channel: 'in_app',
      success: true,
      isTestMode: false,
      recipientAddress: payload.recipientId,
      providerResponse: { recorded: true },
    };
  }
}

class ControllableMockEmailProvider implements NotificationProvider {
  channelName = 'email' as const;
  readonly isMockOrSandbox = true;
  public calls = 0;
  public shouldFail = false;
  public onBeforeSend?: () => Promise<void>;

  isConfigured(): boolean {
    return true;
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    this.calls++;
    if (this.onBeforeSend) {
      await this.onBeforeSend();
    }
    if (this.shouldFail) {
      throw new Error(`Simulated email outage (attempt ${this.calls})`);
    }
    return {
      channel: 'email',
      success: true,
      isTestMode: false,
      recipientAddress: payload.recipientAddress,
      providerResponse: { messageId: `mock-email-${this.calls}` },
    };
  }
}

function seedNotificationConcurrencyFixture(doseId: string, patientId = 'idemp-pat-1') {
  const pastScheduled = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  const expiredGrace = new Date(Date.now() - 5 * 60 * 1000).toISOString();

  return createMockSupabaseClient({
    profiles: [
      {
        id: patientId,
        email: `${patientId}@synthetic.invalid`,
        full_name: 'Idempotency Test Patient',
        role: 'patient',
        timezone: 'Asia/Kolkata',
      },
      {
        id: 'idemp-ct-1',
        email: 'ct@synthetic.invalid',
        full_name: 'Idempotency Test Caretaker',
        role: 'caretaker',
        timezone: 'Asia/Kolkata',
      },
    ],
    preferences: [
      { user_id: patientId, in_app_enabled: true, email_enabled: true },
      { user_id: 'idemp-ct-1', in_app_enabled: true, email_enabled: true },
    ],
    medicines: [
      {
        id: 'med-idemp-1',
        patient_id: patientId,
        name: 'Atorvastatin 10mg',
        prescribed_dosage: '10mg',
        units_per_intake: 1,
        food_timing: 'after_food',
        status: 'active',
      },
    ],
    medication_schedules: [
      {
        id: 'sched-idemp-1',
        medicine_id: 'med-idemp-1',
        patient_id: patientId,
        scheduled_time: '08:00:00',
        dose_quantity: 1,
        grace_period_minutes: 30,
        is_active: true,
      },
    ],
    scheduled_doses: [
      {
        id: doseId,
        schedule_id: 'sched-idemp-1',
        medicine_id: 'med-idemp-1',
        patient_id: patientId,
        scheduled_date: '2026-01-15',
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
      },
    ],
  });
}

async function runOfflineNotificationIdempotencySuite() {
  console.log('========================================================================');
  console.log(' MEDITRACK – OFFLINE NOTIFICATION & IN-APP IDEMPOTENCY CONCURRENCY SUITE');
  console.log(' [OFFLINE MODE: MockSupabaseClient + Safe Mock Providers]');
  console.log('========================================================================\n');

  activateRealProviderTripwire('test-notification-idempotency-offline');
  const testCap = createTrustedSyntheticCapability('test-notification-idempotency-offline');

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

  try {
    // -------------------------------------------------------------------------
    // SCENARIO A: Concurrent workers attempting to create the same logical notification
    // -------------------------------------------------------------------------
    console.log('--- Scenario A: Concurrent Notification Creation Idempotency (No Overwrite) ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-scen-a', 'pat-a');
      const mockEmail = new ControllableMockEmailProvider();

      // Force deterministic yield inside RPC for Worker A right before returning so Worker B overlaps
      let releaseA!: () => void;
      const gateA = new Promise<void>(r => {
        releaseA = r;
      });
      let enteredCreateA!: () => void;
      const enteredA = new Promise<void>(r => {
        enteredCreateA = r;
      });

      const origRpc = mockClient.rpc.bind(mockClient);
      const clientA = {
        ...mockClient,
        rpc: async (fn: string, params: Record<string, any> = {}) => {
          const res = await origRpc(fn, params);
          if (fn === 'create_or_get_idempotent_notification') {
            enteredCreateA();
            await gateA;
          }
          return res;
        },
      };

      const buildMgr = (client: any, workerTag: string) => {
        const providers = new Map<string, NotificationProvider>([
          ['in_app', new InAppProvider(client)],
          ['email', mockEmail],
          ['whatsapp', createSafeMockExternalProvider('whatsapp')],
          ['sms', createSafeMockExternalProvider('sms')],
          ['push', createSafeMockExternalProvider('push')],
        ]);
        const outbox = new NotificationOutbox(workerTag, client, { forbidLiveExternalProviders: true });
        return new NotificationManager(client, outbox, providers, {
          requireMockOrSandboxExternalProviders: true,
        });
      };

      const mgrA = buildMgr(clientA, 'scen-a-worker-a');
      const mgrB = buildMgr(mockClient, 'scen-a-worker-b');

      const promiseA = mgrA.notifySyntheticTest(
        {
          recipientId: 'pat-a',
          patientId: 'pat-a',
          recipientRole: 'patient',
          doseId: 'dose-scen-a',
          medicineId: 'med-idemp-1',
          type: 'caretaker_overdue_alert',
          title: 'Original Worker A Overdue Title',
          message: 'Original Worker A Message',
          severity: 'critical',
        },
        testCap
      );

      await enteredA;

      const resB = await mgrB.notifySyntheticTest(
        {
          recipientId: 'pat-a',
          patientId: 'pat-a',
          recipientRole: 'patient',
          doseId: 'dose-scen-a',
          medicineId: 'med-idemp-1',
          type: 'caretaker_overdue_alert',
          title: 'Conflicting Worker B Overwrite Title',
          message: 'Conflicting Worker B Body',
          severity: 'info',
        },
        testCap
      );

      releaseA();
      const resA = await promiseA;

      const notifs = mockClient._store.notifications;
      const inAppLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'in_app');
      const emailLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'email');

      assert(
        'Scenario A: Two concurrent workers produce 1 notification row, preserve original content/recipient, and share notificationId',
        notifs.length === 1 &&
          resA.notificationId === resB.notificationId &&
          notifs[0].title === 'Original Worker A Overdue Title' &&
          notifs[0].message === 'Original Worker A Message' &&
          notifs[0].recipient_id === 'pat-a' &&
          inAppLogs.length === 1 &&
          emailLogs.length === 1 &&
          mockEmail.calls === 0,
        JSON.stringify({ notifsLen: notifs.length, resA: resA.notificationId, resB: resB.notificationId, inAppLen: inAppLogs.length, emailLen: emailLogs.length })
      );
    }

    // -------------------------------------------------------------------------
    // SCENARIO B: Worker A pauses mid-external-dispatch -> Worker B retries concurrently
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario B: Worker B Retry While Worker A Mid-External-Dispatch ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-scen-b', 'pat-b');
      const emailA = new ControllableMockEmailProvider();
      const emailB = new ControllableMockEmailProvider();

      let releaseEmailA!: () => void;
      const gateEmailA = new Promise<void>(r => {
        releaseEmailA = r;
      });
      let enteredEmailA!: () => void;
      const arrivedEmailA = new Promise<void>(r => {
        enteredEmailA = r;
      });

      emailA.onBeforeSend = async () => {
        enteredEmailA();
        await gateEmailA;
      };

      const inAppA = new ControllableMockInAppProvider(mockClient);
      const inAppB = new ControllableMockInAppProvider(mockClient);

      const mgrA = new NotificationManager(
        mockClient,
        new NotificationOutbox('scen-b-a', mockClient, { forbidLiveExternalProviders: true }),
        new Map<string, NotificationProvider>([
          ['in_app', inAppA],
          ['email', emailA],
        ]),
        { requireMockOrSandboxExternalProviders: true }
      );
      const mgrB = new NotificationManager(
        mockClient,
        new NotificationOutbox('scen-b-b', mockClient, { forbidLiveExternalProviders: true }),
        new Map<string, NotificationProvider>([
          ['in_app', inAppB],
          ['email', emailB],
        ]),
        { requireMockOrSandboxExternalProviders: true }
      );

      // Use non-synthetic notifyUser so email invokes provider.send and stalls mid-flight cleanly (via mock provider!)
      const pA = mgrA.notifyUser({
        recipientId: 'pat-b',
        patientId: 'pat-b',
        recipientRole: 'patient',
        doseId: 'dose-scen-b',
        type: 'caretaker_overdue_alert',
        title: 'Overdue Alert B',
        message: 'Patient overdue',
        severity: 'critical',
      });

      await arrivedEmailA;

      const resB = await mgrB.notifyUser({
        recipientId: 'pat-b',
        patientId: 'pat-b',
        recipientRole: 'patient',
        doseId: 'dose-scen-b',
        type: 'caretaker_overdue_alert',
        title: 'Overdue Alert B Retry',
        message: 'Retry while A active',
        severity: 'critical',
      });

      const emailResB = resB.results.find(r => r.channel === 'email');
      const notifWhileInFlight = { ...mockClient._store.notifications[0] };

      releaseEmailA();
      const resA = await pA;

      const finalNotifs = mockClient._store.notifications;
      const inAppLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'in_app');
      const emailLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'email');

      assert(
        'Scenario B: Concurrent retry while Worker A is mid-email creates 0 duplicates, never re-sends in_app/email, and does not falsely mark email delivered',
        resA.notificationId === resB.notificationId &&
          finalNotifs.length === 1 &&
          inAppLogs.length === 1 &&
          emailLogs.length === 1 &&
          inAppA.calls === 1 &&
          inAppB.calls === 0 &&
          emailA.calls === 1 &&
          emailB.calls === 0 &&
          emailResB?.success === false &&
          notifWhileInFlight.status !== 'delivered' &&
          finalNotifs[0].status === 'delivered'
      );
    }

    // -------------------------------------------------------------------------
    // SCENARIO C: Concurrent workers entering in_app delivery simultaneously
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario C: Concurrent Workers Attempting In-App Delivery ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-scen-c', 'pat-c');
      const inAppA = new ControllableMockInAppProvider(mockClient);
      const inAppB = new ControllableMockInAppProvider(mockClient);
      const inAppC = new ControllableMockInAppProvider(mockClient);
      const emailMock = new ControllableMockEmailProvider();

      let releaseInAppA!: () => void;
      const gateInAppA = new Promise<void>(r => {
        releaseInAppA = r;
      });
      let enteredInAppA!: () => void;
      const arrivedInAppA = new Promise<void>(r => {
        enteredInAppA = r;
      });

      inAppA.onBeforeSend = async () => {
        enteredInAppA();
        await gateInAppA;
      };

      const makeMgr = (inApp: NotificationProvider, tag: string) =>
        new NotificationManager(
          mockClient,
          new NotificationOutbox(tag, mockClient, { forbidLiveExternalProviders: true }),
          new Map<string, NotificationProvider>([
            ['in_app', inApp],
            ['email', emailMock],
          ]),
          { requireMockOrSandboxExternalProviders: true }
        );

      const mgrA = makeMgr(inAppA, 'scen-c-a');
      const mgrB = makeMgr(inAppB, 'scen-c-b');
      const mgrC = makeMgr(inAppC, 'scen-c-c');

      const paramsC = {
        recipientId: 'pat-c',
        patientId: 'pat-c',
        doseId: 'dose-scen-c',
        type: 'initial_reminder' as const,
        title: 'Concurrent In-App Test',
        message: 'Check in-app fencing',
        channelsOverride: ['in_app'],
      };

      const promiseA = mgrA.notifyUser(paramsC);
      await arrivedInAppA;

      // Worker B runs while Worker A holds processing lock inside InAppProvider.send
      const resB = await mgrB.notifyUser(paramsC);
      const notifDuringInApp = { ...mockClient._store.notifications[0] };
      const inAppResB = resB.results.find(r => r.channel === 'in_app');

      releaseInAppA();
      const resA = await promiseA;

      // Worker C runs after Worker A already delivered in_app
      const resC = await mgrC.notifyUser(paramsC);
      const inAppResC = resC.results.find(r => r.channel === 'in_app');

      const inAppLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'in_app');

      assert(
        'Scenario C: In-app delivery runs once total; concurrent worker sees in_progress without falsely marking delivered; post-delivery retry sees already_delivered',
        resA.notificationId === resB.notificationId &&
          resB.notificationId === resC.notificationId &&
          inAppLogs.length === 1 &&
          inAppA.calls === 1 &&
          inAppB.calls === 0 &&
          inAppC.calls === 0 &&
          inAppResB?.success === false &&
          Boolean(inAppResB?.providerResponse?.in_progress) &&
          notifDuringInApp.status === 'queued' &&
          inAppResC?.success === true &&
          Boolean(inAppResC?.providerResponse?.deduplicated) &&
          mockClient._store.notifications[0].status === 'sent'
      );
    }

    // -------------------------------------------------------------------------
    // SCENARIO D: Partial success (in_app ok, email fails) -> external retry without duplicating in_app
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario D: External Retry After In-App Already Succeeded ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-scen-d', 'pat-d');
      const inAppProv = new ControllableMockInAppProvider(mockClient);
      const emailProv = new ControllableMockEmailProvider();
      emailProv.shouldFail = true;

      const outbox = new NotificationOutbox('scen-d-outbox', mockClient, { forbidLiveExternalProviders: true });
      const notifier = new NotificationManager(
        mockClient,
        outbox,
        new Map<string, NotificationProvider>([
          ['in_app', inAppProv],
          ['email', emailProv],
        ]),
        { requireMockOrSandboxExternalProviders: true }
      );
      const scheduler = new MedicationScheduler({
        client: mockClient,
        scheduleService: new ScheduleService(mockClient),
        notificationManager: notifier,
        notificationOutbox: outbox,
        workerId: 'sched-scen-d',
      });

      // Cycle 1: in_app succeeds, email fails with retry_scheduled (uses notifyUser via direct call or scheduler!)
      // Use direct scheduler cycle with failing email by letting NotificationManager handle partial failure cleanly
      await notifier.notifyUser({
        recipientId: 'pat-d',
        patientId: 'pat-d',
        recipientRole: 'patient',
        doseId: 'dose-scen-d',
        type: 'caretaker_overdue_alert',
        title: 'Partial Delivery D',
        message: 'Overdue D',
        severity: 'critical',
      });

      // Mark dose as partial_failure owning existing dispatch row as scheduler would after cycle 1
      const notifD = mockClient._store.notifications[0];
      const emailLogAfter1 = mockClient._store.notification_delivery_logs.find(l => l.channel === 'email');
      emailLogAfter1.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();

      // Cycle 2: Heal email, re-run dispatch/recovery -> recovers same notificationId & leaves 1 in_app row (0 re-sends)
      emailProv.shouldFail = false;
      await scheduler.processMedicationChecks({ patientIds: ['pat-d'] });

      const doseD = mockClient._store.scheduled_doses.find(d => d.id === 'dose-scen-d');
      const dispD = mockClient._store.overdue_alert_dispatches.find(d => d.dose_id === 'dose-scen-d');
      const inAppLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'in_app');
      const emailLogs = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'email');

      assert(
        'Scenario D: Retry completes pending external email using recovered notificationId with 1 in_app log and 0 extra in_app sends',
        mockClient._store.notifications.length === 1 &&
          inAppLogs.length === 1 &&
          emailLogs.length === 1 &&
          inAppProv.calls === 1 &&
          emailProv.calls === 2 &&
          dispD?.notification_id === notifD.id &&
          dispD?.status === 'dispatched' &&
          doseD?.overdue_alert_state === 'completed'
      );
    }

    // -------------------------------------------------------------------------
    // SCENARIO E: Worker crash after notification creation (and mid-in_app crash) before dispatch persistence
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario E: Crash After Notification Creation & Stale Fencing ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-scen-e', 'pat-e');
      const outboxA = new NotificationOutbox('scen-e-a', mockClient, { forbidLiveExternalProviders: true });
      const outboxB = new NotificationOutbox('scen-e-b', mockClient, { forbidLiveExternalProviders: true });
      const inAppA = new ControllableMockInAppProvider(mockClient);
      const inAppB = new ControllableMockInAppProvider(mockClient);

      let releaseRpcA!: () => void;
      const gateRpcA = new Promise<void>(r => {
        releaseRpcA = r;
      });
      let enteredRpcA!: () => void;
      const arrivedRpcA = new Promise<void>(r => {
        enteredRpcA = r;
      });

      const origRpc = mockClient.rpc.bind(mockClient);
      const clientA = {
        ...mockClient,
        rpc: async (fn: string, params: Record<string, any> = {}) => {
          if (fn === 'fenced_update_overdue_dispatch') {
            enteredRpcA();
            await gateRpcA;
          }
          return origRpc(fn, params);
        },
      };

      const mgrA = new NotificationManager(
        clientA,
        outboxA,
        new Map<string, NotificationProvider>([
          ['in_app', inAppA],
          ['email', createSafeMockExternalProvider('email')],
        ]),
        { requireMockOrSandboxExternalProviders: true }
      );
      const mgrB = new NotificationManager(
        mockClient,
        outboxB,
        new Map<string, NotificationProvider>([
          ['in_app', inAppB],
          ['email', createSafeMockExternalProvider('email')],
        ]),
        { requireMockOrSandboxExternalProviders: true }
      );

      const schedA = new MedicationScheduler({
        client: clientA,
        scheduleService: new ScheduleService(clientA),
        notificationManager: mgrA,
        notificationOutbox: outboxA,
        workerId: 'crash-worker-A',
        overdueStallTimeoutMs: 100,
      });
      const schedB = new MedicationScheduler({
        client: mockClient,
        scheduleService: new ScheduleService(mockClient),
        notificationManager: mgrB,
        notificationOutbox: outboxB,
        workerId: 'recovery-worker-B',
        overdueStallTimeoutMs: 100,
      });

      const promiseA = schedA.processMedicationChecks({ patientIds: ['pat-e'], syntheticCapability: testCap });
      await arrivedRpcA;

      const doseDuringPause = mockClient._store.scheduled_doses.find(d => d.id === 'dose-scen-e');
      const tokenA = doseDuringPause.overdue_claim_token;
      doseDuringPause.overdue_processing_started_at = new Date(Date.now() - 5000).toISOString();

      await schedB.processMedicationChecks({ patientIds: ['pat-e'], syntheticCapability: testCap });
      const doseAfterB = { ...mockClient._store.scheduled_doses.find(d => d.id === 'dose-scen-e') };

      releaseRpcA();
      await promiseA;

      const finalDose = mockClient._store.scheduled_doses.find(d => d.id === 'dose-scen-e');
      const finalDisp = mockClient._store.overdue_alert_dispatches.find(d => d.dose_id === 'dose-scen-e');
      const notifsE = mockClient._store.notifications.filter(n => n.dose_id === 'dose-scen-e');
      const inAppE = mockClient._store.notification_delivery_logs.filter(l => l.channel === 'in_app');

      assert(
        'Scenario E: Crash before dispatch persistence recovers existing notificationId cleanly; Worker B state preserved; stale Worker A cannot overwrite or revert',
        doseAfterB.overdue_claim_token !== tokenA &&
          doseAfterB.overdue_alert_state === 'completed' &&
          finalDose?.overdue_claim_token === doseAfterB.overdue_claim_token &&
          finalDose?.overdue_alert_state === 'completed' &&
          finalDisp?.status === 'dispatched' &&
          notifsE.length === 1 &&
          inAppE.length === 1 &&
          inAppA.calls === 1 &&
          inAppB.calls === 0
      );
    }

    // -------------------------------------------------------------------------
    // SCENARIO F: Failed in_app delivery recovers under retry policy (backoff + dead_letter + no duplicates)
    // -------------------------------------------------------------------------
    console.log('\n--- Scenario F: In-App Retry Recovery Policy, Backoff & Dead-Letter Bound ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-scen-f', 'pat-f');
      const inAppProv = new ControllableMockInAppProvider(mockClient);
      inAppProv.shouldFail = true;

      const mgr = new NotificationManager(
        mockClient,
        new NotificationOutbox('scen-f-outbox', mockClient, { forbidLiveExternalProviders: true }),
        new Map<string, NotificationProvider>([['in_app', inAppProv]]),
        { requireMockOrSandboxExternalProviders: true }
      );

      const paramsF = {
        recipientId: 'pat-f',
        patientId: 'pat-f',
        doseId: 'dose-scen-f',
        type: 'initial_reminder' as const,
        title: 'In-App Retry Policy',
        message: 'Retry recovery test',
        channelsOverride: ['in_app'],
      };

      // Attempt 1 fails -> schedules backoff retry
      const res1 = await mgr.notifyUser(paramsF);
      const logAfter1 = mockClient._store.notification_delivery_logs[0];
      const notifAfter1 = { ...mockClient._store.notifications[0] };

      // Premature retry before backoff elapses -> blocked by retry_backoff (0 provider calls)
      const resBackoff = await mgr.notifyUser(paramsF);
      const callsAfterBackoff = inAppProv.calls;

      // Advance retry timestamp and heal in_app -> recovers SAME notificationId & log row cleanly
      logAfter1.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
      inAppProv.shouldFail = false;
      const res2 = await mgr.notifyUser(paramsF);
      const logAfter2 = mockClient._store.notification_delivery_logs[0];

      assert(
        'Scenario F1: Failed in_app enforces retry backoff, never duplicates row, and recovers same notification/log on retry',
        res1.notificationId === resBackoff.notificationId &&
          res1.notificationId === res2.notificationId &&
          notifAfter1.status === 'failed' &&
          callsAfterBackoff === 1 &&
          inAppProv.calls === 2 &&
          mockClient._store.notifications.length === 1 &&
          mockClient._store.notification_delivery_logs.length === 1 &&
          logAfter2.status === 'delivered' &&
          logAfter2.attempts === 2 &&
          mockClient._store.notifications[0].status === 'sent'
      );

      // Dead-letter cutoff after 3 failed attempts
      const clientDL = seedNotificationConcurrencyFixture('dose-scen-f-dl', 'pat-f-dl');
      const inAppDL = new ControllableMockInAppProvider(clientDL);
      inAppDL.shouldFail = true;
      const mgrDL = new NotificationManager(
        clientDL,
        new NotificationOutbox('scen-f-dl', clientDL, { forbidLiveExternalProviders: true }),
        new Map<string, NotificationProvider>([['in_app', inAppDL]]),
        { requireMockOrSandboxExternalProviders: true }
      );
      const paramsDL = {
        recipientId: 'pat-f-dl',
        patientId: 'pat-f-dl',
        doseId: 'dose-scen-f-dl',
        type: 'initial_reminder' as const,
        title: 'DL Test',
        message: 'Exhaust retries',
        channelsOverride: ['in_app'],
      };

      for (let i = 0; i < 3; i++) {
        await mgrDL.notifyUser(paramsDL);
        const l = clientDL._store.notification_delivery_logs[0];
        if (l?.provider_response?.next_retry_at) {
          l.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
        }
      }
      const res4 = await mgrDL.notifyUser(paramsDL);
      const finalDlLog = clientDL._store.notification_delivery_logs[0];

      assert(
        'Scenario F2: In-app stops at maxAttempts=3 (dead_letter) and refuses further retries',
        inAppDL.calls === 3 &&
          finalDlLog?.status === 'failed' &&
          finalDlLog?.provider_response?.outbox_state === 'dead_letter' &&
          res4.results[0]?.success === false &&
          Boolean(res4.results[0]?.providerResponse?.dead_letter)
      );
    }

    // -------------------------------------------------------------------------
    // SEPARATION & FAIL-CLOSED MIGRATION 005 GUARDS
    // -------------------------------------------------------------------------
    console.log('\n--- Distinction Across Reminder Stages & Missing Migration 005 Fail-Closed ---');
    {
      const mockClient = seedNotificationConcurrencyFixture('dose-sep-1', 'pat-sep');
      const mgr = new NotificationManager(
        mockClient,
        new NotificationOutbox('sep-outbox', mockClient, { forbidLiveExternalProviders: true }),
        new Map<string, NotificationProvider>([
          ['in_app', new InAppProvider(mockClient)],
          ['email', createSafeMockExternalProvider('email')],
        ]),
        { requireMockOrSandboxExternalProviders: true }
      );

      await mgr.notifySyntheticTest(
        { recipientId: 'pat-sep', patientId: 'pat-sep', doseId: 'dose-sep-1', type: 'initial_reminder', title: 'Initial', message: '1' },
        testCap
      );
      await mgr.notifySyntheticTest(
        { recipientId: 'pat-sep', patientId: 'pat-sep', doseId: 'dose-sep-1', type: 'follow_up_reminder', title: 'Follow-up', message: '2' },
        testCap
      );
      await mgr.notifySyntheticTest(
        { recipientId: 'pat-sep', patientId: 'pat-sep', recipientRole: 'patient', doseId: 'dose-sep-1', type: 'caretaker_overdue_alert', title: 'Overdue Pat', message: '3', severity: 'critical' },
        testCap
      );
      await mgr.notifySyntheticTest(
        { recipientId: 'idemp-ct-1', patientId: 'pat-sep', recipientRole: 'caretaker', doseId: 'dose-sep-1', type: 'caretaker_overdue_alert', title: 'Overdue Ct', message: '4', severity: 'critical' },
        testCap
      );
      await mgr.notifySyntheticTest(
        { recipientId: 'idemp-ct-1', patientId: 'pat-sep', doseId: 'dose-sep-1', type: 'caretaker_late_confirmation', title: 'Late Confirm', message: '5' },
        testCap
      );

      assert(
        'Distinct logical reminder types & recipient roles for the same dose create 5 independent notifications without colliding',
        mockClient._store.notifications.length === 5
      );

      // Missing migration 005 RPC fails closed
      const unmigrated005Client = {
        ...mockClient,
        rpc: async (fn: string) => ({
          data: null,
          error: { code: 'PGRST202', message: `Could not find the function public.${fn} in the schema cache` },
        }),
      };
      const unmigratedMgr = new NotificationManager(
        unmigrated005Client,
        new NotificationOutbox('unmig-005', unmigrated005Client, { forbidLiveExternalProviders: true }),
        new Map<string, NotificationProvider>([['in_app', new InAppProvider(unmigrated005Client)]]),
        { requireMockOrSandboxExternalProviders: true }
      );
      let threw005 = false;
      try {
        await unmigratedMgr.notifySyntheticTest(
          { recipientId: 'pat-sep', patientId: 'pat-sep', doseId: 'dose-unmig', type: 'initial_reminder', title: 'Unmig', message: '005' },
          testCap
        );
      } catch (err: any) {
        threw005 =
          err.message.includes('[DATABASE MIGRATION REQUIRED]') &&
          err.message.includes('005_notification_creation_idempotency.sql');
      }
      assert('Missing migration 005 RPC (PGRST202) fails closed with [DATABASE MIGRATION REQUIRED]', threw005);

      const cleanupRes = await cleanupSyntheticTestResources({
        client: mockClient,
        userIds: ['pat-sep', 'idemp-ct-1'],
        doseIds: ['dose-sep-1'],
        notificationIds: mockClient._store.notifications.map(n => n.id),
      });
      assert('Offline idempotency fixture cleanup succeeded with zero errors', cleanupRes.success);
    }
  } finally {
    const violations = deactivateRealProviderTripwire();
    assert(
      'Real external provider tripwire recorded ZERO invocations during offline idempotency suite',
      violations.length === 0,
      JSON.stringify(violations)
    );
  }

  console.log('\n========================================================================');
  console.log(' OFFLINE NOTIFICATION & IN-APP IDEMPOTENCY RESULTS (MOCK DB):');
  console.log(` PASSED: ${passed}, FAILED: ${failed}`);
  console.log('========================================================================\n');

  if (failed > 0 || passed === 0) {
    process.exit(1);
  }
}

runOfflineNotificationIdempotencySuite().catch(err => {
  console.error('Fatal offline idempotency test error:', err);
  process.exit(1);
});

