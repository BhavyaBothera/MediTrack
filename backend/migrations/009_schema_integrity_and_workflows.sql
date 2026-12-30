-- ====================================================================
-- MediTrack - Database Migration 009: Schema Integrity, Performance
-- Indexes & Transactional Backend RPCs
-- ====================================================================
-- Forward-only, non-destructive migration. Preserves migrations 001-008.
-- Never deletes patient records or medication history.
-- ====================================================================

-- --------------------------------------------------------------------
-- 1. Pin search_path on trigger helper function (closes Phase 5.1.2 L-01)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

-- --------------------------------------------------------------------
-- 2. Prescription association & revocation fields
-- --------------------------------------------------------------------
ALTER TABLE public.medicines
    ADD COLUMN IF NOT EXISTS prescription_id UUID REFERENCES public.prescriptions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_medicines_prescription
    ON public.medicines(prescription_id)
    WHERE prescription_id IS NOT NULL;

ALTER TABLE public.prescriptions
    ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS revoked_reason TEXT;

-- Safely expand prescriptions status check constraint to support 'revoked'
DO $$
DECLARE
    con_name TEXT;
BEGIN
    SELECT c.conname INTO con_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'prescriptions'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%';

    IF con_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.prescriptions DROP CONSTRAINT %I', con_name);
    END IF;

    ALTER TABLE public.prescriptions
        ADD CONSTRAINT prescriptions_status_check
        CHECK (status IN ('active', 'archived', 'revoked'));
END
$$;

-- --------------------------------------------------------------------
-- 3. Immutable patient ownership guard across clinical records
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_patient_id_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.patient_id IS DISTINCT FROM OLD.patient_id THEN
        RAISE EXCEPTION 'patient_id is immutable on %', TG_TABLE_NAME
            USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_patient_id_mutation() FROM PUBLIC;

DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'doctors',
        'medicines',
        'medication_schedules',
        'scheduled_doses',
        'prescriptions',
        'medicine_inventory'
    ]
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_immutable_patient_id ON public.%I', tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_immutable_patient_id BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.prevent_patient_id_mutation()',
            tbl
        );
    END LOOP;
END
$$;

-- --------------------------------------------------------------------
-- 4. Domain integrity CHECK constraints (NOT VALID keeps legacy rows safe)
-- --------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_caretaker_perms_read_only_coherent') THEN
        ALTER TABLE public.caretaker_permissions
            ADD CONSTRAINT chk_caretaker_perms_read_only_coherent
            CHECK (permission_level <> 'read_only' OR (can_edit_medicines = false AND can_confirm_doses = false))
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_medicines_date_range') THEN
        ALTER TABLE public.medicines
            ADD CONSTRAINT chk_medicines_date_range
            CHECK (end_date IS NULL OR end_date >= start_date)
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_medicines_units_positive') THEN
        ALTER TABLE public.medicines
            ADD CONSTRAINT chk_medicines_units_positive
            CHECK (units_per_intake > 0)
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_schedules_dose_qty_positive') THEN
        ALTER TABLE public.medication_schedules
            ADD CONSTRAINT chk_schedules_dose_qty_positive
            CHECK (dose_quantity > 0)
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_schedules_grace_period_bounds') THEN
        ALTER TABLE public.medication_schedules
            ADD CONSTRAINT chk_schedules_grace_period_bounds
            CHECK (grace_period_minutes >= 0 AND grace_period_minutes <= 720)
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_doses_quantity_positive') THEN
        ALTER TABLE public.scheduled_doses
            ADD CONSTRAINT chk_doses_quantity_positive
            CHECK (dose_quantity > 0)
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_inventory_threshold_non_negative') THEN
        ALTER TABLE public.medicine_inventory
            ADD CONSTRAINT chk_inventory_threshold_non_negative
            CHECK (low_stock_threshold >= 0)
            NOT VALID;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_prescriptions_validity_range') THEN
        ALTER TABLE public.prescriptions
            ADD CONSTRAINT chk_prescriptions_validity_range
            CHECK (valid_until IS NULL OR valid_until >= prescription_date)
            NOT VALID;
    END IF;
END
$$;

-- --------------------------------------------------------------------
-- 5. Performance & uniqueness indexes matching actual query patterns
-- --------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_doses_patient_date_time
    ON public.scheduled_doses(patient_id, scheduled_date DESC, scheduled_time DESC);

