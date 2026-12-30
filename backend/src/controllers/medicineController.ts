import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { medicineService } from '../services/medicineService';
import { authorizePatientAccess } from '../middleware/rbac';
import { createMedicineSchema, isValidUuid, updateMedicineSchema } from '../utils/validation';

const ALLOWED_MED_STATUS = new Set(['active', 'discontinued', 'archived', 'all']);

export class MedicineController {
  async listMedicines(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user?.id;
      if (!patientId) {
        res.status(400).json({ success: false, error: 'Patient ID is required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
      const filter = {
        status: rawStatus && ALLOWED_MED_STATUS.has(rawStatus) ? rawStatus : undefined,
        search: typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : undefined,
      };

      const medicines = await medicineService.getMedicines(patientId, filter);
      res.json({ success: true, medicines });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async getMedicine(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!isValidUuid(req.params.id)) {
        res.status(400).json({ success: false, error: 'Invalid medicine ID format' });
        return;
      }
      const med = await medicineService.getMedicineById(req.params.id);
      const authorized = await authorizePatientAccess(req, res, () => {}, med.patient_id);
      if (!authorized) return;

      res.json({ success: true, medicine: med });
    } catch (err: any) {
      res.status(err?.statusCode || 404).json({ success: false, error: err.message });
    }
  }

  async createMedicine(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const parsed = createMedicineSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const patientId = parsed.data.patientId || req.user!.id;
      const authorized = await authorizePatientAccess(req, res, () => {}, patientId, 'can_edit_medicines');
      if (!authorized) return;

      const med = await medicineService.createMedicine(patientId, parsed.data, req.user!.id);
      res.status(201).json({ success: true, medicine: med });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async updateMedicine(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!isValidUuid(req.params.id)) {
        res.status(400).json({ success: false, error: 'Invalid medicine ID format' });
        return;
      }
      const parsed = updateMedicineSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const med = await medicineService.getMedicineById(req.params.id);
      const authorized = await authorizePatientAccess(req, res, () => {}, med.patient_id, 'can_edit_medicines');
      if (!authorized) return;

      const updated = await medicineService.updateMedicine(req.params.id, parsed.data, req.user!.id);
      res.json({ success: true, medicine: updated });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async discontinueMedicine(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!isValidUuid(req.params.id)) {
        res.status(400).json({ success: false, error: 'Invalid medicine ID format' });
        return;
      }
      const med = await medicineService.getMedicineById(req.params.id);
      const authorized = await authorizePatientAccess(req, res, () => {}, med.patient_id, 'can_edit_medicines');
      if (!authorized) return;

      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 400) : '';
      const updated = await medicineService.discontinueMedicine(req.params.id, reason, req.user!.id);
      res.json({ success: true, medicine: updated });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }
}

export const medicineController = new MedicineController();

