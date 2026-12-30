import { supabaseAdmin } from '../config/supabase';
import { inventoryService, InventoryService } from './inventoryService';
import { scheduleService, ScheduleService } from './scheduleService';
import { notificationManager, NotificationManager } from '../notifications/notificationManager';
import {
  TrustedSyntheticTestCapability,
  isValidTrustedSyntheticCapability,
} from '../notifications/syntheticTestBoundary';
import { ScheduledDose } from '../types';
import { getTodayInTimezone, safeTimezone } from '../utils/timezone';

export class DoseService {
  private client: any;
  private invService: InventoryService;
  private schedService: ScheduleService;
  private notifier: NotificationManager;
  private syntheticCapability?: TrustedSyntheticTestCapability;

  constructor(deps?: {
    client?: any;
    inventoryService?: InventoryService;
    scheduleService?: ScheduleService;
    notificationManager?: NotificationManager;
    syntheticCapability?: TrustedSyntheticTestCapability;
  }) {
    this.client = deps?.client || supabaseAdmin;
    this.invService = deps?.inventoryService || inventoryService;
    this.schedService = deps?.scheduleService || scheduleService;
    this.notifier = deps?.notificationManager || notificationManager;
    this.syntheticCapability = deps?.syntheticCapability;
  }

  /**
   * Retrieves today's scheduled doses for a patient.
   * Automatically ensures doses are generated for today if not already present.
   */
  async getDailyDoses(patientId: string, targetDateStr?: string): Promise<ScheduledDose[]> {
    let targetDate = targetDateStr;
    if (!targetDate) {
      const { data: profile } = await this.client
        .from('profiles')
        .select('timezone')
        .eq('id', patientId)
        .maybeSingle();
      targetDate = getTodayInTimezone(safeTimezone(profile?.timezone));
    }

    // Ensure doses for target date exist
    await this.schedService.generateDailyDoses(patientId, targetDate);

    const { data: doses, error } = await this.client
      .from('scheduled_doses')
      .select(`
        *,
        medicines (
          id,
          name,
          brand_name,
          medicine_type,
          prescribed_dosage,
          units_per_intake,
          frequency,
          food_timing,
          prescribing_doctor_name,
          additional_instructions,
          status,
          medicine_inventory (
            current_stock,
            low_stock_threshold,
            unit_name
          )
        )
      `)
      .eq('patient_id', patientId)
      .eq('scheduled_date', targetDate)
      .order('scheduled_time', { ascending: true });

    if (error) {
      console.error('[DoseService] Error fetching daily doses:', error);
      throw error;
    }

    return (doses || []).map((d: any) => ({
      ...d,
      medicine: d.medicines,
    }));
  }

