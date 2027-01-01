import crypto from 'crypto';
import { supabaseAdmin } from '../config/supabase';
import { notificationManager, NotificationManager } from '../notifications/notificationManager';
import { CaretakerPermissionLevel } from '../types';

export interface InviteCaretakerDTO {
  inviteEmail: string;
  invitePhone?: string | null;
  relationshipType?: string;
  permissionLevel: CaretakerPermissionLevel;
  canReceiveOverdueAlerts?: boolean;
  canReceiveMissedAlerts?: boolean;
  canReceiveStockAlerts?: boolean;
  canReceiveDailySummary?: boolean;
  canReceiveWeeklyReports?: boolean;
  canEditMedicines?: boolean;
  canConfirmDoses?: boolean;
  notificationChannels?: string[];
}

function mapCaretakerRpcError(error: any, rpcName: string): Error {
  const msg = String(error?.message || 'Caretaker RPC failed');
  const err: any = new Error(msg);
  if (error?.code === 'PGRST202' || msg.includes(rpcName)) {
    err.message = `Transactional caretaker RPC "${rpcName}" is unavailable until migrations 010 and 011 are applied.`;
    err.statusCode = 503;
    return err;
  }
  if (error?.code === '42501') {
    err.statusCode = 403;
    return err;
  }
  if (error?.code === 'P0002') {
    err.statusCode = 404;
    return err;
  }
  if (error?.code === '23505') {
    err.message = 'An active or pending invitation already exists for this email.';
    err.statusCode = 409;
    return err;
  }
  if (error?.code === '22023') {
    err.statusCode = 400;
    return err;
  }
  err.statusCode = 500;
  return err;
}

export class CaretakerService {
  private client: any;
  private notifier: NotificationManager;

  constructor(deps?: { client?: any; notificationManager?: NotificationManager }) {
    this.client = deps?.client || supabaseAdmin;
    this.notifier = deps?.notificationManager || notificationManager;
  }

  /**
   * Patient invites a caretaker atomically via `invite_caretaker_atomic` (migration 011).
   * Relationship, explicit permissions, and audit log commit together or roll back fully.
   */
  async inviteCaretaker(
    patientId: string,
    data: InviteCaretakerDTO,
    patientName: string,
    patientEmail?: string
  ): Promise<any> {
    const normalizedEmail = data.inviteEmail.trim().toLowerCase();
    if (patientEmail && patientEmail.trim().toLowerCase() === normalizedEmail) {
      const err: any = new Error('You cannot invite yourself as a caretaker.');
      err.statusCode = 400;
      throw err;
    }

    if (typeof this.client.rpc !== 'function') {
      const err: any = new Error(
        'Transactional caretaker RPC "invite_caretaker_atomic" is unavailable until migration 011 is applied.'
      );
      err.statusCode = 503;
      throw err;
    }

    const permissionLevel: CaretakerPermissionLevel = data.permissionLevel || 'primary';
    const isReadOnly = permissionLevel === 'read_only';
    const inviteToken = crypto.randomBytes(24).toString('hex');

    const { data: rpcResult, error: rpcErr } = await this.client.rpc('invite_caretaker_atomic', {
      p_patient_id: patientId,
      p_invite_email: normalizedEmail,
      p_invite_phone: data.invitePhone || null,
      p_relationship_type: data.relationshipType || 'family',
      p_permission_level: permissionLevel,
      p_can_receive_overdue_alerts: data.canReceiveOverdueAlerts ?? true,
      p_can_receive_missed_alerts: data.canReceiveMissedAlerts ?? true,
      p_can_receive_stock_alerts: data.canReceiveStockAlerts ?? true,
      p_can_receive_daily_summary: data.canReceiveDailySummary ?? true,
      p_can_receive_weekly_reports: data.canReceiveWeeklyReports ?? true,
      p_can_edit_medicines: isReadOnly ? false : (data.canEditMedicines ?? false),
      p_can_confirm_doses: isReadOnly ? false : (data.canConfirmDoses ?? true),
      p_notification_channels: data.notificationChannels || ['in_app', 'email'],
      p_invite_token: inviteToken,
    });

    if (rpcErr || !rpcResult) {
      throw mapCaretakerRpcError(rpcErr || new Error('No invitation returned'), 'invite_caretaker_atomic');
    }

    const payload = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
    const relationship = payload?.relationship;
    const permissions = payload?.permissions;
    const existingUserId = payload?.existing_user_id;
    const existingUserActive = Boolean(payload?.existing_user_active);

    if (existingUserId && existingUserActive) {
      await this.notifier
        .notifyUser({
          recipientId: existingUserId,
          patientId,
          type: 'system',
          title: 'Caretaker Invitation',
          message: `${patientName} has invited you to be their caretaker on MediTrack. Review the invitation in your Caretakers page.`,
          severity: 'info',
        })
        .catch(err => {
          console.warn('[CaretakerService] Warning notifying invited caretaker:', err?.message || err);
        });
    }

    return {
      ...relationship,
      caretaker_permissions: permissions ? [permissions] : [],
    };
  }

