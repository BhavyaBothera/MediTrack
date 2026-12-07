import { NotificationProvider, NotificationPayload, DeliveryResult } from './provider.interface';
import { supabaseAdmin } from '../config/supabase';

export class InAppProvider implements NotificationProvider {
  channelName = 'in_app' as const;
  readonly isMockOrSandbox: boolean;
  private client: any;

  constructor(customClient?: any) {
    this.client = customClient || supabaseAdmin;
    this.isMockOrSandbox = Boolean(customClient);
  }

  isConfigured(): boolean {
    return true; // Always available
  }

  async send(payload: NotificationPayload): Promise<DeliveryResult> {
    try {
      // In-app notifications are persisted in public.notifications.
      // Touch updated_at to verify the row is writable without prematurely
      // stamping 'delivered' before NotificationManager resolves all channels.
      const { error } = await this.client
        .from('notifications')
        .update({ updated_at: new Date().toISOString() })
        .eq('id', payload.notificationId);

      if (error) {
        return {
          channel: 'in_app',
          success: false,
          isTestMode: false,
          error: error.message || 'Failed to update in-app notification record',
        };
      }

      return {
        channel: 'in_app',
        success: true,
        isTestMode: false,
        recipientAddress: payload.recipientId,
        providerResponse: { recorded: true },
      };
    } catch (err: any) {
      return {
        channel: 'in_app',
        success: false,
        isTestMode: false,
        error: err.message,
      };
    }
  }
}

