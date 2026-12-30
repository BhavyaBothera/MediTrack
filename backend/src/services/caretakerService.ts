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

export class CaretakerService {
  private client: any;
  private notifier: NotificationManager;

  constructor(deps?: { client?: any; notificationManager?: NotificationManager }) {
    this.client = deps?.client || supabaseAdmin;
    this.notifier = deps?.notificationManager || notificationManager;
  }

  /**
   * Patient invites a caretaker with explicit permission scoping.
   */
  async inviteCaretaker(
    patientId: string,
    data: InviteCaretakerDTO,
    patientName: string,
    patientEmail?: string
  ): Promise<any> {
    const normalizedEmail = data.inviteEmail.trim().toLowerCase();
    if (patientEmail && patientEmail.trim().toLowerCase() === normalizedEmail) {
      throw new Error('You cannot invite yourself as a caretaker.');
    }

    // Prevent duplicate pending or active relationship for same email
    const { data: existingRel } = await this.client
      .from('patient_caretaker_relationships')
      .select('id, status')
      .eq('patient_id', patientId)
      .ilike('invite_email', normalizedEmail)
      .in('status', ['pending', 'accepted'])
      .maybeSingle();

    if (existingRel) {
      throw new Error(
        existingRel.status === 'accepted'
          ? 'This caretaker already has active access.'
          : 'A pending invitation already exists for this email.'
      );
    }

    // Check if caretaker profile already exists for this email
    const { data: existingUser } = await this.client
      .from('profiles')
      .select('id, is_active')
      .ilike('email', normalizedEmail)
      .maybeSingle();

    if (existingUser?.id === patientId) {
      throw new Error('You cannot invite yourself as a caretaker.');
    }

    const permissionLevel: CaretakerPermissionLevel = data.permissionLevel || 'primary';
    const isReadOnly = permissionLevel === 'read_only';

    const { data: relationship, error: relError } = await this.client
      .from('patient_caretaker_relationships')
      .insert({
        patient_id: patientId,
        caretaker_id: existingUser?.id || null,
        invite_email: normalizedEmail,
        invite_phone: data.invitePhone || null,
        relationship_type: data.relationshipType || 'family',
        status: 'pending',
      })
      .select('*')
      .single();

    if (relError || !relationship) {
      throw new Error(`Failed to create caretaker invite: ${relError?.message || 'Unknown error'}`);
    }

    // Insert permissions (fail closed & roll back relationship if permissions fail)
    const { data: permissions, error: permError } = await this.client
      .from('caretaker_permissions')
      .insert({
        relationship_id: relationship.id,
        permission_level: permissionLevel,
        can_receive_overdue_alerts: data.canReceiveOverdueAlerts ?? true,
        can_receive_missed_alerts: data.canReceiveMissedAlerts ?? true,
        can_receive_stock_alerts: data.canReceiveStockAlerts ?? true,
        can_receive_daily_summary: data.canReceiveDailySummary ?? true,
        can_receive_weekly_reports: data.canReceiveWeeklyReports ?? true,
        can_edit_medicines: isReadOnly ? false : (data.canEditMedicines ?? false),
        can_confirm_doses: isReadOnly ? false : (data.canConfirmDoses ?? true),
        notification_channels: data.notificationChannels || ['in_app', 'email'],
      })
      .select('*')
      .single();

    if (permError) {
      await this.client
        .from('patient_caretaker_relationships')
        .delete()
        .eq('id', relationship.id);
      throw new Error(`Failed to initialize caretaker permissions: ${permError.message}`);
    }

    if (existingUser?.id && existingUser.is_active !== false) {
      await this.notifier.notifyUser({
        recipientId: existingUser.id,
        patientId,
        type: 'system',
        title: 'Caretaker Invitation',
        message: `${patientName} has invited you to be their caretaker on MediTrack. Review the invitation in your Caretakers page.`,
        severity: 'info',
      });
    }

    return { ...relationship, caretaker_permissions: permissions ? [permissions] : [] };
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
      const msg = String(rpcErr?.message || 'Invitation could not be accepted');
      const err: any = new Error(msg);
      if (rpcErr?.code === 'PGRST202' || msg.includes('accept_caretaker_invitation_atomic')) {
        err.message =
          'Transactional invitation acceptance RPC "accept_caretaker_invitation_atomic" is unavailable until migration 010 is applied.';
        err.statusCode = 503;
      } else if (rpcErr?.code === 'P0002') {
        err.statusCode = 404;
      } else if (rpcErr?.code === '42501') {
        err.statusCode = 403;
      } else if (rpcErr?.code === '22023') {
        err.statusCode = 400;
      } else {
        err.statusCode = 500;
      }
      throw err;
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
   * Patient updates permissions on an existing relationship.
   */
  async updatePermissions(
    relationshipId: string,
    patientId: string,
    updates: Partial<InviteCaretakerDTO>
  ): Promise<any> {
    const { data: rel, error: relErr } = await this.client
      .from('patient_caretaker_relationships')
      .select('id, status')
      .eq('id', relationshipId)
      .eq('patient_id', patientId)
      .maybeSingle();

    if (relErr || !rel) {
      const notFound: any = new Error('Caretaker relationship not found');
      notFound.statusCode = 404;
      throw notFound;
    }

    if (rel.status === 'revoked') {
      const err: any = new Error('Cannot update permissions for a revoked caretaker');
      err.statusCode = 400;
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

    if (updates.permissionLevel === 'read_only') {
      payload.can_edit_medicines = false;
      payload.can_confirm_doses = false;
    }

    const { data: perms, error } = await this.client
      .from('caretaker_permissions')
      .update(payload)
      .eq('relationship_id', relationshipId)
      .select('*')
      .single();

    if (error) throw error;
    return perms;
  }

  /**
   * Revoke caretaker access immediately, rotate invite token, and record an audit event.
   */
  async revokeCaretaker(relationshipId: string, patientId: string): Promise<void> {
    const rotatedToken = crypto.randomBytes(24).toString('hex');
    const { data, error } = await this.client
      .from('patient_caretaker_relationships')
      .update({
        status: 'revoked',
        invite_token: rotatedToken,
        responded_at: new Date().toISOString(),
      })
      .eq('id', relationshipId)
      .eq('patient_id', patientId)
      .select('id, caretaker_id')
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      const notFound: any = new Error('Caretaker relationship not found or access denied');
      notFound.statusCode = 404;
      throw notFound;
    }

    const { error: auditErr } = await this.client.from('audit_logs').insert({
      user_id: patientId,
      action: 'revoke_caretaker',
      entity_type: 'patient_caretaker_relationship',
      entity_id: data.id,
      new_values: { status: 'revoked', caretaker_id: data.caretaker_id ?? null },
    });
    if (auditErr) {
      console.warn('[CaretakerService] Warning writing revoke_caretaker audit log:', auditErr.message);
    }
  }
}

export const caretakerService = new CaretakerService();

