import { supabaseAdmin } from '../config/supabase';
import { notificationManager, NotificationManager } from '../notifications/notificationManager';
import {
  TrustedSyntheticTestCapability,
  isValidTrustedSyntheticCapability,
} from '../notifications/syntheticTestBoundary';
import { MedicineInventory, ScheduledDose } from '../types';

export class InventoryService {
  private client: any;
  private notifier: NotificationManager;
  private syntheticCapability?: TrustedSyntheticTestCapability;

  constructor(deps?: {
    client?: any;
    notificationManager?: NotificationManager;
    syntheticCapability?: TrustedSyntheticTestCapability;
  }) {
    this.client = deps?.client || supabaseAdmin;
    this.notifier = deps?.notificationManager || notificationManager;
    this.syntheticCapability = deps?.syntheticCapability;
  }

  /**
   * Initializes or gets inventory record for a medicine
   */
  async getOrCreateInventory(medicineId: string, patientId: string, initialStock = 0, threshold = 10, unit = 'tablets'): Promise<MedicineInventory> {
    const { data: existing } = await this.client
      .from('medicine_inventory')
      .select('*')
      .eq('medicine_id', medicineId)
      .single();

    if (existing) return existing;

    const { data: created, error } = await this.client
      .from('medicine_inventory')
      .insert({
        medicine_id: medicineId,
        patient_id: patientId,
        current_stock: initialStock,
        low_stock_threshold: threshold,
        unit_name: unit,
      })
      .select('*')
      .single();

    if (error || !created) {
      throw new Error(`Failed to initialize inventory: ${error?.message}`);
    }

    return created;
  }

  /**
   * Safe, idempotent deduction of medicine stock upon dose confirmation.
   * Guarantees that a single dose NEVER deducts stock more than once!
   */
  async deductStockForDose(dose: ScheduledDose, performedBy: string): Promise<boolean> {
    const idempotencyKey = `dose_deduction_${dose.id}`;

    // 1. Check if transaction already exists for this dose
    const { data: existingTx } = await this.client
      .from('inventory_transactions')
      .select('id')
      .eq('idempotency_key', idempotencyKey)
      .single();

    if (existingTx) {
      console.log(`[Inventory] Idempotency check: Dose ${dose.id} already deducted stock. Skipping.`);
      return true;
    }

    // 2. Fetch inventory record
    const { data: inventory, error: invError } = await this.client
      .from('medicine_inventory')
      .select('*')
      .eq('medicine_id', dose.medicine_id)
      .single();

    if (invError || !inventory) {
      console.warn(`[Inventory] No inventory record for medicine ${dose.medicine_id}. Initializing with 0.`);
      await this.getOrCreateInventory(dose.medicine_id, dose.patient_id, 0);
      return false;
    }

    const qty = dose.dose_quantity || 1;
    let actualDeduction = 0;
    let balanceAfter = Math.max(0, Number(inventory.current_stock));

    if (Number(inventory.current_stock) >= qty) {
      const calculatedNewStock = Number(inventory.current_stock) - qty;
      const isLowStock = calculatedNewStock <= Number(inventory.low_stock_threshold);

      // Atomic conditional update at database level (optimistic lock on stock level)
      const { data: updatedRows, error: updateError } = await this.client
        .from('medicine_inventory')
        .update({
          current_stock: calculatedNewStock,
          low_stock_alert_sent: isLowStock ? true : inventory.low_stock_alert_sent,
        })
        .eq('id', inventory.id)
        .gte('current_stock', qty)
        .select('*');

      if (updatedRows && updatedRows.length > 0) {
        // Successfully deducted this unit
        actualDeduction = qty;
        balanceAfter = calculatedNewStock;

        // If stock reached low threshold, trigger notification
        if (isLowStock && !inventory.low_stock_alert_sent) {
          await this.triggerLowStockAlert(dose.patient_id, dose.medicine_id, calculatedNewStock, inventory.unit_name);
        }
      } else {
        // Concurrent dose won the race and took the remaining stock
        console.warn(`[Inventory] Race condition handled: Last unit taken by concurrent dose. Medicine ${dose.medicine_id} stock depleted.`);
        actualDeduction = 0;
        balanceAfter = 0;
      }
    } else {
      // Stock was already zero when dose was confirmed
      console.warn(`[Inventory] Medicine ${dose.medicine_id} is out of stock (0 remaining). Dose recorded with 0 inventory deduction.`);
      actualDeduction = 0;
      balanceAfter = 0;
    }

    // 3. Insert transaction log with unique idempotency key
    const { error: txError } = await this.client
      .from('inventory_transactions')
      .insert({
        inventory_id: inventory.id,
        medicine_id: dose.medicine_id,
        patient_id: dose.patient_id,
        transaction_type: 'dose_deduction',
        quantity_change: -actualDeduction,
        balance_after: balanceAfter,
        dose_id: dose.id,
        reference_note: actualDeduction > 0
          ? `Dose confirmed for ${dose.scheduled_date} at ${dose.scheduled_time}`
          : `Dose confirmed while stock was exhausted (0 units on hand)`,
        idempotency_key: idempotencyKey,
        performed_by: performedBy,
      });

    if (txError) {
      if (txError.code === '23505') {
        console.log(`[Inventory] Duplicate transaction caught by unique constraint for dose ${dose.id}`);
        return true;
      }
      console.error('[Inventory] Error recording transaction:', txError);
      return false;
    }

    return true;
  }

