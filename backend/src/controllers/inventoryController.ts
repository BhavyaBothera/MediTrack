import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { inventoryService } from '../services/inventoryService';
import { authorizePatientAccess } from '../middleware/rbac';
import { supabaseAdmin } from '../config/supabase';
import {
  assertNoSyntheticControlFields,
  UntrustedSyntheticControlError,
} from '../notifications/syntheticTestBoundary';
import { isValidUuid } from '../utils/validation';

export class InventoryController {
  async getInventory(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const patientId = (req.query.patientId as string) || req.user?.id;
      if (!patientId) {
        res.status(400).json({ success: false, error: 'Patient ID is required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId);
      if (!authorized) return;

      const items = await inventoryService.getInventorySummary(patientId);

      const totalMedicines = items.length;
      const lowStockCount = items.filter(i => i.isLowStock && !i.isOutOfStock).length;
      const outOfStockCount = items.filter(i => i.isOutOfStock).length;

      // Fetch recent 10 transactions
      const { data: recentTransactions } = await supabaseAdmin
        .from('inventory_transactions')
        .select(`
          *,
          medicines (name)
        `)
        .eq('patient_id', patientId)
        .order('created_at', { ascending: false })
        .limit(10);

      res.json({
        success: true,
        summary: { totalMedicines, lowStockCount, outOfStockCount },
        inventory: items,
        recentTransactions: recentTransactions || [],
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async refillStock(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'inventory refill body', { forbidMetadataObject: true });

      const { medicineId, quantity, note, newThreshold } = req.body;
      const patientId = req.body.patientId || req.user?.id;

      if (!medicineId || !isValidUuid(medicineId) || quantity === undefined) {
        res.status(400).json({ success: false, error: 'Valid medicineId and quantity are required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId, 'can_edit_medicines');
      if (!authorized) return;

      const result = await inventoryService.updateStock({
        medicineId,
        patientId,
        quantityChange: Number(quantity),
        transactionType: 'manual_refill',
        referenceNote: typeof note === 'string' ? note.trim().slice(0, 240) : 'Manual refill',
        performedBy: req.user!.id,
        newThreshold: newThreshold !== undefined && newThreshold !== '' ? Number(newThreshold) : undefined,
      });

      res.json({ success: true, result });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : err?.statusCode || 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }

  async adjustStock(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      assertNoSyntheticControlFields(req.body, 'inventory adjustment body', { forbidMetadataObject: true });

      const { medicineId, quantityChange, note, newThreshold } = req.body;
      const patientId = req.body.patientId || req.user?.id;

      if (!medicineId || !isValidUuid(medicineId) || quantityChange === undefined) {
        res.status(400).json({ success: false, error: 'Valid medicineId and quantityChange are required' });
        return;
      }

      const authorized = await authorizePatientAccess(req, res, () => {}, patientId, 'can_edit_medicines');
      if (!authorized) return;

      const result = await inventoryService.updateStock({
        medicineId,
        patientId,
        quantityChange: Number(quantityChange),
        transactionType: 'adjustment',
        referenceNote: typeof note === 'string' ? note.trim().slice(0, 240) : 'Stock adjustment',
        performedBy: req.user!.id,
        newThreshold: newThreshold !== undefined && newThreshold !== '' ? Number(newThreshold) : undefined,
      });

      res.json({ success: true, result });
    } catch (err: any) {
      const status = err instanceof UntrustedSyntheticControlError ? 400 : err?.statusCode || 500;
      res.status(status).json({ success: false, error: err.message });
    }
  }
}

export const inventoryController = new InventoryController();

