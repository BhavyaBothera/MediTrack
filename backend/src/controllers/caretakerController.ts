import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { caretakerService, InviteCaretakerDTO } from '../services/caretakerService';
import {
  assertNoSyntheticControlFields,
  UntrustedSyntheticControlError,
} from '../notifications/syntheticTestBoundary';
import {
  inviteCaretakerSchema,
  isValidUuid,
  updateCaretakerPermissionsSchema,
} from '../utils/validation';

export class CaretakerController {
  async inviteCaretaker(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'caretaker invitation body', { forbidMetadataObject: true });

      const parsed = inviteCaretakerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const patientId = req.user!.id;
      const patientName = req.user?.profile?.full_name || 'Patient';
      const sanitizedDto: InviteCaretakerDTO = parsed.data;

      const rel = await caretakerService.inviteCaretaker(
        patientId,
        sanitizedDto,
        patientName,
        req.user?.email
      );
      res.status(201).json({ success: true, invitation: rel });
    } catch (err: any) {
      const status =
        err instanceof UntrustedSyntheticControlError
          ? 400
          : err?.statusCode
          ? err.statusCode
          : /yourself|already|pending/i.test(err?.message || '')
          ? 400
          : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  async getMyCaretakers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const caretakers = await caretakerService.getPatientCaretakers(req.user!.id);
      res.json({ success: true, caretakers });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async getMyPatients(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patients = await caretakerService.getCaretakerPatients(req.user!.id);
      res.json({ success: true, patients });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async getPendingInvitations(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const invitations = await caretakerService.getPendingInvitationsForEmail(req.user!.email);
      res.json({ success: true, invitations });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async acceptInvitation(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'caretaker accept body', { forbidMetadataObject: true });

      const { inviteToken } = req.body || {};
      if (!inviteToken || typeof inviteToken !== 'string') {
        res.status(400).json({ success: false, error: 'inviteToken is required' });
        return;
      }

      const rel = await caretakerService.acceptInvitation(inviteToken, req.user!.id, req.user!.email);
      res.json({ success: true, relationship: rel });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : err?.statusCode || 400;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  async updatePermissions(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'caretaker permissions body', { forbidMetadataObject: true });
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid relationship ID format' });
        return;
      }

      const parsed = updateCaretakerPermissionsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const perms = await caretakerService.updatePermissions(id, req.user!.id, parsed.data);
      res.json({ success: true, permissions: perms });
    } catch (err: any) {
      const status =
        err instanceof UntrustedSyntheticControlError
          ? 400
          : err?.statusCode || 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  async revokeCaretaker(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid relationship ID format' });
        return;
      }
      await caretakerService.revokeCaretaker(id, req.user!.id);
      res.json({ success: true, message: 'Caretaker access revoked successfully' });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  }
}

export const caretakerController = new CaretakerController();

