import { supabaseAdmin } from '../config/supabase';
import { inventoryService } from './inventoryService';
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

export class MedicineService {
  private async verifyPrescriptionOwnership(prescriptionId: string, patientId: string): Promise<void> {
    const { data: pres, error } = await supabaseAdmin
      .from('prescriptions')
      .select('id, patient_id, status')
      .eq('id', prescriptionId)
      .maybeSingle();

    if (error || !pres || pres.patient_id !== patientId) {
      const err: any = new Error('Referenced prescription was not found for this patient.');
      err.statusCode = 400;
      throw err;
    }
    if (pres.status === 'revoked') {
      const err: any = new Error('Cannot link a medicine to a revoked prescription.');
      err.statusCode = 400;
      throw err;
    }
  }

  /**
   * Add a new medicine with schedules and inventory
   */
  async createMedicine(patientId: string, data: CreateMedicineDTO, performedBy: string): Promise<Medicine> {
    const startDate = data.start_date || new Date().toISOString().split('T')[0];
    if (data.end_date && data.end_date < startDate) {
      const err: any = new Error('End date cannot be earlier than start date.');
      err.statusCode = 400;
      throw err;
    }

    if (data.prescription_id) {
      await this.verifyPrescriptionOwnership(data.prescription_id, patientId);
    }

    const insertPayload: Record<string, unknown> = {
      patient_id: patientId,
      name: data.name,
      brand_name: data.brand_name || null,
      medicine_type: data.medicine_type || 'tablet',
      prescribed_dosage: data.prescribed_dosage,
      units_per_intake: data.units_per_intake ?? 1,
      frequency: data.frequency || 'once_daily',
      food_timing: data.food_timing || 'after_food',
      start_date: startDate,
      end_date: data.end_date || null,
      prescribing_doctor_name: data.prescribing_doctor_name || null,
      prescription_reference: data.prescription_reference || null,
      additional_instructions: data.additional_instructions || null,
      status: 'active',
    };
    if (data.prescription_id) {
      insertPayload.prescription_id = data.prescription_id;
    }

    // 1. Insert medicine record
    const { data: med, error: medError } = await supabaseAdmin
      .from('medicines')
      .insert(insertPayload)
      .select('*')
      .single();

    if (medError || !med) {
      throw new Error(`Failed to create medicine: ${medError?.message}`);
    }

    // 2. Insert schedules (cleanly fail & keep consistent)
    if (data.schedules && data.schedules.length > 0) {
      const scheduleRows = data.schedules.map(s => {
        const time = s.scheduled_time.length === 5 ? `${s.scheduled_time}:00` : s.scheduled_time;
        return {
          medicine_id: med.id,
          patient_id: patientId,
          scheduled_time: time,
          dose_quantity: s.dose_quantity ?? data.units_per_intake ?? 1,
          days_of_week: s.days_of_week || [1, 2, 3, 4, 5, 6, 7],
          reminder_lead_minutes: 0,
          follow_up_reminder_minutes: 15,
          grace_period_minutes: s.grace_period_minutes ?? 30,
          is_active: true,
        };
      });

      const { error: schedInsertErr } = await supabaseAdmin.from('medication_schedules').insert(scheduleRows);
      if (schedInsertErr) {
        await supabaseAdmin.from('medicines').delete().eq('id', med.id);
        throw new Error(`Failed to save medication schedules: ${schedInsertErr.message}`);
      }

      await scheduleService.generateDailyDoses(patientId).catch(err => {
        console.warn('[MedicineService] Warning generating today doses for new medicine:', err.message);
      });
    }

    // 3. Initialize inventory
    await inventoryService.getOrCreateInventory(
      med.id,
      patientId,
      data.initial_stock ?? 0,
      data.low_stock_threshold ?? 10,
      med.medicine_type === 'syrup' ? 'ml' : 'tablets'
    );

    // 4. Audit log
    const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
      user_id: performedBy,
      action: 'create_medicine',
      entity_type: 'medicine',
      entity_id: med.id,
      new_values: { name: med.name, prescribed_dosage: med.prescribed_dosage, status: med.status },
    });
    if (auditErr) {
      console.warn('[MedicineService] Audit log insert warning:', auditErr.message);
    }

    return med;
  }

  /**
   * Get medicines for a patient with schedules and inventory info
   */
  async getMedicines(patientId: string, filter?: { status?: string; search?: string }): Promise<any[]> {
    let query = supabaseAdmin
      .from('medicines')
      .select(`
        *,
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
   * Update existing medicine and safely replace active schedules only after new inserts succeed.
   */
  async updateMedicine(medicineId: string, data: Partial<CreateMedicineDTO>, performedBy: string): Promise<Medicine> {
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

    const nextStart = data.start_date ?? existing.start_date;
    const nextEnd = data.end_date === undefined ? existing.end_date : data.end_date;
    if (nextEnd && nextStart && nextEnd < nextStart) {
      const err: any = new Error('End date cannot be earlier than start date.');
      err.statusCode = 400;
      throw err;
    }

    if (data.prescription_id) {
      await this.verifyPrescriptionOwnership(data.prescription_id, existing.patient_id);
    }

    const updateFields: Record<string, unknown> = {};
    if (data.name !== undefined) updateFields.name = data.name;
    if (data.brand_name !== undefined) updateFields.brand_name = data.brand_name;
    if (data.medicine_type !== undefined) updateFields.medicine_type = data.medicine_type;
    if (data.prescribed_dosage !== undefined) updateFields.prescribed_dosage = data.prescribed_dosage;
    if (data.units_per_intake !== undefined) updateFields.units_per_intake = data.units_per_intake;
    if (data.frequency !== undefined) updateFields.frequency = data.frequency;
    if (data.food_timing !== undefined) updateFields.food_timing = data.food_timing;
    if (data.start_date !== undefined) updateFields.start_date = data.start_date;
    if (data.end_date !== undefined) updateFields.end_date = data.end_date;
    if (data.prescribing_doctor_name !== undefined) updateFields.prescribing_doctor_name = data.prescribing_doctor_name;
    if (data.prescription_reference !== undefined) updateFields.prescription_reference = data.prescription_reference;
    if (data.prescription_id !== undefined) updateFields.prescription_id = data.prescription_id;
    if (data.additional_instructions !== undefined) updateFields.additional_instructions = data.additional_instructions;

    const { data: updated, error } = await supabaseAdmin
      .from('medicines')
      .update(updateFields)
      .eq('id', medicineId)
      .select('*')
      .single();

    if (error || !updated) throw new Error(`Failed to update medicine: ${error?.message}`);

    if (data.schedules) {
      const { data: oldSchedules } = await supabaseAdmin
        .from('medication_schedules')
        .select('id')
        .eq('medicine_id', medicineId)
        .eq('is_active', true);

      const oldIds = (oldSchedules || []).map((s: any) => s.id);

      // Insert new schedules first so existing active schedules are never orphaned on error
      let insertedIds: string[] = [];
      if (data.schedules.length > 0) {
        const newSchedules = data.schedules.map(s => {
          const time = s.scheduled_time.length === 5 ? `${s.scheduled_time}:00` : s.scheduled_time;
          return {
            medicine_id: medicineId,
            patient_id: existing.patient_id,
            scheduled_time: time,
            dose_quantity: s.dose_quantity ?? updated.units_per_intake ?? 1,
            days_of_week: s.days_of_week || [1, 2, 3, 4, 5, 6, 7],
            reminder_lead_minutes: 0,
            follow_up_reminder_minutes: 15,
            grace_period_minutes: s.grace_period_minutes ?? 30,
            is_active: true,
          };
        });

        const { data: inserted, error: insertErr } = await supabaseAdmin
          .from('medication_schedules')
          .insert(newSchedules)
          .select('id');

        if (insertErr) {
          throw new Error(`Failed to update schedules: ${insertErr.message}`);
        }
        insertedIds = (inserted || []).map((s: any) => s.id);
      }

      if (oldIds.length > 0) {
        const { error: deactErr } = await supabaseAdmin
          .from('medication_schedules')
          .update({ is_active: false })
          .in('id', oldIds);

        if (deactErr && insertedIds.length > 0) {
          await supabaseAdmin.from('medication_schedules').delete().in('id', insertedIds);
          throw new Error(`Failed to deactivate old schedules: ${deactErr.message}`);
        }
      }

      await scheduleService.generateDailyDoses(existing.patient_id).catch(err => {
        console.warn('[MedicineService] Warning syncing today doses on update:', err.message);
      });
    }

    const { error: auditErr } = await supabaseAdmin.from('audit_logs').insert({
      user_id: performedBy,
      action: 'update_medicine',
      entity_type: 'medicine',
      entity_id: medicineId,
      old_values: { name: existing.name, prescribed_dosage: existing.prescribed_dosage, status: existing.status },
      new_values: { name: updated.name, prescribed_dosage: updated.prescribed_dosage, status: updated.status },
    });
    if (auditErr) {
      console.warn('[MedicineService] Audit log insert warning:', auditErr.message);
    }

    return updated;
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

