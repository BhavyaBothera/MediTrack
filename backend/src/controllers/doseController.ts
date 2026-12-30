import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { doseService } from '../services/doseService';
import { authorizePatientAccess } from '../middleware/rbac';
import { supabaseAdmin } from '../config/supabase';
import {
  assertNoSyntheticControlFields,
  UntrustedSyntheticControlError,
} from '../notifications/syntheticTestBoundary';
import { DATE_YYYYMMDD_REGEX, isValidUuid, parsePagination } from '../utils/validation';

const ALLOWED_DOSE_STATUSES = new Set(['pending', 'taken', 'overdue', 'missed', 'skipped']);

export class DoseController {
  /**
   * Get today's medication schedule and doses
   */
  async getDailyDoses(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user?.id;
      if (!patientId) {
        res.status(400).json({ success: false, error: 'Patient ID is required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const dateStr = req.query.date ? String(req.query.date).trim() : undefined;
      if (dateStr && !DATE_YYYYMMDD_REGEX.test(dateStr)) {
        res.status(400).json({ success: false, error: 'date must use YYYY-MM-DD format' });
        return;
      }
      const doses = await doseService.getDailyDoses(patientId, dateStr);

      // Summary counts
      const total = doses.length;
      const taken = doses.filter(d => d.status === 'taken').length;
      const pending = doses.filter(d => d.status === 'pending').length;
      const overdue = doses.filter(d => d.status === 'overdue').length;
      const skipped = doses.filter(d => d.status === 'skipped').length;
      const progress = total > 0 ? Math.round((taken / total) * 100) : 0;

      res.json({
        success: true,
        summary: { total, taken, pending, overdue, skipped, progress },
        doses,
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * Mark dose as Taken
   */
  async markAsTaken(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'dose confirmation body', { forbidMetadataObject: true });

      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid dose ID format' });
        return;
      }
      const { notes } = req.body || {};

      // Fetch dose to check patient ID
      const { data: dose } = await supabaseAdmin
        .from('scheduled_doses')
        .select('patient_id')
        .eq('id', id)
        .maybeSingle();

      if (!dose) {
        res.status(404).json({ success: false, error: 'Dose record not found' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, dose.patient_id, 'can_confirm_doses');
      if (!authorized) return;

      const updated = await doseService.markAsTaken(id, req.user!.id, notes);
      res.json({ success: true, dose: updated });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : err?.statusCode || 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  /**
   * Skip dose with reason
   */
  async skipDose(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'dose skip body', { forbidMetadataObject: true });

      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid dose ID format' });
        return;
      }
      const { reason } = req.body || {};

      if (!reason) {
        res.status(400).json({ success: false, error: 'Reason is required to skip a dose' });
        return;
      }

      const { data: dose } = await supabaseAdmin
        .from('scheduled_doses')
        .select('patient_id')
        .eq('id', id)
        .maybeSingle();

      if (!dose) {
        res.status(404).json({ success: false, error: 'Dose record not found' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, dose.patient_id, 'can_confirm_doses');
      if (!authorized) return;

      const updated = await doseService.skipDose(id, req.user!.id, reason);
      res.json({ success: true, dose: updated });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : err?.statusCode || 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  /**
   * Correct dose status
   */
  async correctDose(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'dose correction body', { forbidMetadataObject: true });

      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid dose ID format' });
        return;
      }
      const { newStatus, reason } = req.body || {};

      if (!newStatus || !['pending', 'taken', 'skipped', 'missed'].includes(newStatus) || !reason || !String(reason).trim()) {
        res.status(400).json({ success: false, error: 'Valid newStatus (pending, taken, skipped, missed) and reason are required' });
        return;
      }

      const { data: dose } = await supabaseAdmin
        .from('scheduled_doses')
        .select('patient_id')
        .eq('id', id)
        .maybeSingle();

      if (!dose) {
        res.status(404).json({ success: false, error: 'Dose not found' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, dose.patient_id, 'can_confirm_doses');
      if (!authorized) return;

      const updated = await doseService.correctDose(id, req.user!.id, newStatus, reason);
      res.json({ success: true, dose: updated });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : err?.statusCode || 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  /**
   * Get dose history across dates and filters
   */
  async getHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user?.id;
      if (!patientId) {
        res.status(400).json({ success: false, error: 'Patient ID is required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const { page, limit, offset } = parsePagination(req.query as Record<string, any>, { limit: 100, maxLimit: 250 });

      let query = supabaseAdmin
        .from('scheduled_doses')
        .select(
          `
          *,
          medicines (id, name, brand_name, prescribed_dosage, food_timing)
        `,
          { count: 'exact' }
        )
        .eq('patient_id', patientId)
        .order('scheduled_date', { ascending: false })
        .order('scheduled_time', { ascending: false })
        .range(offset, offset + limit - 1);

      if (req.query.startDate) {
        const s = String(req.query.startDate).trim();
        if (!DATE_YYYYMMDD_REGEX.test(s)) {
          res.status(400).json({ success: false, error: 'startDate must use YYYY-MM-DD format' });
          return;
        }
        query = query.gte('scheduled_date', s);
      }
      if (req.query.endDate) {
        const e = String(req.query.endDate).trim();
        if (!DATE_YYYYMMDD_REGEX.test(e)) {
          res.status(400).json({ success: false, error: 'endDate must use YYYY-MM-DD format' });
          return;
        }
        query = query.lte('scheduled_date', e);
      }
      if (req.query.status && req.query.status !== 'all') {
        const st = String(req.query.status).trim();
        if (!ALLOWED_DOSE_STATUSES.has(st)) {
          res.status(400).json({ success: false, error: 'Invalid status filter' });
          return;
        }
        query = query.eq('status', st);
      }
      if (req.query.medicineId) {
        const medId = String(req.query.medicineId).trim();
        if (!isValidUuid(medId)) {
          res.status(400).json({ success: false, error: 'Invalid medicineId filter' });
          return;
        }
        query = query.eq('medicine_id', medId);
      }

      const { data, error, count } = await query;
      if (error) throw error;

      res.json({
        success: true,
        history: data || [],
        pagination: { page, limit, total: count ?? (data || []).length },
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
}

export const doseController = new DoseController();

