import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { authorizePatientAccess } from '../middleware/rbac';
import { supabaseAdmin } from '../config/supabase';
import { doctorSchema, isValidUuid, updateDoctorSchema } from '../utils/validation';

/**
 * Doctors Directory Controller
 *
 * Access semantics mirror migration 008/010 RLS on `public.doctors`:
 *   - SELECT: owning patient or accepted caretaker (with active profile).
 *   - INSERT / UPDATE / DELETE: owning patient only.
 * Deleting a doctor preserves medication/prescription history (`ON DELETE SET NULL`).
 */
export class DoctorController {
  async listDoctors(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user?.id;
      if (!patientId || !isValidUuid(patientId)) {
        res.status(400).json({ success: false, error: 'Valid patientId is required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const search = typeof req.query.search === 'string' ? req.query.search.replace(/[%_,()]/g, '').trim().slice(0, 100) : '';

      let query = supabaseAdmin
        .from('doctors')
        .select('id, patient_id, name, specialization, clinic_hospital, phone, email, address, notes, created_at, updated_at')
        .eq('patient_id', patientId)
        .order('name', { ascending: true });

      if (search) {
        query = query.or(`name.ilike.%${search}%,specialization.ilike.%${search}%,clinic_hospital.ilike.%${search}%`);
      }

      const { data, error } = await query;
      if (error) throw error;

      res.json({ success: true, doctors: data || [] });
    } catch (err: any) {
      console.error('[DoctorController.listDoctors]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to load doctors directory' });
    }
  }

  async getDoctor(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid doctor ID format' });
        return;
      }

      const { data: doctor, error } = await supabaseAdmin
        .from('doctors')
        .select('id, patient_id, name, specialization, clinic_hospital, phone, email, address, notes, created_at, updated_at')
        .eq('id', id)
        .maybeSingle();

      if (error) throw error;
      if (!doctor) {
        res.status(404).json({ success: false, error: 'Doctor not found' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, doctor.patient_id);
      if (!authorized) return;

      res.json({ success: true, doctor });
    } catch (err: any) {
      console.error('[DoctorController.getDoctor]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to load doctor details' });
    }
  }

  async createDoctor(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const parsed = doctorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const targetPatientId = parsed.data.patientId || req.user!.id;
      if (targetPatientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          error: 'Forbidden: Only the patient may add doctors to their directory.',
        });
        return;
      }

      const { data: doctor, error } = await supabaseAdmin
        .from('doctors')
        .insert({
          patient_id: req.user!.id,
          name: parsed.data.name,
          specialization: parsed.data.specialization ?? null,
          clinic_hospital: parsed.data.clinic_hospital ?? null,
          phone: parsed.data.phone ?? null,
          email: parsed.data.email ?? null,
          address: parsed.data.address ?? null,
          notes: parsed.data.notes ?? null,
        })
        .select('id, patient_id, name, specialization, clinic_hospital, phone, email, address, notes, created_at, updated_at')
        .single();

      if (error || !doctor) throw error || new Error('Failed to create doctor');

      res.status(201).json({ success: true, doctor });
    } catch (err: any) {
      console.error('[DoctorController.createDoctor]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to add doctor' });
    }
  }

  async updateDoctor(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid doctor ID format' });
        return;
      }

      const parsed = updateDoctorSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from('doctors')
        .select('id, patient_id')
        .eq('id', id)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!existing) {
        res.status(404).json({ success: false, error: 'Doctor not found' });
        return;
      }

      if (existing.patient_id !== req.user!.id) {
        res.status(403).json({
          success: false,
          error: 'Forbidden: Only the patient may edit their doctors directory.',
        });
        return;
      }

      const updates: Record<string, unknown> = {};
      if (parsed.data.name !== undefined) updates.name = parsed.data.name;
      if (parsed.data.specialization !== undefined) updates.specialization = parsed.data.specialization;
      if (parsed.data.clinic_hospital !== undefined) updates.clinic_hospital = parsed.data.clinic_hospital;
      if (parsed.data.phone !== undefined) updates.phone = parsed.data.phone;
      if (parsed.data.email !== undefined) updates.email = parsed.data.email;
      if (parsed.data.address !== undefined) updates.address = parsed.data.address;
      if (parsed.data.notes !== undefined) updates.notes = parsed.data.notes;

      if (Object.keys(updates).length === 0) {
        res.status(400).json({ success: false, error: 'No updatable doctor fields provided' });
        return;
      }

      const { data: doctor, error } = await supabaseAdmin
        .from('doctors')
        .update(updates)
        .eq('id', id)
        .eq('patient_id', req.user!.id)
        .select('id, patient_id, name, specialization, clinic_hospital, phone, email, address, notes, created_at, updated_at')
        .single();

      if (error || !doctor) throw error || new Error('Failed to update doctor');

      res.json({ success: true, doctor });
    } catch (err: any) {
      console.error('[DoctorController.updateDoctor]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to update doctor' });
    }
  }

  async deleteDoctor(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid doctor ID format' });
        return;
      }

      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from('doctors')
        .select('id, patient_id')
        .eq('id', id)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!existing) {
        res.status(404).json({ success: false, error: 'Doctor not found' });
        return;
      }

      if (existing.patient_id !== req.user!.id) {
        res.status(403).json({
          success: false,
          error: 'Forbidden: Only the patient may remove doctors from their directory.',
        });
        return;
      }

      const { error } = await supabaseAdmin
        .from('doctors')
        .delete()
        .eq('id', id)
        .eq('patient_id', req.user!.id);

      if (error) throw error;

      res.json({ success: true, message: 'Doctor removed. Associated medicine history is preserved.' });
    } catch (err: any) {
      console.error('[DoctorController.deleteDoctor]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to remove doctor' });
    }
  }
}

export const doctorController = new DoctorController();

