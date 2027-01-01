import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { supabaseAdmin } from '../config/supabase';
import { notificationManager, PublicNotifyUserParams } from '../notifications/notificationManager';
import {
  assertNoSyntheticControlFields,
  UntrustedSyntheticControlError,
} from '../notifications/syntheticTestBoundary';
import { computeExternalDeliveryStatus } from '../notifications/aggregateStatus';
import { isValidUuid, notificationPreferencesSchema, parsePagination } from '../utils/validation';

const ALLOWED_TRIGGER_TYPES = new Set<PublicNotifyUserParams['type']>([
  'initial_reminder',
  'follow_up_reminder',
  'caretaker_overdue_alert',
  'caretaker_late_confirmation',
  'low_stock_alert',
  'refill_reminder',
  'system',
]);

const ALLOWED_CHANNELS = new Set(['in_app', 'email', 'whatsapp', 'sms', 'push']);

export class NotificationController {
  private client: any;

  constructor(customClient?: any) {
    this.client = customClient || supabaseAdmin;
  }

  async getNotifications(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { page, limit, offset } = parsePagination(req.query as Record<string, any>, { limit: 50, maxLimit: 100 });
      const unreadOnly = String(req.query.unread || '').trim().toLowerCase() === 'true';

      let query = this.client
        .from('notifications')
        .select(
          `
          *,
          delivery_logs:notification_delivery_logs (*)
        `,
          { count: 'exact' }
        )
        .eq('recipient_id', req.user!.id);

      if (unreadOnly) {
        query = query.eq('is_read', false);
      }

      const { data, error, count } = await query
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (error) throw error;

      // Accurately enrich notifications and delivery logs with simulated vs live status
      const notifications = (data || []).map((n: any) => {
        const logs = (n.delivery_logs || []).map((log: any) => ({
          ...log,
          is_simulated:
            log.status === 'simulated_test_mode' ||
            Boolean(log.provider_response?.isTestMode || log.provider_response?.isSynthetic),
        }));

        const hasLiveExternal = logs.some(
          (l: any) => l.channel !== 'in_app' && l.status === 'delivered' && !l.is_simulated
        );
        const hasSimulated = logs.some((l: any) => l.is_simulated);
        const externalDeliveryStatus = computeExternalDeliveryStatus(logs);

        return {
          ...n,
          delivery_logs: logs,
          is_simulated: hasSimulated && !hasLiveExternal,
          external_delivery_status: externalDeliveryStatus,
        };
      });

      res.json({
        success: true,
        notifications,
        pagination: { page, limit, total: count ?? notifications.length },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async markAsRead(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid notification ID format' });
        return;
      }
      const { data, error } = await this.client
        .from('notifications')
        .update({
          status: 'read',
          is_read: true,
          read_at: new Date().toISOString(),
        })
        .eq('id', id)
        .eq('recipient_id', req.user!.id)
        .select('id')
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        res.status(404).json({ success: false, error: 'Notification not found' });
        return;
      }
      res.json({ success: true, message: 'Notification marked as read' });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async getPreferences(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { data, error } = await this.client
        .from('notification_preferences')
        .select('*')
        .eq('user_id', req.user!.id)
        .single();

      if (error && error.code !== 'PGRST116') throw error;

      res.json({
        success: true,
        preferences: data || {
          in_app_enabled: true,
          email_enabled: true,
          whatsapp_enabled: false,
          sms_enabled: false,
          push_enabled: true,
        },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async updatePreferences(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'preferences update body', { forbidMetadataObject: true });

      const parsed = notificationPreferencesSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const p = parsed.data;
      const payload: Record<string, unknown> = {
        user_id: req.user!.id,
        updated_at: new Date().toISOString(),
      };
      if (p.in_app_enabled !== undefined) payload.in_app_enabled = p.in_app_enabled;
      if (p.email_enabled !== undefined) payload.email_enabled = p.email_enabled;
      if (p.whatsapp_enabled !== undefined) payload.whatsapp_enabled = p.whatsapp_enabled;
      if (p.sms_enabled !== undefined) payload.sms_enabled = p.sms_enabled;
      if (p.push_enabled !== undefined) payload.push_enabled = p.push_enabled;
      if (p.quiet_hours_start !== undefined) payload.quiet_hours_start = p.quiet_hours_start;
      if (p.quiet_hours_end !== undefined) payload.quiet_hours_end = p.quiet_hours_end;
      if (p.push_subscription !== undefined) payload.push_subscription = p.push_subscription;

      const { data, error } = await this.client
        .from('notification_preferences')
        .upsert(payload, { onConflict: 'user_id' })
        .select('*')
        .single();

      if (error) throw error;
      res.json({ success: true, preferences: data });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  async getChannelStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const status = notificationManager.getChannelStatus();
      res.json({ success: true, channels: status });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Notification trigger endpoint: Dispatches via the standard non-synthetic application path.
   * Rejects any user-supplied synthetic/test-suppression control fields or untrusted metadata.
   */
  async testTrigger(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'notification trigger body', { forbidMetadataObject: true });

      const { type, channel } = req.body || {};
      const notifType: PublicNotifyUserParams['type'] = type || 'initial_reminder';

      if (!ALLOWED_TRIGGER_TYPES.has(notifType)) {
        res.status(400).json({ success: false, error: `Invalid notification type "${notifType}"` });
        return;
      }

      if (channel !== undefined && !ALLOWED_CHANNELS.has(channel)) {
        res.status(400).json({ success: false, error: `Invalid notification channel "${channel}"` });
        return;
      }

      const result = await notificationManager.notifyUser({
        recipientId: req.user!.id,
        patientId: req.user!.id,
        type: notifType,
        title: `Test Alert: ${notifType.replace(/_/g, ' ').toUpperCase()}`,
        message: `This is a test notification from MediTrack system to verify notification delivery pipeline.`,
        severity: notifType.includes('overdue') ? 'critical' : 'info',
        channelsOverride: channel ? [channel] : undefined,
      });

      res.json({ success: true, result });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }
}

export const notificationController = new NotificationController();