  /**
   * Mark dose as Taken atomically via `confirm_dose_atomic` (migration 010).
   * Dose confirmation and medication_logs audit trail commit together in one DB
   * transaction, strictly decoupled from stock deduction and caretaker alerts.
   */
  async markAsTaken(doseId: string, performedBy: string, notes?: string): Promise<ScheduledDose> {
    if (typeof this.client.rpc !== 'function') {
      const err: any = new Error(
        'Transactional dose confirmation RPC "confirm_dose_atomic" is unavailable (database RPC client required).'
      );
      err.statusCode = 503;
      throw err;
    }

    const { data: rpcRows, error: rpcErr } = await this.client.rpc('confirm_dose_atomic', {
      p_dose_id: doseId,
      p_performed_by: performedBy,
      p_notes: notes ?? null,
    });

    if (rpcErr || !rpcRows) {
      const msg = String(rpcErr?.message || 'Failed to confirm dose');
      const err: any = new Error(msg);
      if (rpcErr?.code === 'PGRST202' || msg.includes('confirm_dose_atomic')) {
        err.message = 'Transactional dose confirmation RPC "confirm_dose_atomic" is unavailable until migration 010 is applied.';
        err.statusCode = 503;
      } else if (rpcErr?.code === 'P0002') {
        err.message = 'Scheduled dose not found';
        err.statusCode = 404;
      } else if (rpcErr?.code === '42501') {
        err.statusCode = 403;
      } else {
        err.statusCode = 500;
      }
      throw err;
    }

    const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    const transitioned = Boolean(row?.transitioned);

    const { data: enrichedDose, error: fetchErr } = await this.client
      .from('scheduled_doses')
      .select('*, medicines (*)')
      .eq('id', doseId)
      .maybeSingle();

    if (fetchErr || !enrichedDose) {
      const fallback = (row?.dose || {}) as any;
      if (!fallback.id) {
        const err: any = new Error('Scheduled dose not found after confirmation');
        err.statusCode = 404;
        throw err;
      }
      return fallback as ScheduledDose;
    }

    if (!transitioned) {
      console.log(`[DoseService] Dose ${doseId} is already marked as taken.`);
      return {
        ...enrichedDose,
        medicine: (enrichedDose as any).medicines,
      };
    }

    // Stock deduction is strictly decoupled and idempotent (never rolls back dose confirmation)
    const stockDeducted = await this.invService.deductStockForDose(enrichedDose, performedBy);
    if (!stockDeducted) {
      console.warn(`[DoseService] Dose ${doseId} confirmed, stock deduction could not be completed.`);
    }

    // If an overdue alert was already sent, notify caretakers THEN mark notified on success
    if (enrichedDose.caretaker_alert_sent && !enrichedDose.late_confirmation_notified) {
      const notified = await this.sendLateConfirmationToCaretakers(enrichedDose);
      if (notified) {
        const { error: notifyFlagErr } = await this.client
          .from('scheduled_doses')
          .update({ late_confirmation_notified: true })
          .eq('id', doseId);
        if (notifyFlagErr) {
          console.warn('[DoseService] Warning updating late_confirmation_notified:', notifyFlagErr.message);
        }
      }
    }

    return {
      ...enrichedDose,
      medicine: (enrichedDose as any).medicines,
    };
  }

  /**
   * Skip a dose with mandatory reason. Never overwrites a confirmed-taken dose.
   */
  async skipDose(doseId: string, performedBy: string, reason: string): Promise<ScheduledDose> {
    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) {
      const err: any = new Error('A reason is required to skip a scheduled dose');
      err.statusCode = 400;
      throw err;
    }

    const { data: dose, error: fetchErr } = await this.client
      .from('scheduled_doses')
      .select('*')
      .eq('id', doseId)
      .maybeSingle();

    if (fetchErr || !dose) {
      const err: any = new Error('Scheduled dose not found');
      err.statusCode = 404;
      throw err;
    }

    if (dose.status === 'taken') {
      const err: any = new Error('A dose already confirmed as taken cannot be skipped. Use status correction if needed.');
      err.statusCode = 409;
      throw err;
    }

    const previousStatus = dose.status;

    const { data: updatedDose, error: updateErr } = await this.client
      .from('scheduled_doses')
      .update({
        status: 'skipped',
        skip_reason: trimmedReason,
        confirmed_by: performedBy,
      })
      .eq('id', doseId)
      .neq('status', 'taken')
      .select('*, medicines (*)')
      .maybeSingle();

    if (updateErr) {
      throw new Error(`Failed to skip dose: ${updateErr.message}`);
    }
    if (!updatedDose) {
      const err: any = new Error('Dose status changed concurrently and could not be skipped.');
      err.statusCode = 409;
      throw err;
    }

    const { error: logErr } = await this.client.from('medication_logs').insert({
      dose_id: dose.id,
      medicine_id: dose.medicine_id,
      patient_id: dose.patient_id,
      action: 'skipped',
      performed_by: performedBy,
      original_status: previousStatus,
      new_status: 'skipped',
      notes: trimmedReason,
    });
    if (logErr) {
      console.warn('[DoseService] Warning recording skipped medication log:', logErr.message);
    }

