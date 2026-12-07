import path from 'path';
import dotenv from 'dotenv';
import { NotificationManager } from '../notifications/notificationManager';
import { NotificationOutbox } from '../notifications/notificationOutbox';
import { InAppProvider } from '../notifications/inAppProvider';
import { computeAggregateNotificationStatus } from '../notifications/aggregateStatus';
import { NotificationController } from '../controllers/notificationController';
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
        'Scenario F1: Failed in_app enforces retry backoff, stays "queued" while retry remains, never duplicates row, and recovers to "sent" on retry',
        res1.notificationId === resBackoff.notificationId &&
          res1.notificationId === res2.notificationId &&
          logAfter1?.status === 'pending' &&
          logAfter1?.provider_response?.outbox_state === 'retry_scheduled' &&
          notifAfter1.status === 'queued' &&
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
      const finalDlNotif = clientDL._store.notifications[0];

      assert(
        'Scenario F2: In-app stops at maxAttempts=3 (dead_letter), marks parent notification "failed", and refuses further retries',
        inAppDL.calls === 3 &&
          finalDlLog?.status === 'failed' &&
          finalDlLog?.provider_response?.outbox_state === 'dead_letter' &&
          finalDlNotif?.status === 'failed' &&
          res4.results[0]?.success === false &&
          Boolean(res4.results[0]?.providerResponse?.dead_letter)
      );
    }

    // -------------------------------------------------------------------------
    // AGGREGATE NOTIFICATION STATUS SEMANTICS (ALL 8 LIFECYCLE SCENARIOS)
    // -------------------------------------------------------------------------
    console.log('\n--- Aggregate Notification Status Semantics (8 Scenarios) ---');
    {
      class ControllableMockSmsProvider implements NotificationProvider {
        channelName = 'sms' as const;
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
            return {
              channel: 'sms',
              success: false,
              isTestMode: false,
              recipientAddress: payload.recipientAddress,
              error: `Simulated SMS failure (attempt ${this.calls})`,
            };
          }
          return {
            channel: 'sms',
            success: true,
            isTestMode: false,
            recipientAddress: payload.recipientAddress,
            providerResponse: { messageSid: `mock-sms-${this.calls}` },
          };
        }
      }

      // 1. Email delivered, SMS in progress -> must NOT mark 'delivered' (stays 'sent' until SMS finishes)
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-1', email: 'agg1@synthetic.invalid', phone: '+919800000001', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-1', in_app_enabled: false, email_enabled: true, sms_enabled: true }],
        });
        const emailProv = new ControllableMockEmailProvider();
        const smsProv = new ControllableMockSmsProvider();

        let arrivedSms!: () => void;
        const smsArrived = new Promise<void>(r => { arrivedSms = r; });
        let releaseSms!: () => void;
        const smsGate = new Promise<void>(r => { releaseSms = r; });
        smsProv.onBeforeSend = async () => {
          arrivedSms();
          await smsGate;
        };

        const mgr = new NotificationManager(
          mockClient,
          new NotificationOutbox('agg-1', mockClient, { forbidLiveExternalProviders: true }),
          new Map<string, NotificationProvider>([['email', emailProv], ['sms', smsProv]]),
          { requireMockOrSandboxExternalProviders: true }
        );

        const sendPromise = mgr.notifyUser({
          recipientId: 'agg-pat-1',
          patientId: 'agg-pat-1',
          doseId: 'dose-agg-1',
          type: 'initial_reminder',
          title: 'Multi-channel Reminder',
          message: 'Email then SMS',
          channelsOverride: ['email', 'sms'],
        });

        await smsArrived;
        const midNotif = { ...mockClient._store.notifications[0] };
        const midEmailLog = { ...mockClient._store.notification_delivery_logs.find(l => l.channel === 'email') };
        const midSmsLog = { ...mockClient._store.notification_delivery_logs.find(l => l.channel === 'sms') };

        releaseSms();
        await sendPromise;
        const finalNotif = mockClient._store.notifications[0];

        assert(
          'Aggregate 1: Email delivered while SMS is processing holds status at "sent" (never falsely "delivered"), then promotes to "delivered" on completion',
          midEmailLog.status === 'delivered' &&
            midSmsLog.status === 'pending' &&
            midSmsLog.provider_response?.outbox_state === 'processing' &&
            midNotif.status === 'sent' &&
            midNotif.status !== 'delivered' &&
            finalNotif.status === 'delivered',
          JSON.stringify({ midStatus: midNotif.status, midEmail: midEmailLog.status, midSms: midSmsLog.status, midSmsState: midSmsLog.provider_response?.outbox_state, finalStatus: finalNotif.status })
        );
      }

      // 2. Email delivered, SMS failed (dead_letter) -> stays 'sent' (neither 'delivered' nor overwritten to 'failed')
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-2', email: 'agg2@synthetic.invalid', phone: '+919800000002', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-2', in_app_enabled: false, email_enabled: true, sms_enabled: true }],
        });
        const emailProv = new ControllableMockEmailProvider();
        const smsProv = new ControllableMockSmsProvider();
        smsProv.shouldFail = true;
        const outbox = new NotificationOutbox('agg-2', mockClient, { forbidLiveExternalProviders: true });
        const providers = new Map<string, NotificationProvider>([['email', emailProv], ['sms', smsProv]]);
        const mgr = new NotificationManager(mockClient, outbox, providers, { requireMockOrSandboxExternalProviders: true });

        await mgr.notifyUser({
          recipientId: 'agg-pat-2',
          patientId: 'agg-pat-2',
          doseId: 'dose-agg-2',
          type: 'initial_reminder',
          title: 'Email OK SMS Fail',
          message: 'Partial failure check',
          channelsOverride: ['email', 'sms'],
        });

        for (let i = 0; i < 2; i++) {
          const smsLog = mockClient._store.notification_delivery_logs.find(l => l.channel === 'sms');
          if (smsLog?.provider_response?.next_retry_at) {
            smsLog.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
          }
          await outbox.processPending(providers, 10);
        }

        const emailLog = mockClient._store.notification_delivery_logs.find(l => l.channel === 'email');
        const smsLogFinal = mockClient._store.notification_delivery_logs.find(l => l.channel === 'sms');
        const finalNotif = mockClient._store.notifications[0];

        assert(
          'Aggregate 2: Email delivered + SMS dead_letter preserves per-channel truth and sets partial aggregate status "sent" (neither "delivered" nor "failed")',
          emailLog?.status === 'delivered' &&
            smsLogFinal?.status === 'failed' &&
            smsLogFinal?.provider_response?.outbox_state === 'dead_letter' &&
            finalNotif?.status === 'sent',
          JSON.stringify({ emailStatus: emailLog?.status, smsStatus: smsLogFinal?.status, smsState: smsLogFinal?.provider_response?.outbox_state, notifStatus: finalNotif?.status })
        );
      }

      // 3. In-app delivered, email in progress / retrying -> status 'sent' (never 'delivered'), then 'delivered' when email succeeds
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-3', email: 'agg3@synthetic.invalid', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-3', in_app_enabled: true, email_enabled: true }],
        });
        const inAppProv = new ControllableMockInAppProvider(mockClient);
        const emailProv = new ControllableMockEmailProvider();

        let arrivedEmail!: () => void;
        const emailArrived = new Promise<void>(r => { arrivedEmail = r; });
        let releaseEmail!: () => void;
        const emailGate = new Promise<void>(r => { releaseEmail = r; });
        emailProv.onBeforeSend = async () => {
          if (emailProv.calls === 1) {
            arrivedEmail();
            await emailGate;
            throw new Error('Temporary SMTP timeout');
          }
        };

        const outbox = new NotificationOutbox('agg-3', mockClient, { forbidLiveExternalProviders: true });
        const providers = new Map<string, NotificationProvider>([['in_app', inAppProv], ['email', emailProv]]);
        const mgr = new NotificationManager(mockClient, outbox, providers, { requireMockOrSandboxExternalProviders: true });

        const p = mgr.notifyUser({
          recipientId: 'agg-pat-3',
          patientId: 'agg-pat-3',
          doseId: 'dose-agg-3',
          type: 'initial_reminder',
          title: 'InApp Then Email',
          message: 'Check in-app + pending email',
          channelsOverride: ['in_app', 'email'],
        });

        await emailArrived;
        const midNotif = { ...mockClient._store.notifications[0] };
        releaseEmail();
        await p;
        const retryNotif = { ...mockClient._store.notifications[0] };

        const emailLogRetry = mockClient._store.notification_delivery_logs.find(l => l.channel === 'email');
        emailLogRetry.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
        await outbox.processPending(providers, 10);
        const healedNotif = mockClient._store.notifications[0];

        assert(
          'Aggregate 3: In-app delivered while email is in progress/retrying stays "sent", then promotes to "delivered" when email succeeds',
          midNotif.status === 'sent' &&
            retryNotif.status === 'sent' &&
            emailLogRetry.status === 'pending' &&
            healedNotif.status === 'delivered',
          JSON.stringify({ midStatus: midNotif.status, retryStatus: retryNotif.status, healedStatus: healedNotif.status })
        );
      }

      // 4. Email & SMS both delivered -> 'delivered'
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-4', email: 'agg4@synthetic.invalid', phone: '+919800000004', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-4', in_app_enabled: false, email_enabled: true, sms_enabled: true }],
        });
        const mgr = new NotificationManager(
          mockClient,
          new NotificationOutbox('agg-4', mockClient, { forbidLiveExternalProviders: true }),
          new Map<string, NotificationProvider>([
            ['email', new ControllableMockEmailProvider()],
            ['sms', new ControllableMockSmsProvider()],
          ]),
          { requireMockOrSandboxExternalProviders: true }
        );
        await mgr.notifyUser({
          recipientId: 'agg-pat-4',
          patientId: 'agg-pat-4',
          doseId: 'dose-agg-4',
          type: 'initial_reminder',
          title: 'Both Delivered',
          message: 'Email and SMS',
          channelsOverride: ['email', 'sms'],
        });
        const logs = mockClient._store.notification_delivery_logs;
        assert(
          'Aggregate 4: Email & SMS both delivered sets aggregate status to "delivered"',
          logs.length === 2 &&
            logs.every(l => l.status === 'delivered') &&
            mockClient._store.notifications[0]?.status === 'delivered'
        );
      }

      // 5. All channels failed -> 'failed'
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-5', email: 'agg5@synthetic.invalid', phone: '+919800000005', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-5', in_app_enabled: true, email_enabled: true, sms_enabled: true }],
        });
        const inAppProv = new ControllableMockInAppProvider(mockClient);
        inAppProv.shouldFail = true;
        const emailProv = new ControllableMockEmailProvider();
        emailProv.shouldFail = true;
        const smsProv = new ControllableMockSmsProvider();
        smsProv.shouldFail = true;
        const outbox = new NotificationOutbox('agg-5', mockClient, { forbidLiveExternalProviders: true });
        const providers = new Map<string, NotificationProvider>([
          ['in_app', inAppProv],
          ['email', emailProv],
          ['sms', smsProv],
        ]);
        const mgr = new NotificationManager(mockClient, outbox, providers, { requireMockOrSandboxExternalProviders: true });

        await mgr.notifyUser({
          recipientId: 'agg-pat-5',
          patientId: 'agg-pat-5',
          doseId: 'dose-agg-5',
          type: 'initial_reminder',
          title: 'All Fail',
          message: 'All channels fail',
          channelsOverride: ['in_app', 'email', 'sms'],
        });

        // Exhaust outbox retries into dead_letter
        for (let i = 0; i < 2; i++) {
          for (const l of mockClient._store.notification_delivery_logs) {
            if (l.provider_response?.next_retry_at) {
              l.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
            }
          }
          await outbox.processPending(providers, 10);
        }

        const finalLogs = mockClient._store.notification_delivery_logs;
        assert(
          'Aggregate 5: All channels failing sets aggregate notification status to "failed"',
          finalLogs.filter(l => l.channel !== 'in_app').every(l => l.status === 'failed') &&
            mockClient._store.notifications[0]?.status === 'failed'
        );
      }

      // 6. Notification already marked 'read' -> preserved across outbox delivery, dead-letter failure, and retries
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-6', email: 'agg6@synthetic.invalid', phone: '+919800000006', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-6', in_app_enabled: true, email_enabled: true, sms_enabled: true }],
          notifications: [
            {
              id: 'notif-agg-read-1',
              recipient_id: 'agg-pat-6',
              patient_id: 'agg-pat-6',
              dose_id: 'dose-agg-6',
              type: 'initial_reminder',
              title: 'Already Read',
              message: 'Read notification',
              severity: 'info',
              status: 'read',
              is_read: true,
              idempotency_key: 'notif:initial_reminder:agg-pat-6:dose-agg-6',
            },
          ],
          logs: [
            {
              id: 'log-agg-read-email',
              notification_id: 'notif-agg-read-1',
              channel: 'email',
              recipient_address: 'agg6@synthetic.invalid',
              status: 'pending',
              attempts: 0,
              idempotency_key: 'notif:initial_reminder:agg-pat-6:dose-agg-6:email',
              provider_response: {
                outbox_state: 'queued',
                idempotency_key: 'notif:initial_reminder:agg-pat-6:dose-agg-6:email',
                attempts: 0,
                max_attempts: 3,
                next_retry_at: new Date(Date.now() - 1000).toISOString(),
              },
            },
            {
              id: 'log-agg-read-sms',
              notification_id: 'notif-agg-read-1',
              channel: 'sms',
              recipient_address: '+919800000006',
              status: 'pending',
              attempts: 2,
              idempotency_key: 'notif:initial_reminder:agg-pat-6:dose-agg-6:sms',
              provider_response: {
                outbox_state: 'retry_scheduled',
                idempotency_key: 'notif:initial_reminder:agg-pat-6:dose-agg-6:sms',
                attempts: 2,
                max_attempts: 3,
                next_retry_at: new Date(Date.now() - 1000).toISOString(),
              },
            },
          ],
        });

        const outbox = new NotificationOutbox('agg-6', mockClient, { forbidLiveExternalProviders: true });
        const smsProv = new ControllableMockSmsProvider();
        smsProv.shouldFail = true;
        const providers = new Map<string, NotificationProvider>([
          ['in_app', new ControllableMockInAppProvider(mockClient)],
          ['email', new ControllableMockEmailProvider()],
          ['sms', smsProv],
        ]);

        // Process email (succeeds) and sms (exhausts to dead_letter)
        await outbox.processPending(providers, 10);
        const statusAfterOutbox = mockClient._store.notifications[0].status;

        // Also invoke notifyUser retry -> must preserve 'read'
        const mgr = new NotificationManager(mockClient, outbox, providers, { requireMockOrSandboxExternalProviders: true });
        await mgr.notifyUser({
          recipientId: 'agg-pat-6',
          patientId: 'agg-pat-6',
          doseId: 'dose-agg-6',
          type: 'initial_reminder',
          title: 'Already Read',
          message: 'Read notification',
        });

        const emailLog = mockClient._store.notification_delivery_logs.find(l => l.channel === 'email');
        const smsLog = mockClient._store.notification_delivery_logs.find(l => l.channel === 'sms');

        assert(
          'Aggregate 6: Already "read" notification stays "read" across external delivery completion, dead_letter exhaustion, and retry',
          statusAfterOutbox === 'read' &&
            mockClient._store.notifications[0].status === 'read' &&
            emailLog?.status === 'delivered' &&
            smsLog?.status === 'failed'
        );
      }

      // 7. Quiet-hours-held external channel -> external-only held stays 'queued'; in_app + held stays 'sent' (never 'delivered') until release
      {
        const mockClient7a = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-7a', email: 'agg7a@synthetic.invalid', timezone: 'UTC' }],
          preferences: [{ user_id: 'agg-pat-7a', in_app_enabled: false, email_enabled: true, quiet_hours_start: '00:00', quiet_hours_end: '23:59' }],
        });
        const emailProv7a = new ControllableMockEmailProvider();
        const mgr7a = new NotificationManager(
          mockClient7a,
          new NotificationOutbox('agg-7a', mockClient7a, { forbidLiveExternalProviders: true }),
          new Map<string, NotificationProvider>([['email', emailProv7a]]),
          { requireMockOrSandboxExternalProviders: true }
        );
        await mgr7a.notifyUser({
          recipientId: 'agg-pat-7a',
          patientId: 'agg-pat-7a',
          doseId: 'dose-agg-7a',
          type: 'initial_reminder',
          title: 'Quiet Only External',
          message: 'Held in quiet hours',
          severity: 'info',
          channelsOverride: ['email'],
        });

        const mockClient7b = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-7b', email: 'agg7b@synthetic.invalid', timezone: 'UTC' }],
          preferences: [{ user_id: 'agg-pat-7b', in_app_enabled: true, email_enabled: true, quiet_hours_start: '00:00', quiet_hours_end: '23:59' }],
        });
        const emailProv7b = new ControllableMockEmailProvider();
        const outbox7b = new NotificationOutbox('agg-7b', mockClient7b, { forbidLiveExternalProviders: true });
        const providers7b = new Map<string, NotificationProvider>([
          ['in_app', new ControllableMockInAppProvider(mockClient7b)],
          ['email', emailProv7b],
        ]);
        const mgr7b = new NotificationManager(mockClient7b, outbox7b, providers7b, { requireMockOrSandboxExternalProviders: true });

        await mgr7b.notifyUser({
          recipientId: 'agg-pat-7b',
          patientId: 'agg-pat-7b',
          doseId: 'dose-agg-7b',
          type: 'initial_reminder',
          title: 'Quiet With InApp',
          message: 'In-app now, email after quiet hours',
          severity: 'info',
          channelsOverride: ['in_app', 'email'],
        });

        const status7bHeld = mockClient7b._store.notifications[0]?.status;
        const heldEmailLog = mockClient7b._store.notification_delivery_logs.find(l => l.channel === 'email');
        heldEmailLog.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
        await outbox7b.processPending(providers7b, 10);

        assert(
          'Aggregate 7: Quiet-hours-held external channel keeps status "queued" (external-only) or "sent" (with in_app), never "delivered" until released',
          mockClient7a._store.notifications[0]?.status === 'queued' &&
            emailProv7a.calls === 0 &&
            status7bHeld === 'sent' &&
            emailProv7b.calls === 1 &&
            mockClient7b._store.notifications[0]?.status === 'delivered'
        );
      }

      // 8. Retry of a previously delivered channel while another channel remains pending -> must stay 'sent', never 'delivered'
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-8', email: 'agg8@synthetic.invalid', phone: '+919800000008', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-8', in_app_enabled: false, email_enabled: true, sms_enabled: true }],
          notifications: [
            {
              id: 'notif-agg-8',
              recipient_id: 'agg-pat-8',
              patient_id: 'agg-pat-8',
              dose_id: 'dose-agg-8',
              type: 'initial_reminder',
              title: 'Retry While Sibling Pending',
              message: 'Email delivered, SMS pending',
              severity: 'info',
              status: 'sent',
              is_read: false,
              idempotency_key: 'notif:initial_reminder:agg-pat-8:dose-agg-8',
            },
          ],
          logs: [
            {
              id: 'log-agg-8-email',
              notification_id: 'notif-agg-8',
              channel: 'email',
              recipient_address: 'agg8@synthetic.invalid',
              status: 'delivered',
              attempts: 1,
              idempotency_key: 'notif:initial_reminder:agg-pat-8:dose-agg-8:email',
              provider_response: {
                outbox_state: 'delivered',
                idempotency_key: 'notif:initial_reminder:agg-pat-8:dose-agg-8:email',
                isTestMode: false,
                isSynthetic: false,
              },
            },
            {
              id: 'log-agg-8-sms',
              notification_id: 'notif-agg-8',
              channel: 'sms',
              recipient_address: '+919800000008',
              status: 'pending',
              attempts: 1,
              idempotency_key: 'notif:initial_reminder:agg-pat-8:dose-agg-8:sms',
              provider_response: {
                outbox_state: 'retry_scheduled',
                idempotency_key: 'notif:initial_reminder:agg-pat-8:dose-agg-8:sms',
                attempts: 1,
                max_attempts: 3,
                next_retry_at: new Date(Date.now() + 60000).toISOString(),
              },
            },
          ],
        });

        const emailProv = new ControllableMockEmailProvider();
        const smsProv = new ControllableMockSmsProvider();
        const outbox = new NotificationOutbox('agg-8', mockClient, { forbidLiveExternalProviders: true });
        const mgr = new NotificationManager(
          mockClient,
          outbox,
          new Map<string, NotificationProvider>([['email', emailProv], ['sms', smsProv]]),
          { requireMockOrSandboxExternalProviders: true }
        );

        await mgr.notifyUser({
          recipientId: 'agg-pat-8',
          patientId: 'agg-pat-8',
          doseId: 'dose-agg-8',
          type: 'initial_reminder',
          title: 'Retry While Sibling Pending',
          message: 'Email delivered, SMS pending',
          channelsOverride: ['email', 'sms'],
        });

        const statusAfterFullRetry = mockClient._store.notifications[0]?.status;

        // Also test retrying ONLY email (e.g. outbox or single-channel retry) while SMS row remains pending in DB
        await mgr.notifyUser({
          recipientId: 'agg-pat-8',
          patientId: 'agg-pat-8',
          doseId: 'dose-agg-8',
          type: 'initial_reminder',
          title: 'Retry Only Delivered Channel',
          message: 'Email only retry',
          channelsOverride: ['email'],
        });

        const statusAfterSingleRetry = mockClient._store.notifications[0]?.status;

        assert(
          'Aggregate 8: Retrying a previously delivered channel while another channel remains pending never promotes status to "delivered"',
          emailProv.calls === 0 &&
            smsProv.calls === 0 &&
            statusAfterFullRetry === 'sent' &&
            statusAfterSingleRetry === 'sent'
        );
      }

      // 9. Email delivered, SMS retry_scheduled -> stays 'sent' until SMS retry succeeds
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-9', email: 'agg9@synthetic.invalid', phone: '+919800000009', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-9', in_app_enabled: false, email_enabled: true, sms_enabled: true }],
        });
        const emailProv = new ControllableMockEmailProvider();
        const smsProv = new ControllableMockSmsProvider();
        smsProv.shouldFail = true;

        const outbox = new NotificationOutbox('agg-9', mockClient, { forbidLiveExternalProviders: true });
        const providers = new Map<string, NotificationProvider>([['email', emailProv], ['sms', smsProv]]);
        const mgr = new NotificationManager(mockClient, outbox, providers, { requireMockOrSandboxExternalProviders: true });

        await mgr.notifyUser({
          recipientId: 'agg-pat-9',
          patientId: 'agg-pat-9',
          doseId: 'dose-agg-9',
          type: 'initial_reminder',
          title: 'Email OK SMS Retry',
          message: 'Retry scheduled check',
          channelsOverride: ['email', 'sms'],
        });

        const statusDuringRetry = mockClient._store.notifications[0]?.status;
        const smsLogRetry = mockClient._store.notification_delivery_logs.find(l => l.channel === 'sms');

        smsProv.shouldFail = false;
        smsLogRetry.provider_response.next_retry_at = new Date(Date.now() - 1000).toISOString();
        await outbox.processPending(providers, 10);

        assert(
          'Aggregate 9: Email delivered + SMS retry_scheduled stays "sent" (not "delivered"), then promotes to "delivered" when retry succeeds',
          statusDuringRetry === 'sent' &&
            smsLogRetry?.status === 'pending' &&
            mockClient._store.notifications[0]?.status === 'delivered'
        );
      }

      // 10. In-app delivered + synthetic simulated_test_mode external channel stays 'sent' (only live external yields 'delivered')
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-10', email: 'agg10@synthetic.invalid', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-10', in_app_enabled: true, email_enabled: true }],
        });
        const outbox = new NotificationOutbox('agg-10', mockClient, { forbidLiveExternalProviders: true });
        const providers = new Map<string, NotificationProvider>([
          ['in_app', new ControllableMockInAppProvider(mockClient)],
          ['email', new ControllableMockEmailProvider()],
        ]);
        const mgr = new NotificationManager(mockClient, outbox, providers, { requireMockOrSandboxExternalProviders: true });

        await mgr.notifySyntheticTest(
          {
            recipientId: 'agg-pat-10',
            patientId: 'agg-pat-10',
            doseId: 'dose-agg-10',
            type: 'initial_reminder',
            title: 'Synthetic Simulation',
            message: 'Simulated external does not mark delivered',
            channelsOverride: ['in_app', 'email'],
          },
          testCap
        );

        const emailLog = mockClient._store.notification_delivery_logs.find(l => l.channel === 'email');
        assert(
          'Aggregate 10: In-app delivered + synthetic simulated_test_mode email completes as "sent" (never falsely "delivered")',
          emailLog?.status === 'simulated_test_mode' &&
            mockClient._store.notifications[0]?.status === 'sent'
        );
      }

      // 11. Notification marked 'read' DURING an active delivery via NotificationController.markAsRead stays 'read'
      {
        const mockClient = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-11', email: 'agg11@synthetic.invalid', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-11', in_app_enabled: false, email_enabled: true }],
        });
        const emailProv = new ControllableMockEmailProvider();

        let emailStarted!: () => void;
        const emailStartedP = new Promise<void>(r => { emailStarted = r; });
        let releaseEmail!: () => void;
        const emailGate = new Promise<void>(r => { releaseEmail = r; });
        emailProv.onBeforeSend = async () => {
          emailStarted();
          await emailGate;
        };

        const outbox = new NotificationOutbox('agg-11', mockClient, { forbidLiveExternalProviders: true });
        const mgr = new NotificationManager(
          mockClient,
          outbox,
          new Map<string, NotificationProvider>([['email', emailProv]]),
          { requireMockOrSandboxExternalProviders: true }
        );
        const controller = new NotificationController(mockClient);

        const dispatchPromise = mgr.notifyUser({
          recipientId: 'agg-pat-11',
          patientId: 'agg-pat-11',
          doseId: 'dose-agg-11',
          type: 'initial_reminder',
          title: 'Read Mid-Flight',
          message: 'Mark read while processing',
          channelsOverride: ['email'],
        });

        await emailStartedP;
        const activeNotifId = mockClient._store.notifications[0].id;
        await controller.markAsRead(
          { user: { id: 'agg-pat-11' }, params: { id: activeNotifId } } as any,
          { status: () => ({ json: () => {} }), json: () => {} } as any
        );
        const statusImmediatelyAfterRead = mockClient._store.notifications[0].status;

        releaseEmail();
        await dispatchPromise;

        assert(
          'Aggregate 11: Notification marked "read" during active external delivery stays "read" after delivery finishes',
          statusImmediatelyAfterRead === 'read' &&
            mockClient._store.notifications[0].is_read === true &&
            mockClient._store.notifications[0].status === 'read' &&
            mockClient._store.notification_delivery_logs[0]?.status === 'delivered'
        );
      }

      // 12. Missing delivery-log row for an intended channel cannot infer every intended channel completed
      {
        // Case 12a: NotificationManager targets ['email', 'sms'] where sms has no registered provider (missing log row)
        const mockClientA = createMockSupabaseClient({
          profiles: [{ id: 'agg-pat-12a', email: 'agg12a@synthetic.invalid', phone: '+919800000012', timezone: 'Asia/Kolkata' }],
          preferences: [{ user_id: 'agg-pat-12a', in_app_enabled: false, email_enabled: true, sms_enabled: true }],
        });
        const mgrA = new NotificationManager(
          mockClientA,
          new NotificationOutbox('agg-12a', mockClientA, { forbidLiveExternalProviders: true }),
          new Map<string, NotificationProvider>([['email', new ControllableMockEmailProvider()]]),
          { requireMockOrSandboxExternalProviders: true }
        );
        await mgrA.notifyUser({
          recipientId: 'agg-pat-12a',
          patientId: 'agg-pat-12a',
          doseId: 'dose-agg-12a',
          type: 'initial_reminder',
          title: 'Missing SMS Row',
          message: 'Intended email+sms, sms missing',
          channelsOverride: ['email', 'sms'],
        });

        // Case 12b: Pure/outbox reconciliation when persisted log carries intended_channels=['email','sms'] and sms row is absent
        const mockClientB = createMockSupabaseClient({
          notifications: [
            {
              id: 'notif-missing-log-b',
              recipient_id: 'agg-pat-12b',
              patient_id: 'agg-pat-12b',
              status: 'queued',
              is_read: false,
            },
          ],
          logs: [
            {
              id: 'log-missing-b-email',
              notification_id: 'notif-missing-log-b',
              channel: 'email',
              recipient_address: 'agg12b@synthetic.invalid',
              status: 'pending',
              attempts: 0,
              idempotency_key: 'k-missing-log-b-email',
              provider_response: {
                outbox_state: 'queued',
                idempotency_key: 'k-missing-log-b-email',
                attempts: 0,
                max_attempts: 3,
                next_retry_at: new Date(Date.now() - 1000).toISOString(),
                intended_channels: ['email', 'sms'],
              },
            },
          ],
        });
        const outboxB = new NotificationOutbox('agg-12b', mockClientB, { forbidLiveExternalProviders: true });
        await outboxB.processPending(new Map<string, NotificationProvider>([['email', new ControllableMockEmailProvider()]]), 10);

        const pureMissingOnly = computeAggregateNotificationStatus({
          currentStatus: 'queued',
          deliveryLogs: [],
          intendedChannels: ['email', 'sms'],
        });

        assert(
          'Aggregate 12: Missing delivery-log row for an intended channel keeps status at "sent"/"queued" (never falsely "delivered")',
          mockClientA._store.notifications[0]?.status === 'sent' &&
            mockClientA._store.notification_delivery_logs.length === 1 &&
            mockClientB._store.notifications[0]?.status === 'sent' &&
            pureMissingOnly === 'queued'
        );
      }

      // 13. API external_delivery_status agrees with documented semantics across partial, failed, pending, simulated, and missing-log states
      {
        const mockClient = createMockSupabaseClient({
          notifications: [
            { id: 'api-n-1', recipient_id: 'api-user', status: 'sent', created_at: '2026-12-07T10:10:00Z' },
            { id: 'api-n-2', recipient_id: 'api-user', status: 'sent', created_at: '2026-12-07T10:09:00Z' },
            { id: 'api-n-3', recipient_id: 'api-user', status: 'sent', created_at: '2026-12-07T10:08:00Z' },
            { id: 'api-n-4', recipient_id: 'api-user', status: 'delivered', created_at: '2026-12-07T10:07:00Z' },
            { id: 'api-n-5', recipient_id: 'api-user', status: 'sent', created_at: '2026-12-07T10:06:00Z' },
            { id: 'api-n-6', recipient_id: 'api-user', status: 'sent', created_at: '2026-12-07T10:05:00Z' },
            { id: 'api-n-7', recipient_id: 'api-user', status: 'queued', created_at: '2026-12-07T10:04:00Z' },
            { id: 'api-n-8', recipient_id: 'api-user', status: 'failed', created_at: '2026-12-07T10:03:00Z' },
            { id: 'api-n-9', recipient_id: 'api-user', status: 'queued', created_at: '2026-12-07T10:02:00Z' },
            { id: 'api-n-10', recipient_id: 'api-user', status: 'sent', created_at: '2026-12-07T10:01:00Z' },
          ],
          logs: [
            // 1: Email delivered, SMS processing -> 'sent'
            { id: 'l1-e', notification_id: 'api-n-1', channel: 'email', status: 'delivered', provider_response: { outbox_state: 'delivered', isTestMode: false } },
            { id: 'l1-s', notification_id: 'api-n-1', channel: 'sms', status: 'pending', provider_response: { outbox_state: 'processing' } },
            // 2: Email delivered, SMS retry_scheduled -> 'sent'
            { id: 'l2-e', notification_id: 'api-n-2', channel: 'email', status: 'delivered', provider_response: { outbox_state: 'delivered', isTestMode: false } },
            { id: 'l2-s', notification_id: 'api-n-2', channel: 'sms', status: 'pending', provider_response: { outbox_state: 'retry_scheduled' } },
            // 3: Email delivered, SMS dead_letter -> 'sent'
            { id: 'l3-e', notification_id: 'api-n-3', channel: 'email', status: 'delivered', provider_response: { outbox_state: 'delivered', isTestMode: false } },
            { id: 'l3-s', notification_id: 'api-n-3', channel: 'sms', status: 'failed', provider_response: { outbox_state: 'dead_letter' } },
            // 4: Email & SMS both delivered live -> 'delivered'
            { id: 'l4-e', notification_id: 'api-n-4', channel: 'email', status: 'delivered', provider_response: { outbox_state: 'delivered', isTestMode: false } },
            { id: 'l4-s', notification_id: 'api-n-4', channel: 'sms', status: 'delivered', provider_response: { outbox_state: 'delivered', isTestMode: false } },
            // 5: Email & SMS both simulated_test_mode -> 'simulated_test_mode'
            { id: 'l5-e', notification_id: 'api-n-5', channel: 'email', status: 'simulated_test_mode', provider_response: { outbox_state: 'delivered', isTestMode: true } },
            { id: 'l5-s', notification_id: 'api-n-5', channel: 'sms', status: 'simulated_test_mode', provider_response: { outbox_state: 'delivered', isTestMode: true } },
            // 6: Email simulated_test_mode + SMS pending -> 'sent' (not complete simulated_test_mode)
            { id: 'l6-e', notification_id: 'api-n-6', channel: 'email', status: 'simulated_test_mode', provider_response: { outbox_state: 'delivered', isTestMode: true } },
            { id: 'l6-s', notification_id: 'api-n-6', channel: 'sms', status: 'pending', provider_response: { outbox_state: 'queued' } },
            // 7: Email dead_letter + SMS retry_scheduled -> 'pending' (not failed yet while retry remains)
            { id: 'l7-e', notification_id: 'api-n-7', channel: 'email', status: 'failed', provider_response: { outbox_state: 'dead_letter' } },
            { id: 'l7-s', notification_id: 'api-n-7', channel: 'sms', status: 'pending', provider_response: { outbox_state: 'retry_scheduled' } },
            // 8: Email & SMS both dead_letter -> 'failed'
            { id: 'l8-e', notification_id: 'api-n-8', channel: 'email', status: 'failed', provider_response: { outbox_state: 'dead_letter' } },
            { id: 'l8-s', notification_id: 'api-n-8', channel: 'sms', status: 'failed', provider_response: { outbox_state: 'dead_letter' } },
            // 9: Quiet-hours-held email -> 'pending'
            { id: 'l9-e', notification_id: 'api-n-9', channel: 'email', status: 'pending', provider_response: { outbox_state: 'queued', hold_reason: 'quiet_hours' } },
            // 10: Email delivered with missing SMS log row in intended_channels -> 'sent'
            { id: 'l10-e', notification_id: 'api-n-10', channel: 'email', status: 'delivered', provider_response: { outbox_state: 'delivered', isTestMode: false, intended_channels: ['email', 'sms'] } },
          ],
        });

        const controller = new NotificationController(mockClient);
        let apiPayload: any = null;
        await controller.getNotifications(
          { user: { id: 'api-user' } } as any,
          {
            status: () => ({ json: (body: any) => { apiPayload = body; } }),
            json: (body: any) => { apiPayload = body; },
          } as any
        );

        const byId = new Map<string, any>((apiPayload?.notifications || []).map((n: any) => [n.id, n]));
        assert(
          'Aggregate 13: API external_delivery_status strictly agrees with aggregate delivery semantics across all 10 cases',
          apiPayload?.success === true &&
            byId.get('api-n-1')?.external_delivery_status === 'sent' &&
            byId.get('api-n-2')?.external_delivery_status === 'sent' &&
            byId.get('api-n-3')?.external_delivery_status === 'sent' &&
            byId.get('api-n-4')?.external_delivery_status === 'delivered' &&
            byId.get('api-n-4')?.is_simulated === false &&
            byId.get('api-n-5')?.external_delivery_status === 'simulated_test_mode' &&
            byId.get('api-n-5')?.is_simulated === true &&
            byId.get('api-n-6')?.external_delivery_status === 'sent' &&
            byId.get('api-n-7')?.external_delivery_status === 'pending' &&
            byId.get('api-n-8')?.external_delivery_status === 'failed' &&
            byId.get('api-n-9')?.external_delivery_status === 'pending' &&
            byId.get('api-n-10')?.external_delivery_status === 'sent',
          JSON.stringify(Array.from(byId.entries()).map(([id, n]) => ({ id, ext: n.external_delivery_status, sim: n.is_simulated })))
        );
      }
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