CREATE INDEX IF NOT EXISTS idx_doses_patient_status_date
    ON public.scheduled_doses(patient_id, status, scheduled_date);

CREATE INDEX IF NOT EXISTS idx_inv_tx_patient_created
    ON public.inventory_transactions(patient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notif_recipient_created
    ON public.notifications(recipient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notif_recipient_unread
    ON public.notifications(recipient_id)
    WHERE is_read = false;

CREATE INDEX IF NOT EXISTS idx_caretaker_rel_patient_status
    ON public.patient_caretaker_relationships(patient_id, status);

CREATE INDEX IF NOT EXISTS idx_caretaker_rel_caretaker_status
    ON public.patient_caretaker_relationships(caretaker_id, status)
    WHERE caretaker_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_caretaker_invite_per_patient_email
    ON public.patient_caretaker_relationships(patient_id, lower(invite_email))
    WHERE status IN ('pending', 'accepted');

CREATE INDEX IF NOT EXISTS idx_med_logs_patient_recorded
    ON public.medication_logs(patient_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_prescriptions_patient_date
    ON public.prescriptions(patient_id, prescription_date DESC);

-- --------------------------------------------------------------------
-- 6. Transactional RPC: atomic stock adjustment / refill (service_role only)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_medicine_stock_atomic(
    p_medicine_id UUID,
    p_patient_id UUID,
    p_quantity_change NUMERIC,
    p_transaction_type TEXT,
    p_reference_note TEXT,
    p_performed_by UUID,
    p_new_threshold NUMERIC DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    inventory_id UUID,
    balance_after NUMERIC,
    low_stock_threshold NUMERIC,
    is_low_stock BOOLEAN,
    transaction_id UUID,
    already_applied BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_med_patient UUID;
    v_med_type TEXT;
    v_inv public.medicine_inventory%ROWTYPE;
    v_existing_tx public.inventory_transactions%ROWTYPE;
    v_new_balance NUMERIC;
    v_threshold NUMERIC;
    v_low BOOLEAN;
    v_tx_id UUID;
BEGIN
    IF p_transaction_type NOT IN ('manual_refill', 'adjustment', 'correction') THEN
        RAISE EXCEPTION 'Invalid stock transaction type: %', p_transaction_type
            USING ERRCODE = '22023';
    END IF;

    IF p_transaction_type = 'manual_refill' AND p_quantity_change <= 0 THEN
        RAISE EXCEPTION 'manual_refill quantity_change must be positive'
            USING ERRCODE = '22023';
    END IF;

    IF p_idempotency_key IS NOT NULL THEN
        SELECT * INTO v_existing_tx
        FROM public.inventory_transactions
        WHERE idempotency_key = p_idempotency_key;

        IF FOUND THEN
            SELECT * INTO v_inv FROM public.medicine_inventory WHERE id = v_existing_tx.inventory_id;
            RETURN QUERY SELECT
                v_existing_tx.inventory_id,
                v_existing_tx.balance_after,
                COALESCE(v_inv.low_stock_threshold, 0),
                COALESCE(v_existing_tx.balance_after <= v_inv.low_stock_threshold, false),
                v_existing_tx.id,
                true;
            RETURN;
        END IF;
    END IF;

    SELECT m.patient_id, m.medicine_type
      INTO v_med_patient, v_med_type
    FROM public.medicines m
    WHERE m.id = p_medicine_id;

    IF NOT FOUND OR v_med_patient IS DISTINCT FROM p_patient_id THEN
        RAISE EXCEPTION 'Medicine % does not belong to patient %', p_medicine_id, p_patient_id
            USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.medicine_inventory (medicine_id, patient_id, current_stock, low_stock_threshold, unit_name)
    VALUES (
        p_medicine_id,
        p_patient_id,
        0,
        COALESCE(GREATEST(p_new_threshold, 0), 10),
        CASE WHEN v_med_type = 'syrup' THEN 'ml' ELSE 'tablets' END
    )
    ON CONFLICT (medicine_id) DO NOTHING;

    SELECT * INTO v_inv
    FROM public.medicine_inventory
    WHERE medicine_id = p_medicine_id
    FOR UPDATE;

    IF v_inv.patient_id IS DISTINCT FROM p_patient_id THEN
        RAISE EXCEPTION 'Inventory ownership mismatch for medicine %', p_medicine_id
            USING ERRCODE = '42501';
    END IF;

    v_new_balance := GREATEST(0, v_inv.current_stock + p_quantity_change);
    v_threshold := CASE
        WHEN p_new_threshold IS NOT NULL THEN GREATEST(0, p_new_threshold)
        ELSE v_inv.low_stock_threshold
    END;
    v_low := v_new_balance <= v_threshold;

    INSERT INTO public.inventory_transactions (
        inventory_id,
        medicine_id,
        patient_id,
        transaction_type,
        quantity_change,
        balance_after,
        reference_note,
        idempotency_key,
        performed_by
    )
    VALUES (
        v_inv.id,
        p_medicine_id,
        p_patient_id,
        p_transaction_type,
        v_new_balance - v_inv.current_stock,
        v_new_balance,
        COALESCE(NULLIF(p_reference_note, ''), 'Stock update'),
        p_idempotency_key,
        p_performed_by
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.medicine_inventory
    SET current_stock = v_new_balance,
        low_stock_threshold = v_threshold,
        last_refill_date = CASE WHEN p_transaction_type = 'manual_refill' THEN CURRENT_DATE ELSE last_refill_date END,
        last_refill_quantity = CASE WHEN p_transaction_type = 'manual_refill' THEN p_quantity_change ELSE last_refill_quantity END,
        low_stock_alert_sent = CASE WHEN v_low THEN true ELSE false END
    WHERE id = v_inv.id;

    RETURN QUERY SELECT v_inv.id, v_new_balance, v_threshold, v_low, v_tx_id, false;
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_medicine_stock_atomic(UUID, UUID, NUMERIC, TEXT, TEXT, UUID, NUMERIC, TEXT) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.adjust_medicine_stock_atomic(UUID, UUID, NUMERIC, TEXT, TEXT, UUID, NUMERIC, TEXT) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.adjust_medicine_stock_atomic(UUID, UUID, NUMERIC, TEXT, TEXT, UUID, NUMERIC, TEXT) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.adjust_medicine_stock_atomic(UUID, UUID, NUMERIC, TEXT, TEXT, UUID, NUMERIC, TEXT) TO service_role';
    END IF;
END
$$;

-- --------------------------------------------------------------------
-- 7. Transactional RPC: audited admin role / account status change (service_role only)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_user_account(
    p_actor_id UUID,
    p_target_user_id UUID,
    p_new_role TEXT DEFAULT NULL,
    p_new_is_active BOOLEAN DEFAULT NULL,
    p_reason TEXT DEFAULT 'Admin account update'
)
RETURNS public.profiles
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor public.profiles%ROWTYPE;
    v_target public.profiles%ROWTYPE;
    v_updated public.profiles%ROWTYPE;
BEGIN
    SELECT * INTO v_actor FROM public.profiles WHERE id = p_actor_id;
    IF NOT FOUND OR v_actor.role <> 'admin' OR v_actor.is_active <> true THEN
        RAISE EXCEPTION '[C-01 SECURITY] Actor % is not an active admin.', p_actor_id
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_target FROM public.profiles WHERE id = p_target_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target profile % not found.', p_target_user_id
            USING ERRCODE = 'P0002';
    END IF;

    IF p_new_role IS NOT NULL AND p_new_role NOT IN ('patient', 'caretaker', 'admin') THEN
        RAISE EXCEPTION 'Invalid role: %', p_new_role USING ERRCODE = '22023';
    END IF;

    IF p_actor_id = p_target_user_id AND p_new_is_active = false THEN
        RAISE EXCEPTION 'Admins cannot deactivate their own account.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.profiles
    SET role = COALESCE(p_new_role, role),
        is_active = COALESCE(p_new_is_active, is_active),
        updated_at = NOW()
    WHERE id = p_target_user_id
    RETURNING * INTO v_updated;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_values, new_values)
    VALUES (
        p_actor_id,
        'admin_update_user_account',
        'profile',
        p_target_user_id,
        jsonb_build_object('role', v_target.role, 'is_active', v_target.is_active),
        jsonb_build_object('role', v_updated.role, 'is_active', v_updated.is_active, 'reason', p_reason)
    );

    RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT) FROM authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT) TO service_role';
    END IF;
END
$$;