  /**
   * Refill or manually adjust stock.
   * Enforces medicine ownership (IDOR defense), validates positive refill quantities,
   * and uses the atomic PostgreSQL RPC `adjust_medicine_stock_atomic` (migration 009)
   * when available so balance updates and ledger inserts commit together.
   */
  async updateStock(params: {
    medicineId: string;
    patientId: string;
    quantityChange: number;
    transactionType: 'manual_refill' | 'adjustment' | 'correction';
    referenceNote?: string;
    performedBy: string;
    newThreshold?: number;
    idempotencyKey?: string;
  }): Promise<{ success: boolean; currentStock: number }> {
    const qty = Number(params.quantityChange);
    if (!Number.isFinite(qty)) {
      const err: any = new Error('quantityChange must be a valid finite number.');
      err.statusCode = 400;
      throw err;
    }
    if (params.transactionType === 'manual_refill' && qty <= 0) {
      const err: any = new Error('Refill quantity must be greater than zero.');
      err.statusCode = 400;
      throw err;
    }
    if (params.newThreshold !== undefined && (!Number.isFinite(Number(params.newThreshold)) || Number(params.newThreshold) < 0)) {
      const err: any = new Error('Low-stock threshold must be a non-negative number.');
      err.statusCode = 400;
      throw err;
    }

    // Strict IDOR check: verify medicine belongs to target patient before modifying inventory
    const { data: med, error: medErr } = await this.client
      .from('medicines')
      .select('id, patient_id')
      .eq('id', params.medicineId)
      .maybeSingle();

    if (medErr || !med || med.patient_id !== params.patientId) {
      const err: any = new Error('Medicine not found for this patient.');
      err.statusCode = 404;
      throw err;
    }

    if (typeof this.client.rpc === 'function') {
      const { data: rpcRows, error: rpcErr } = await this.client.rpc('adjust_medicine_stock_atomic', {
        p_medicine_id: params.medicineId,
        p_patient_id: params.patientId,
        p_quantity_change: qty,
        p_transaction_type: params.transactionType,
        p_reference_note: params.referenceNote || 'Manual stock update',
        p_performed_by: params.performedBy,
        p_new_threshold: params.newThreshold !== undefined ? Number(params.newThreshold) : null,
        p_idempotency_key: params.idempotencyKey ?? null,
      });

      if (!rpcErr && rpcRows) {
        const row = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
        return { success: true, currentStock: Number(row?.balance_after ?? 0) };
      }

      const rpcMsg = String(rpcErr?.message || '');
      if (rpcErr && rpcErr.code !== 'PGRST202' && !rpcMsg.includes('adjust_medicine_stock_atomic')) {
        throw new Error(`Failed updating stock: ${rpcMsg}`);
      }
    }

    // Pre-migration-009 fallback: checked optimistic update verifying ownership
    const inv = await this.getOrCreateInventory(params.medicineId, params.patientId);
    if (inv.patient_id !== params.patientId) {
      const err: any = new Error('Inventory ownership mismatch.');
      err.statusCode = 403;
      throw err;
    }

    const oldStock = Number(inv.current_stock);
    const newBalance = Math.max(0, oldStock + qty);
    const nextThreshold = params.newThreshold !== undefined ? Number(params.newThreshold) : Number(inv.low_stock_threshold);
    const isLowStock = newBalance <= nextThreshold;

    const { data: updatedInv, error: updateErr } = await this.client
      .from('medicine_inventory')
      .update({
        current_stock: newBalance,
        low_stock_threshold: nextThreshold,
        last_refill_date: params.transactionType === 'manual_refill' ? new Date().toISOString().split('T')[0] : inv.last_refill_date,
        last_refill_quantity: params.transactionType === 'manual_refill' ? qty : inv.last_refill_quantity,
        low_stock_alert_sent: isLowStock,
      })
      .eq('id', inv.id)
      .eq('current_stock', oldStock)
      .select('id')
      .maybeSingle();

    if (updateErr) throw updateErr;
    if (!updatedInv) {
      const err: any = new Error('Stock changed concurrently. Please retry.');
      err.statusCode = 409;
      throw err;
    }

    const { error: txErr } = await this.client.from('inventory_transactions').insert({
      inventory_id: inv.id,
      medicine_id: params.medicineId,
      patient_id: params.patientId,
      transaction_type: params.transactionType,
      quantity_change: newBalance - oldStock,
      balance_after: newBalance,
      reference_note: params.referenceNote || 'Manual stock update',
      idempotency_key: params.idempotencyKey ?? null,
      performed_by: params.performedBy,
    });
    if (txErr) throw txErr;

    return { success: true, currentStock: newBalance };
  }

