import { supabaseAdmin } from '../config/supabase';
import { scheduleService } from './scheduleService';
import { Medicine, MedicineType, FoodTiming, Frequency } from '../types';

export interface CreateMedicineDTO {
  name: string;
  brand_name?: string | null;
  medicine_type: MedicineType;
  prescribed_dosage: string;
  units_per_intake?: number;
  frequency: Frequency;
  food_timing: FoodTiming;
  start_date?: string;
  end_date?: string | null;
  doctor_id?: string | null;
  prescribing_doctor_name?: string | null;
  prescription_reference?: string | null;
  prescription_id?: string | null;
  additional_instructions?: string | null;
  initial_stock?: number;
  low_stock_threshold?: number;
  schedules: Array<{
    scheduled_time: string; // HH:mm or HH:mm:ss
    dose_quantity?: number;
    days_of_week?: number[];
    grace_period_minutes?: number;
  }>;
}

function mapMedicineRpcError(error: any, rpcName: string): Error {
  const msg = String(error?.message || 'Database RPC failed');
  const err: any = new Error(msg);
  if (error?.code === 'PGRST202' || msg.includes(rpcName)) {
    err.message = `Transactional medicine RPC "${rpcName}" is unavailable until migration 010 is applied.`;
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
  if (error?.code === '22023') {
    err.statusCode = 400;
    return err;
  }
  err.statusCode = 500;
  return err;
}

function normalizeSchedulesForRpc(schedules: CreateMedicineDTO['schedules'] | undefined) {
  if (!Array.isArray(schedules)) return [];
  return schedules.map(s => ({
    scheduled_time: s.scheduled_time.length === 5 ? `${s.scheduled_time}:00` : s.scheduled_time,
    dose_quantity: s.dose_quantity,
    days_of_week: Array.isArray(s.days_of_week) && s.days_of_week.length > 0 ? s.days_of_week : [1, 2, 3, 4, 5, 6, 7],
    grace_period_minutes: s.grace_period_minutes ?? 30,
  }));
}

export class MedicineService {
  /**
   * Atomically creates a medicine, its schedules, initial inventory, and audit entry
   * via `create_medicine_atomic` (migration 010). Fails closed if the RPC is unavailable.
   */
  async createMedicine(patientId: string, data: CreateMedicineDTO, performedBy: string): Promise<Medicine> {
    const startDate = data.start_date || new Date().toISOString().split('T')[0];
    if (data.end_date && data.end_date < startDate) {
      const err: any = new Error('End date cannot be earlier than start date.');
      err.statusCode = 400;
      throw err;
    }

    const medicinePayload: Record<string, unknown> = {
      name: data.name,
      brand_name: data.brand_name ?? null,
      medicine_type: data.medicine_type || 'tablet',
      prescribed_dosage: data.prescribed_dosage,
      units_per_intake: data.units_per_intake ?? 1,
      frequency: data.frequency || 'once_daily',
      food_timing: data.food_timing || 'after_food',
      start_date: startDate,
      end_date: data.end_date ?? null,
      doctor_id: data.doctor_id ?? null,
      prescribing_doctor_name: data.prescribing_doctor_name ?? null,
      prescription_reference: data.prescription_reference ?? null,
      prescription_id: data.prescription_id ?? null,
      additional_instructions: data.additional_instructions ?? null,
    };

    const schedulesPayload = normalizeSchedulesForRpc(data.schedules);

    const { data: med, error: rpcError } = await supabaseAdmin.rpc('create_medicine_atomic', {
      p_patient_id: patientId,
      p_performed_by: performedBy,
      p_medicine: medicinePayload,
      p_schedules: schedulesPayload,
      p_initial_stock: data.initial_stock ?? 0,
      p_low_stock_threshold: data.low_stock_threshold ?? 10,
    });

    if (rpcError || !med) {
      throw mapMedicineRpcError(rpcError || new Error('No medicine row returned'), 'create_medicine_atomic');
    }

    const createdMed = (Array.isArray(med) ? med[0] : med) as Medicine;

    if (schedulesPayload.length > 0) {
      // Dose generation is idempotent and also runs on schedule reads and daily cron.
      await scheduleService.generateDailyDoses(patientId).catch(err => {
        console.warn('[MedicineService] Warning generating today doses for new medicine:', err.message);
      });
    }

    return createdMed;
  }

  /**
   * Get medicines for a patient with schedules and inventory info
   */
  async getMedicines(patientId: string, filter?: { status?: string; search?: string }): Promise<any[]> {
    let query = supabaseAdmin
      .from('medicines')
      .select(`
        *,
        doctors (id, name, specialization, clinic_hospital, phone),
        medication_schedules (*),
        medicine_inventory (*)
      `)
      .eq('patient_id', patientId)
      .order('created_at', { ascending: false });

    if (filter?.status && filter.status !== 'all') {
      query = query.eq('status', filter.status);
    }

    if (filter?.search) {
      const cleaned = filter.search.replace(/[%_,()]/g, '').trim().slice(0, 100);
      if (cleaned) {
        query = query.ilike('name', `%${cleaned}%`);
      }
    }

    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  }

  /**
   * Get single medicine by ID
   */
  async getMedicineById(medicineId: string): Promise<any> {
    const { data, error } = await supabaseAdmin
      .from('medicines')
      .select(`
        *,
        doctors (id, name, specialization, clinic_hospital, phone),
        medication_schedules (*),
        medicine_inventory (*)
      `)
      .eq('id', medicineId)
      .maybeSingle();

    if (error || !data) {
      const err: any = new Error('Medicine not found');
      err.statusCode = 404;
      throw err;
    }
    return data;
  }

  /**
   * Atomically update a medicine and optionally replace active schedules (soft-deactivating
   * old schedules so historical scheduled_doses remain intact) via
   * `update_medicine_with_schedules_atomic` (migration 010).
   */
  async updateMedicine(medicineId: string, data: Partial<CreateMedicineDTO>, performedBy: string): Promise<Medicine> {
    const updatesPayload: Record<string, unknown> = {};
    if (data.name !== undefined) updatesPayload.name = data.name;
    if (data.brand_name !== undefined) updatesPayload.brand_name = data.brand_name;
    if (data.medicine_type !== undefined) updatesPayload.medicine_type = data.medicine_type;
    if (data.prescribed_dosage !== undefined) updatesPayload.prescribed_dosage = data.prescribed_dosage;
    if (data.units_per_intake !== undefined) updatesPayload.units_per_intake = data.units_per_intake;
    if (data.frequency !== undefined) updatesPayload.frequency = data.frequency;
    if (data.food_timing !== undefined) updatesPayload.food_timing = data.food_timing;
    if (data.start_date !== undefined) updatesPayload.start_date = data.start_date;
    if (data.end_date !== undefined) updatesPayload.end_date = data.end_date;
    if (data.doctor_id !== undefined) updatesPayload.doctor_id = data.doctor_id;
    if (data.prescribing_doctor_name !== undefined) updatesPayload.prescribing_doctor_name = data.prescribing_doctor_name;
    if (data.prescription_reference !== undefined) updatesPayload.prescription_reference = data.prescription_reference;
    if (data.prescription_id !== undefined) updatesPayload.prescription_id = data.prescription_id;
    if (data.additional_instructions !== undefined) updatesPayload.additional_instructions = data.additional_instructions;

    const replaceSchedules = Array.isArray(data.schedules);
    const schedulesPayload = replaceSchedules ? normalizeSchedulesForRpc(data.schedules) : [];

    const { data: updated, error: rpcError } = await supabaseAdmin.rpc(
      'update_medicine_with_schedules_atomic',
      {
        p_medicine_id: medicineId,
        p_performed_by: performedBy,
        p_updates: updatesPayload,
        p_replace_schedules: replaceSchedules,
        p_schedules: schedulesPayload,
      }
    );

    if (rpcError || !updated) {
      throw mapMedicineRpcError(
        rpcError || new Error('No updated medicine row returned'),
        'update_medicine_with_schedules_atomic'
      );
    }

    const updatedMed = (Array.isArray(updated) ? updated[0] : updated) as Medicine;

    if (replaceSchedules) {
      await scheduleService.generateDailyDoses(updatedMed.patient_id).catch(err => {
        console.warn('[MedicineService] Warning syncing today doses on update:', err.message);
      });
    }

    return updatedMed;
  }

  /**
   * Discontinue medicine (safe soft-discontinuation preserving history)
   */
  async discontinueMedicine(medicineId: string, reason: string, performedBy: string): Promise<Medicine> {
    const { data: existing } = await supabaseAdmin
      .from('medicines')
      .select('*')
      .eq('id', medicineId)
      .maybeSingle();

    if (!existing) {
      const err: any = new Error('Medicine not found');
      err.statusCode = 404;
      throw err;
    }

    const now = new Date().toISOString();
    const { data: updated, error } = await supabaseAdmin
      .from('medicines')
      .update({
        status: 'discontinued',
        discontinued_at: now,
        discontinuation_reason: reason?.trim() || 'Discontinued by user/prescriber',
      })
      .eq('id', medicineId)
      .select('*')
      .single();

    if (error || !updated) throw new Error(`Failed to discontinue medicine: ${error?.message}`);

    // Deactivate schedules so future doses are not generated
    const { error: schedErr } = await supabaseAdmin
      .from('medication_schedules')
      .update({ is_active: false })
      .eq('medicine_id', medicineId);
    if (schedErr) {
      throw new Error(`Medicine discontinued, but failed to deactivate future schedules: ${schedErr.message}`);
    }

    await supabaseAdmin.from('audit_logs').insert({
      user_id: performedBy,
      action: 'discontinue_medicine',
      entity_type: 'medicine',
      entity_id: medicineId,
      old_values: { status: existing.status },
      new_values: { status: updated.status, reason: updated.discontinuation_reason },
    });

    return updated;
  }
}

export const medicineService = new MedicineService();

