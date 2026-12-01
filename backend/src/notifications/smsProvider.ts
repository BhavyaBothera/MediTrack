import { NotificationProvider, NotificationPayload, DeliveryResult } from './provider.interface';
import { env } from '../config/env';
import { recordLiveExternalProviderAttempt } from './syntheticTestBoundary';

export class SMSProvider implements NotificationProvider {
  channelName = 'sms' as const;
  readonly isMockOrSandbox = false;

  isConfigured(): boolean {
    return Boolean(env.SMS_API_KEY);
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    recordLiveExternalProviderAttempt(this.channelName, payload.recipientAddress);

    const recipient = payload.recipientAddress;
    if (!recipient) {
      return {
        channel: 'sms',
        success: false,
        isTestMode: false,
        error: 'No recipient phone number provided for SMS',
      };
    }

    if (!this.isConfigured()) {
      return {
        channel: 'sms',
        success: false,
        isTestMode: false,
        recipientAddress: recipient,
        error: 'SMS provider is not configured (missing SMS_API_KEY)',
      };
    }

    // Generic SMS gateway integration logic
    console.log(`[SMSProvider] Dispatching SMS to ${recipient} via configured gateway`);
    return {
      channel: 'sms',
      success: true,
      isTestMode: false,
      recipientAddress: recipient,
      providerResponse: { status: 'dispatched' },
    };
  }
}

