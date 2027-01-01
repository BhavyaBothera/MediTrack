import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { analyticsService } from '../services/analyticsService';
import { reportService } from '../services/reportService';
import { authorizePatientAccess } from '../middleware/rbac';
import { supabaseAdmin } from '../config/supabase';
import { sanitizeFilenameSegment } from '../utils/validation';

function parseDays(raw: unknown, fallback = 30): number {
  const n = Number.parseInt(String(raw ?? fallback), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 365);
}

export class AnalyticsController {
  async getMetrics(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user!.id;
      const days = parseDays(req.query.days, 30);

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const metrics = await analyticsService.getAdherenceAnalytics(patientId, days);
      res.json({ success: true, metrics });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async getDeliveryMetrics(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user!.id;

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const delivery = await analyticsService.getDeliveryAnalytics(patientId);
      res.json({ success: true, delivery });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async exportCSV(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user!.id;
      const days = parseDays(req.query.days, 30);

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const csv = await reportService.generateDoseHistoryCSV(patientId, days);
      const safeId = sanitizeFilenameSegment(patientId, 'patient');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="meditrack_adherence_${safeId}_${days}days.csv"`);
      res.status(200).send(csv);
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  async exportPDF(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user!.id;
      const days = parseDays(req.query.days, 30);

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const { data: patientProfile } = await supabaseAdmin
        .from('profiles')
        .select('full_name')
        .eq('id', patientId)
        .maybeSingle();

      const patientName = patientProfile?.full_name || 'Patient';
      const pdfBuffer = await reportService.generateAdherencePDF(patientId, patientName, days);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="meditrack_report_${days}days.pdf"`);
      res.status(200).send(pdfBuffer);
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }
}

export const analyticsController = new AnalyticsController();

