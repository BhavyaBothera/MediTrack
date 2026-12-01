import https from 'https';
import { NotificationProvider, NotificationPayload, DeliveryResult } from './provider.interface';
import { env } from '../config/env';
import { recordLiveExternalProviderAttempt } from './syntheticTestBoundary';

export class WhatsAppProvider implements NotificationProvider {
  channelName = 'whatsapp' as const;
  readonly isMockOrSandbox = false;

  isConfigured(): boolean {
    return Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    recordLiveExternalProviderAttempt(this.channelName, payload.recipientAddress);

    const recipient = payload.recipientAddress;
    if (!recipient) {
      return {
        channel: 'whatsapp',
        success: false,
        isTestMode: false,
        error: 'No recipient phone number provided',
      };
    }

    if (!this.isConfigured()) {
      return {
        channel: 'whatsapp',
        success: false,
        isTestMode: false,
        recipientAddress: recipient,
        error: 'WhatsApp provider is not configured (missing WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID)',
      };
    }

    return new Promise((resolve) => {
      const data = JSON.stringify({
        messaging_product: 'whatsapp',
        to: recipient.replace(/\D/g, ''),
        type: 'text',
        text: { body: `*${payload.title}*\n\n${payload.message}` },
      });

      const options = {
        hostname: 'graph.facebook.com',
        path: `/v19.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data),
        },
      };

      const req = https.request(options, (res) => {
        let responseBody = '';
        res.on('data', chunk => responseBody += chunk);
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve({
              channel: 'whatsapp',
              success: true,
              isTestMode: false,
              recipientAddress: recipient,
              providerResponse: JSON.parse(responseBody || '{}'),
            });
          } else {
            resolve({
              channel: 'whatsapp',
              success: false,
              isTestMode: false,
              recipientAddress: recipient,
              error: `WhatsApp API status ${res.statusCode}: ${responseBody}`,
            });
          }
        });
      });

      req.on('error', (err) => {
        resolve({
          channel: 'whatsapp',
          success: false,
          isTestMode: false,
          recipientAddress: recipient,
          error: err.message,
        });
      });

      req.write(data);
      req.end();
    });
  }
}