  /**
   * Trigger low-stock alerts to patient and primary caretakers
   */
  private async triggerLowStockAlert(patientId: string, medicineId: string, currentStock: number, unitName: string) {
    const { data: med } = await this.client
      .from('medicines')
      .select('name')
      .eq('id', medicineId)
      .single();

    const medName = med?.name || 'Medicine';
    const message = `LOW STOCK ALERT: ${medName} has only ${currentStock} ${unitName} remaining. Please refill soon.`;

    const dispatch = async (payload: Parameters<NotificationManager['notifyUser']>[0]) => {
      if (this.syntheticCapability && isValidTrustedSyntheticCapability(this.syntheticCapability)) {
        return this.notifier.notifySyntheticTest(payload, this.syntheticCapability);
      }
      return this.notifier.notifyUser(payload);
    };

    // Notify patient
    await dispatch({
      recipientId: patientId,
      patientId,
      medicineId,
      type: 'low_stock_alert',
      title: 'Low Medicine Stock',
      message,
      severity: 'warning',
    });

    // Notify authorized caretakers
    const { data: caretakers } = await this.client
      .from('patient_caretaker_relationships')
      .select(`
        caretaker_id,
        caretaker_permissions (
          can_receive_stock_alerts,
          notification_channels
        )
      `)
      .eq('patient_id', patientId)
      .eq('status', 'accepted');

    if (caretakers) {
      const notifiedCaretakers = new Set<string>();
      for (const c of caretakers) {
        if (!c.caretaker_id || notifiedCaretakers.has(c.caretaker_id)) continue;
        const rawPerms = (c as any).caretaker_permissions;
        const perms = Array.isArray(rawPerms) ? rawPerms[0] : rawPerms;
        if (perms?.can_receive_stock_alerts) {
          notifiedCaretakers.add(c.caretaker_id);
          await dispatch({
            recipientId: c.caretaker_id,
            patientId,
            medicineId,
            type: 'low_stock_alert',
            title: `Patient Stock Alert: ${medName}`,
            message: `Alert for your patient: ${medName} has only ${currentStock} ${unitName} left.`,
            severity: 'warning',
            channelsOverride: perms.notification_channels,
          });
        }
      }
    }
  }

  /**
   * Get full inventory summary with calculated daily consumption and remaining days
   */
  async getInventorySummary(patientId: string): Promise<any[]> {
    const { data: items, error } = await this.client
      .from('medicine_inventory')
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
          status
        )
      `)
      .eq('patient_id', patientId);

    if (error || !items) return [];

    // Calculate daily consumption for each medicine from active schedules
    const { data: schedules } = await this.client
      .from('medication_schedules')
      .select('medicine_id, dose_quantity, days_of_week')
      .eq('patient_id', patientId)
      .eq('is_active', true);

    const consumptionMap: Record<string, number> = {};
    if (schedules) {
      for (const s of schedules) {
        const daysPerWeek = s.days_of_week?.length || 7;
        const dailyAvg = (Number(s.dose_quantity) * daysPerWeek) / 7;
        consumptionMap[s.medicine_id] = (consumptionMap[s.medicine_id] || 0) + dailyAvg;
      }
    }

    return items.map((item: any) => {
      const scheduledDaily = consumptionMap[item.medicine_id];
      const dailyConsumption = scheduledDaily && scheduledDaily > 0 ? scheduledDaily : null;
      const remainingDays =
        dailyConsumption !== null ? Math.floor(Number(item.current_stock) / dailyConsumption) : null;
      return {
        ...item,
        dailyConsumption,
        estimatedRemainingDays: remainingDays,
        isLowStock: Number(item.current_stock) <= Number(item.low_stock_threshold),
        isOutOfStock: Number(item.current_stock) <= 0,
      };
    });
  }
}

export const inventoryService = new InventoryService();