    return {
      ...updatedDose,
      medicine: (updatedDose as any).medicines,
    };
  }

  /**
   * Correct dose status (authorized correction with reason and audit log).
   */
  async correctDose(doseId: string, performedBy: string, newStatus: 'pending' | 'taken' | 'skipped' | 'missed', reason: string): Promise<ScheduledDose> {
    const trimmedReason = String(reason || '').trim();
    if (!trimmedReason) {
      const err: any = new Error('A reason is required to correct a dose status');
      err.statusCode = 400;
      throw err;
    }

    const { data: dose, error: fetchErr } = await this.client
      .from('scheduled_doses')
      .select('*')
      .eq('id', doseId)
      .maybeSingle();

    if (fetchErr || !dose) {
      const err: any = new Error('Dose not found');
      err.statusCode = 404;
      throw err;
    }

    const prevStatus = dose.status;
    const { data: updated, error } = await this.client
      .from('scheduled_doses')
      .update({
        status: newStatus,
        confirmed_by: performedBy,
        confirmed_at: newStatus === 'taken' ? (dose.confirmed_at || new Date().toISOString()) : null,
        skip_reason: newStatus === 'skipped' ? trimmedReason : dose.skip_reason,
      })
      .eq('id', doseId)
      .select('*, medicines (*)')
      .single();

    if (error || !updated) throw new Error('Failed to correct dose status');

    // Audit log
    const { error: logErr } = await this.client.from('medication_logs').insert({
      dose_id: dose.id,
      medicine_id: dose.medicine_id,
      patient_id: dose.patient_id,
      action: 'corrected',
      performed_by: performedBy,
      original_status: prevStatus,
      new_status: newStatus,
      notes: `Manual status correction: ${trimmedReason}`,
    });
    if (logErr) {
      console.warn('[DoseService] Warning recording corrected medication log:', logErr.message);
    }

    return {
      ...updated,
      medicine: (updated as any).medicines,
    };
  }

  /**
   * Sends late confirmation update to caretakers
   */
  private async sendLateConfirmationToCaretakers(dose: any): Promise<boolean> {
    const medName = dose.medicines?.name || 'scheduled medication';
    const message = `UPDATE: ${medName} (scheduled for ${dose.scheduled_time}) has been confirmed as TAKEN.`;

    const { data: caretakers, error } = await this.client
      .from('patient_caretaker_relationships')
      .select(`
        caretaker_id,
        caretaker_permissions (
          can_receive_overdue_alerts,
          notification_channels
        )
      `)
      .eq('patient_id', dose.patient_id)
      .eq('status', 'accepted');

    if (error) {
      console.warn('[DoseService] Failed fetching caretakers for late confirmation:', error.message);
      return false;
    }

    if (!caretakers || caretakers.length === 0) return true;

    let allDispatched = true;
    const notifiedCaretakers = new Set<string>();
    for (const c of caretakers) {
      if (!c.caretaker_id || notifiedCaretakers.has(c.caretaker_id)) continue;
      const rawPerms = (c as any).caretaker_permissions;
      const perms = Array.isArray(rawPerms) ? rawPerms[0] : rawPerms;
      if (perms?.can_receive_overdue_alerts === false) continue;

      notifiedCaretakers.add(c.caretaker_id);
      const payload = {
        recipientId: c.caretaker_id,
        patientId: dose.patient_id,
        doseId: dose.id,
        medicineId: dose.medicine_id,
        type: 'caretaker_late_confirmation' as const,
        title: 'Medication Dose Confirmed',
        message,
        severity: 'info' as const,
        channelsOverride: perms?.notification_channels,
      };

      try {
        if (this.syntheticCapability && isValidTrustedSyntheticCapability(this.syntheticCapability)) {
          await this.notifier.notifySyntheticTest(payload, this.syntheticCapability);
        } else {
          await this.notifier.notifyUser(payload);
        }
      } catch (err: any) {
        allDispatched = false;
        console.warn('[DoseService] Late confirmation dispatch failed:', err?.message || err);
      }
    }
    return allDispatched;
  }
}

export const doseService = new DoseService();

