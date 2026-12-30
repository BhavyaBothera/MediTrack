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
   * Accept an invitation with explicit pending-status, self-link, and email verification.
   * Rotates invite_token upon acceptance so tokens cannot be replayed.
   */
  async acceptInvitation(inviteToken: string, caretakerUserId: string, caretakerEmail?: string): Promise<any> {
    const trimmedToken = String(inviteToken || '').trim();
    if (!trimmedToken) {
      throw new Error('Invitation token is required');
    }

    const { data: rel, error } = await this.client
      .from('patient_caretaker_relationships')
      .select('*')
      .eq('invite_token', trimmedToken)
      .maybeSingle();

    if (error || !rel) {
      throw new Error('Invalid or expired invitation token');
    }

    if (rel.status !== 'pending') {
      throw new Error(`Invitation is no longer pending (current status: ${rel.status})`);
    }

    if (rel.patient_id === caretakerUserId) {
      throw new Error('You cannot accept your own caretaker invitation');
    }

    if (caretakerEmail && rel.invite_email && rel.invite_email.trim().toLowerCase() !== caretakerEmail.trim().toLowerCase()) {
      throw new Error('This invitation was issued to a different email address');
    }

    const rotatedToken = crypto.randomBytes(24).toString('hex');
    const { data: updated, error: updateErr } = await this.client
      .from('patient_caretaker_relationships')
      .update({
        caretaker_id: caretakerUserId,
        status: 'accepted',
        responded_at: new Date().toISOString(),
        invite_token: rotatedToken,
      })
      .eq('id', rel.id)
      .eq('status', 'pending')
      .select('id, patient_id, caretaker_id, relationship_type, status, invited_at, responded_at')
      .maybeSingle();

    if (updateErr || !updated) {
      throw new Error('Invitation could not be accepted (it may have already been processed or revoked)');
    }

    await this.notifier.notifyUser({
      recipientId: rel.patient_id,
      patientId: rel.patient_id,
      type: 'system',
      title: 'Caretaker Invitation Accepted',
      message: 'Your caretaker invitation has been accepted.',
      severity: 'info',
    });

    return updated;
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
   * Revoke caretaker access immediately and rotate invite token.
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
      .select('id')
      .maybeSingle();

    if (error) throw error;
    if (!data) {
      const notFound: any = new Error('Caretaker relationship not found or access denied');
      notFound.statusCode = 404;
      throw notFound;
    }
  }
}

export const caretakerService = new CaretakerService();

