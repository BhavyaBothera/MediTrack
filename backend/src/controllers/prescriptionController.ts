import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { prescriptionService } from '../services/prescriptionService';
import { authorizePatientAccess } from '../middleware/rbac';
import { supabaseAdmin } from '../config/supabase';
import { DATE_YYYYMMDD_REGEX, isValidUuid, updatePrescriptionSchema } from '../utils/validation';

export class PrescriptionController {
  /**
   * Prescription uploads are restricted strictly to the owning patient
   * (caretakers cannot upload or modify patient prescriptions).
   */
  async upload(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({ success: false, error: 'No prescription file provided' });
        return;
      }

      const requestedPatientId = req.body.patientId ? String(req.body.patientId).trim() : req.user!.id;
      if (!isValidUuid(requestedPatientId)) {
        res.status(400).json({ success: false, error: 'Invalid patientId format' });
        return;
      }

      if (requestedPatientId !== req.user!.id) {
        res.status(403).json({
          success: false,
          error: 'Forbidden: Only the patient may upload their own prescriptions.',
        });
        return;
      }

      const prescriptionDate = req.body.prescriptionDate ? String(req.body.prescriptionDate).trim() : undefined;
      const validUntil = req.body.validUntil ? String(req.body.validUntil).trim() : undefined;
      if (prescriptionDate && !DATE_YYYYMMDD_REGEX.test(prescriptionDate)) {
        res.status(400).json({ success: false, error: 'prescriptionDate must use YYYY-MM-DD format' });
        return;
      }
      if (validUntil && !DATE_YYYYMMDD_REGEX.test(validUntil)) {
        res.status(400).json({ success: false, error: 'validUntil must use YYYY-MM-DD format' });
        return;
      }

      const doctorId = req.body.doctorId ? String(req.body.doctorId).trim() : null;
      if (doctorId && !isValidUuid(doctorId)) {
        res.status(400).json({ success: false, error: 'Invalid doctorId format' });
        return;
      }

      const pres = await prescriptionService.createPrescription(req.user!.id, req.file, {
        doctorId,
        doctorName: req.body.doctorName,
        prescriptionDate,
        validUntil,
        diagnosis: req.body.diagnosis,
        notes: req.body.notes,
      });
      res.status(201).json({ success: true, prescription: pres });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async list(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user!.id;
      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const prescriptions = await prescriptionService.getPrescriptions(patientId);
      res.json({ success: true, prescriptions });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async getSecureUrl(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid prescription ID format' });
        return;
      }

      const { data: pres } = await supabaseAdmin
        .from('prescriptions')
        .select('patient_id, file_url, status')
        .eq('id', id)
        .maybeSingle();

      if (!pres) {
        res.status(404).json({ success: false, error: 'Prescription not found' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, pres.patient_id);
      if (!authorized) return;

      if (pres.status === 'revoked') {
        res.status(410).json({ success: false, error: 'This prescription has been revoked and is no longer accessible.' });
        return;
      }

      const signedUrl = await prescriptionService.getSecureViewUrl(pres.file_url, pres.patient_id);
      res.json({ success: true, signedUrl, expiresInSeconds: 300 });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async update(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid prescription ID format' });
        return;
      }

      const parsed = updatePrescriptionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      if (Object.keys(parsed.data).length === 0) {
        res.status(400).json({ success: false, error: 'No updatable prescription fields provided' });
        return;
      }

      const updated = await prescriptionService.updatePrescription(id, req.user!.id, parsed.data);
      res.json({ success: true, prescription: updated });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async revoke(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid prescription ID format' });
        return;
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
      const updated = await prescriptionService.revokePrescription(id, req.user!.id, reason);
      res.json({ success: true, prescription: updated });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }
}

export const prescriptionController = new PrescriptionController();

