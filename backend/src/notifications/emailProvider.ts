import nodemailer from 'nodemailer';
import { NotificationProvider, NotificationPayload, DeliveryResult } from './provider.interface';
import { env } from '../config/env';
import { recordLiveExternalProviderAttempt } from './syntheticTestBoundary';

export interface EmailProviderOptions {
  testTransport?: nodemailer.Transporter;
  isSandbox?: boolean;
}

export class EmailProvider implements NotificationProvider {
  channelName = 'email' as const;
  readonly isMockOrSandbox: boolean;
  private transporter: nodemailer.Transporter | null = null;

  constructor(options?: EmailProviderOptions) {
    if (options?.testTransport && options?.isSandbox) {
      this.transporter = options.testTransport;
      this.isMockOrSandbox = true;
    } else {
      this.isMockOrSandbox = false;
      if (this.hasSmtpCredentials()) {
        this.transporter = nodemailer.createTransport({
          host: env.SMTP_HOST,
          port: env.SMTP_PORT,
          secure: env.SMTP_PORT === 465,
          auth: {
            user: env.SMTP_USER,
            pass: env.SMTP_PASS,
          },
        });
      }
    }
  }

  private hasSmtpCredentials(): boolean {
    return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
  }

  isConfigured(): boolean {
    return Boolean((this.isMockOrSandbox && this.transporter) || this.hasSmtpCredentials());
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    if (!this.isMockOrSandbox) {
      recordLiveExternalProviderAttempt(this.channelName, payload.recipientAddress);
    }

    const recipient = payload.recipientAddress;
    if (!recipient) {
      return {
        channel: 'email',
        success: false,
        isTestMode: this.isMockOrSandbox,
        error: 'No recipient email provided',
      };
    }

    if (!this.isConfigured() || !this.transporter) {
      return {
        channel: 'email',
        success: false,
        isTestMode: false,
        recipientAddress: recipient,
        error: 'Email provider is not configured (missing SMTP credentials)',
      };
    }

    try {
      const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
          <h2 style="color: ${payload.severity === 'critical' ? '#d32f2f' : '#1976d2'};">${payload.title}</h2>
          <p style="font-size: 16px; line-height: 1.5; color: #333;">${payload.message.replace(/\n/g, '<br>')}</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
          <p style="font-size: 12px; color: #777;">This is an automated notification from MediTrack Medicine Management System.</p>
        </div>
      `;

      const result = await this.transporter.sendMail({
        from: env.SMTP_FROM,
        to: recipient,
        subject: `MediTrack Alert: ${payload.title}`,
        text: payload.message,
        html,
      });

      return {
        channel: 'email',
        success: true,
        isTestMode: this.isMockOrSandbox,
        recipientAddress: recipient,
        providerResponse: this.isMockOrSandbox
          ? { messageId: result.messageId, mode: 'sandbox_test_transport', message: (result as any).message }
          : { messageId: result.messageId },
      };
    } catch (err: any) {
      console.error('[EmailProvider Error]', err.message);
      return {
        channel: 'email',
        success: false,
        isTestMode: this.isMockOrSandbox,
        recipientAddress: recipient,
        error: err.message,
      };
    }
  }
}