  /**
   * List caretakers for a patient
   */
  async getPatientCaretakers(patientId: string): Promise<any[]> {
    const { data, error } = await this.client
      .from('patient_caretaker_relationships')
      .select(`
        *,
        caretaker:profiles!patient_caretaker_relationships_caretaker_id_fkey (
          id,
          full_name,
          email,
          phone,
          avatar_url,
          is_active
        ),
        caretaker_permissions (*)
      `)
      .eq('patient_id', patientId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  }

  /**
   * List authorized patients for a caretaker
   */
  async getCaretakerPatients(caretakerId: string): Promise<any[]> {
    const { data, error } = await this.client
      .from('patient_caretaker_relationships')
      .select(`
        id,
        patient_id,
        caretaker_id,
        relationship_type,
        status,
        invited_at,
        responded_at,
        patient:profiles!patient_caretaker_relationships_patient_id_fkey (
          id,
          full_name,
          email,
          phone,
          avatar_url,
          timezone,
          emergency_contact_name,
          emergency_contact_phone,
          is_active
        ),
        caretaker_permissions (*)
      `)
      .eq('caretaker_id', caretakerId)
      .eq('status', 'accepted');

    if (error) throw error;
    return (data || []).filter((r: any) => !r.patient || r.patient.is_active !== false);
  }

  /**
   * List pending invitations addressed to a caretaker email
   */
  async getPendingInvitationsForEmail(email: string): Promise<any[]> {
    const normalizedEmail = email.trim().toLowerCase();
    const { data, error } = await this.client
      .from('patient_caretaker_relationships')
      .select(`
        id,
        patient_id,
        invite_email,
        relationship_type,
        status,
        invited_at,
        patient:profiles!patient_caretaker_relationships_patient_id_fkey (
          id,
          full_name
        ),
        caretaker_permissions (*)
      `)
      .ilike('invite_email', normalizedEmail)
      .eq('status', 'pending')
      .order('invited_at', { ascending: false });

    if (error) throw error;
    return data || [];
  }

  /**
   * Atomically accept an invitation with row locking, email verification, self-link
   * blocking, audit logging, and token rotation via `accept_caretaker_invitation_atomic`
   * (migration 010). Fails closed if the RPC is unavailable.
   */
  async acceptInvitation(inviteToken: string, caretakerUserId: string, caretakerEmail?: string): Promise<any> {
    const trimmedToken = String(inviteToken || '').trim();
    if (!trimmedToken) {
      const err: any = new Error('Invitation token is required');
      err.statusCode = 400;
      throw err;
    }

    const normalizedEmail = String(caretakerEmail || '').trim().toLowerCase();
    if (!normalizedEmail) {
      const err: any = new Error('Caretaker account email is required to accept an invitation');
      err.statusCode = 400;
      throw err;
    }

    if (typeof this.client.rpc !== 'function') {
      const err: any = new Error(
        'Transactional invitation acceptance RPC "accept_caretaker_invitation_atomic" is unavailable until migration 010 is applied.'
      );
      err.statusCode = 503;
      throw err;
    }

    const rotatedToken = crypto.randomBytes(24).toString('hex');
    const { data: updated, error: rpcErr } = await this.client.rpc('accept_caretaker_invitation_atomic', {
      p_invite_token: trimmedToken,
      p_caretaker_user_id: caretakerUserId,
      p_caretaker_email: normalizedEmail,
      p_rotated_token: rotatedToken,
    });

    if (rpcErr || !updated) {
      throw mapCaretakerRpcError(
        rpcErr || new Error('Invitation could not be accepted'),
        'accept_caretaker_invitation_atomic'
      );
    }

    const relationship = Array.isArray(updated) ? updated[0] : updated;

    await this.notifier
      .notifyUser({
        recipientId: relationship.patient_id,
        patientId: relationship.patient_id,
        type: 'system',
        title: 'Caretaker Invitation Accepted',
        message: 'Your caretaker invitation has been accepted.',
        severity: 'info',
      })
      .catch(err => {
        console.warn('[CaretakerService] Warning notifying patient of accepted invitation:', err?.message || err);
      });

    return relationship;
  }

  /**
   * Patient updates permissions atomically via `update_caretaker_permissions_atomic` (migration 011).
   */
  async updatePermissions(
    relationshipId: string,
    patientId: string,
    updates: Partial<InviteCaretakerDTO>
  ): Promise<any> {
    if (typeof this.client.rpc !== 'function') {
      const err: any = new Error(
        'Transactional caretaker RPC "update_caretaker_permissions_atomic" is unavailable until migration 011 is applied.'
      );
      err.statusCode = 503;
      throw err;
    }

    const payload: Record<string, unknown> = {};
    if (updates.permissionLevel !== undefined) payload.permission_level = updates.permissionLevel;
    if (updates.canReceiveOverdueAlerts !== undefined) payload.can_receive_overdue_alerts = updates.canReceiveOverdueAlerts;
    if (updates.canReceiveMissedAlerts !== undefined) payload.can_receive_missed_alerts = updates.canReceiveMissedAlerts;
    if (updates.canReceiveStockAlerts !== undefined) payload.can_receive_stock_alerts = updates.canReceiveStockAlerts;
    if (updates.canReceiveDailySummary !== undefined) payload.can_receive_daily_summary = updates.canReceiveDailySummary;
    if (updates.canReceiveWeeklyReports !== undefined) payload.can_receive_weekly_reports = updates.canReceiveWeeklyReports;
    if (updates.canEditMedicines !== undefined) payload.can_edit_medicines = updates.canEditMedicines;
    if (updates.canConfirmDoses !== undefined) payload.can_confirm_doses = updates.canConfirmDoses;
    if (updates.notificationChannels !== undefined) payload.notification_channels = updates.notificationChannels;

    const { data: perms, error } = await this.client.rpc('update_caretaker_permissions_atomic', {
      p_relationship_id: relationshipId,
      p_patient_id: patientId,
      p_updates: payload,
    });

    if (error || !perms) {
      throw mapCaretakerRpcError(
        error || new Error('Failed to update caretaker permissions'),
        'update_caretaker_permissions_atomic'
      );
    }

    return Array.isArray(perms) ? perms[0] : perms;
  }

  /**
   * Revoke caretaker access atomically, rotate invite token, and record an audit log
   * via `revoke_caretaker_atomic` (migration 011).
   */
  async revokeCaretaker(relationshipId: string, patientId: string): Promise<void> {
    if (typeof this.client.rpc !== 'function') {
      const err: any = new Error(
        'Transactional caretaker RPC "revoke_caretaker_atomic" is unavailable until migration 011 is applied.'
      );
      err.statusCode = 503;
      throw err;
    }

    const rotatedToken = crypto.randomBytes(24).toString('hex');
    const { data, error } = await this.client.rpc('revoke_caretaker_atomic', {
      p_relationship_id: relationshipId,
      p_patient_id: patientId,
      p_rotated_token: rotatedToken,
    });

    if (error || !data) {
      throw mapCaretakerRpcError(
        error || new Error('Failed to revoke caretaker'),
        'revoke_caretaker_atomic'
      );
    }
  }
}

export const caretakerService = new CaretakerService();

