-- ====================================================================
-- MediTrack - Database Migration 011: Phase 5.4 Forward Hardening,
-- Complete Caretaker / Prescription RPCs & Rate-Limit Cleanup
-- ====================================================================
-- Forward-only, non-destructive migration. Preserves migrations 001-010.
-- Addresses Phase 5.4 review findings across migration 010 RPCs:
--   1. Adds service_role-only actor-authorization helper verifying both
--      actor & patient profiles are active and caretaker permissions match.
--   2. Hardens all 010 RPCs (validation bounds, NaN checks, active-profile
--      checks, last-active-admin advisory lock against write skew,
--      pre-bound caretaker_id guard, audit logging on revocation).
--   3. Adds atomic caretaker RPCs: invite_caretaker_atomic,
--      update_caretaker_permissions_atomic, revoke_caretaker_atomic.
--   4. Adds update_prescription_atomic with doctor_id ownership validation
--      and revision tracking.
--   5. Adds cleanup_expired_rate_limit_buckets for bounded bucket hygiene.
-- ====================================================================

-- --------------------------------------------------------------------
-- 1. Service-role-only actor authorization helper (defense-in-depth)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_actor_can_access_patient(
    p_actor_id UUID,
    p_patient_id UUID,
    p_required_permission TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor_active BOOLEAN;
    v_patient_active BOOLEAN;
    v_has_perm BOOLEAN;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF p_actor_id IS NULL OR p_patient_id IS NULL THEN
        RAISE EXCEPTION 'Actor and patient IDs are required.' USING ERRCODE = '22023';
    END IF;

    SELECT is_active INTO v_actor_active
    FROM public.profiles
    WHERE id = p_actor_id;

    IF NOT FOUND OR v_actor_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Actor account is missing or inactive.' USING ERRCODE = '42501';
    END IF;

    SELECT is_active INTO v_patient_active
    FROM public.profiles
    WHERE id = p_patient_id;

    IF NOT FOUND OR v_patient_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Patient account is missing or inactive.' USING ERRCODE = '42501';
    END IF;

    IF p_actor_id = p_patient_id THEN
        RETURN;
    END IF;

    IF p_required_permission IS NULL OR p_required_permission = 'view' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            WHERE r.patient_id = p_patient_id
              AND r.caretaker_id = p_actor_id
              AND r.status = 'accepted'
        ) INTO v_has_perm;
    ELSIF p_required_permission = 'can_edit_medicines' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            JOIN public.caretaker_permissions cp ON cp.relationship_id = r.id
            WHERE r.patient_id = p_patient_id
              AND r.caretaker_id = p_actor_id
              AND r.status = 'accepted'
              AND cp.permission_level <> 'read_only'
              AND cp.can_edit_medicines = true
        ) INTO v_has_perm;
    ELSIF p_required_permission = 'can_confirm_doses' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            JOIN public.caretaker_permissions cp ON cp.relationship_id = r.id
            WHERE r.patient_id = p_patient_id
              AND r.caretaker_id = p_actor_id
              AND r.status = 'accepted'
              AND cp.permission_level <> 'read_only'
              AND cp.can_confirm_doses = true
        ) INTO v_has_perm;
    ELSE
        RAISE EXCEPTION 'Unknown required permission: %', p_required_permission USING ERRCODE = '22023';
    END IF;

    IF NOT COALESCE(v_has_perm, false) THEN
        RAISE EXCEPTION 'Actor lacks required patient authorization (%).', COALESCE(p_required_permission, 'owner')
            USING ERRCODE = '42501';
    END IF;
END;
$$;

-- --------------------------------------------------------------------
-- 2. Harden adjust_medicine_stock_atomic (actor auth, NaN & bounds)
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
    v_clean_key TEXT;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_performed_by, p_patient_id, 'can_edit_medicines');

    IF p_quantity_change IS NULL OR p_quantity_change = 'NaN'::numeric THEN
        RAISE EXCEPTION 'quantity_change must be a valid finite number.' USING ERRCODE = '22023';
    END IF;

    IF p_new_threshold IS NOT NULL AND (p_new_threshold = 'NaN'::numeric OR p_new_threshold < 0) THEN
        RAISE EXCEPTION 'new_threshold must be a non-negative finite number.' USING ERRCODE = '22023';
    END IF;

    IF p_transaction_type NOT IN ('manual_refill', 'adjustment', 'correction') THEN
        RAISE EXCEPTION 'Invalid stock transaction type: %', p_transaction_type USING ERRCODE = '22023';
    END IF;

    IF p_transaction_type = 'manual_refill' AND p_quantity_change <= 0 THEN
        RAISE EXCEPTION 'manual_refill quantity_change must be positive' USING ERRCODE = '22023';
    END IF;

    v_clean_key := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');

    IF v_clean_key IS NOT NULL THEN
        SELECT * INTO v_existing_tx
        FROM public.inventory_transactions
        WHERE idempotency_key = v_clean_key;

        IF FOUND THEN
            IF v_existing_tx.patient_id IS DISTINCT FROM p_patient_id
               OR v_existing_tx.medicine_id IS DISTINCT FROM p_medicine_id THEN
                RAISE EXCEPTION 'Idempotency key conflict across patient/medicine scope'
                    USING ERRCODE = '42501';
            END IF;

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
    v_threshold := COALESCE(p_new_threshold, v_inv.low_stock_threshold);
    v_low := v_new_balance <= v_threshold;

    INSERT INTO public.inventory_transactions (
        inventory_id, medicine_id, patient_id, transaction_type,
        quantity_change, balance_after, reference_note, idempotency_key, performed_by
    )
    VALUES (
        v_inv.id, p_medicine_id, p_patient_id, p_transaction_type,
        v_new_balance - v_inv.current_stock, v_new_balance,
        COALESCE(NULLIF(btrim(COALESCE(p_reference_note, '')), ''), 'Stock update'),
        v_clean_key, p_performed_by
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.medicine_inventory
    SET current_stock = v_new_balance,
        low_stock_threshold = v_threshold,
        last_refill_date = CASE WHEN p_transaction_type = 'manual_refill' THEN CURRENT_DATE ELSE last_refill_date END,
        last_refill_quantity = CASE WHEN p_transaction_type = 'manual_refill' THEN p_quantity_change ELSE last_refill_quantity END,
        low_stock_alert_sent = CASE WHEN v_low THEN v_inv.low_stock_alert_sent ELSE false END
    WHERE id = v_inv.id;

    RETURN QUERY SELECT v_inv.id, v_new_balance, v_threshold, v_low, v_tx_id, false;
END;
$$;

-- --------------------------------------------------------------------
-- 3. Harden admin_update_user_account (serialize last-admin invariant)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_user_account(
    p_actor_id UUID,
    p_target_user_id UUID,
    p_new_role TEXT DEFAULT NULL,
    p_new_is_active BOOLEAN DEFAULT NULL,
    p_reason TEXT DEFAULT NULL
)
RETURNS TABLE (
    id UUID,
    email TEXT,
    full_name TEXT,
    role TEXT,
    is_active BOOLEAN,
    timezone TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_actor public.profiles%ROWTYPE;
    v_target public.profiles%ROWTYPE;
    v_updated public.profiles%ROWTYPE;
    v_clean_reason TEXT;
    v_other_active_admins INT;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION '[C-01 SECURITY] Direct client invocation prohibited.' USING ERRCODE = '42501';
    END IF;

    v_clean_reason := NULLIF(btrim(COALESCE(p_reason, '')), '');
    IF v_clean_reason IS NULL OR char_length(v_clean_reason) < 3 THEN
        RAISE EXCEPTION 'An audit reason of at least 3 characters is required.' USING ERRCODE = '22023';
    END IF;

    IF p_new_role IS NULL AND p_new_is_active IS NULL THEN
        RAISE EXCEPTION 'At least one of p_new_role or p_new_is_active must be provided.' USING ERRCODE = '22023';
    END IF;

    IF p_new_role IS NOT NULL AND p_new_role NOT IN ('patient', 'caretaker', 'admin') THEN
        RAISE EXCEPTION 'Invalid role: %', p_new_role USING ERRCODE = '22023';
    END IF;

    -- Serialize concurrent admin demotion/deactivation to prevent write skew
    -- leaving zero active administrators.
    PERFORM pg_advisory_xact_lock(472026, 2);

    SELECT * INTO v_actor FROM public.profiles WHERE profiles.id = p_actor_id;
    IF NOT FOUND OR v_actor.role <> 'admin' OR v_actor.is_active <> true THEN
        RAISE EXCEPTION '[C-01 SECURITY] Actor % is not an active admin.', p_actor_id USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_target FROM public.profiles WHERE profiles.id = p_target_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target profile % not found.', p_target_user_id USING ERRCODE = 'P0002';
    END IF;

    IF p_actor_id = p_target_user_id AND p_new_is_active = false THEN
        RAISE EXCEPTION 'Admins cannot deactivate their own account.' USING ERRCODE = '22023';
    END IF;

    IF v_target.role = 'admin' AND v_target.is_active = true
       AND (COALESCE(p_new_role, v_target.role) <> 'admin' OR COALESCE(p_new_is_active, v_target.is_active) = false) THEN
        SELECT COUNT(*)::int INTO v_other_active_admins
        FROM public.profiles
        WHERE profiles.role = 'admin'
          AND profiles.is_active = true
          AND profiles.id <> p_target_user_id;

        IF v_other_active_admins = 0 THEN
            RAISE EXCEPTION 'Cannot remove or deactivate the last active administrator.' USING ERRCODE = '22023';
        END IF;
    END IF;

    UPDATE public.profiles
    SET role = COALESCE(p_new_role, profiles.role),
        is_active = COALESCE(p_new_is_active, profiles.is_active),
        updated_at = NOW()
    WHERE profiles.id = p_target_user_id
    RETURNING * INTO v_updated;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_values, new_values)
    VALUES (
        p_actor_id,
        'admin_update_user_account',
        'profile',
        p_target_user_id,
        jsonb_build_object('role', v_target.role, 'is_active', v_target.is_active),
        jsonb_build_object('role', v_updated.role, 'is_active', v_updated.is_active, 'reason', v_clean_reason)
    );

    RETURN QUERY SELECT
        v_updated.id, v_updated.email, v_updated.full_name, v_updated.role,
        v_updated.is_active, v_updated.timezone, v_updated.created_at, v_updated.updated_at;
END;
$$;

-- --------------------------------------------------------------------
-- 4. Harden medicine & dose RPCs (actor auth + schedule bounds)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_medicine_atomic(
    p_patient_id UUID,
    p_performed_by UUID,
    p_medicine JSONB,
    p_schedules JSONB DEFAULT '[]'::JSONB,
    p_initial_stock NUMERIC DEFAULT 0,
    p_low_stock_threshold NUMERIC DEFAULT 10
)
RETURNS public.medicines
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_med public.medicines%ROWTYPE;
    v_prescription_id UUID;
    v_doctor_id UUID;
    v_pres_patient UUID;
    v_pres_status TEXT;
    v_doc_patient UUID;
    v_start_date DATE;
    v_end_date DATE;
    v_units NUMERIC;
    v_sched JSONB;
    v_dose_qty NUMERIC;
    v_grace INT;
    v_days INT[];
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_performed_by, p_patient_id, 'can_edit_medicines');

    IF p_initial_stock IS NOT NULL AND (p_initial_stock = 'NaN'::numeric OR p_initial_stock < 0) THEN
        RAISE EXCEPTION 'initial_stock must be a non-negative finite number.' USING ERRCODE = '22023';
    END IF;
    IF p_low_stock_threshold IS NOT NULL AND (p_low_stock_threshold = 'NaN'::numeric OR p_low_stock_threshold < 0) THEN
        RAISE EXCEPTION 'low_stock_threshold must be a non-negative finite number.' USING ERRCODE = '22023';
    END IF;

    v_prescription_id := NULLIF(btrim(COALESCE(p_medicine->>'prescription_id', '')), '')::uuid;
    IF v_prescription_id IS NOT NULL THEN
        SELECT patient_id, status INTO v_pres_patient, v_pres_status
        FROM public.prescriptions WHERE id = v_prescription_id;
        IF NOT FOUND OR v_pres_patient IS DISTINCT FROM p_patient_id THEN
            RAISE EXCEPTION 'Referenced prescription does not belong to patient.' USING ERRCODE = '42501';
        END IF;
        IF v_pres_status = 'revoked' THEN
            RAISE EXCEPTION 'Cannot link medicine to a revoked prescription.' USING ERRCODE = '22023';
        END IF;
    END IF;

    v_doctor_id := NULLIF(btrim(COALESCE(p_medicine->>'doctor_id', '')), '')::uuid;
    IF v_doctor_id IS NOT NULL THEN
        SELECT patient_id INTO v_doc_patient FROM public.doctors WHERE id = v_doctor_id;
        IF NOT FOUND OR v_doc_patient IS DISTINCT FROM p_patient_id THEN
            RAISE EXCEPTION 'Referenced doctor does not belong to patient.' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF NULLIF(btrim(COALESCE(p_medicine->>'name', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Medicine name is required.' USING ERRCODE = '22023';
    END IF;
    IF NULLIF(btrim(COALESCE(p_medicine->>'prescribed_dosage', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Prescribed dosage is required.' USING ERRCODE = '22023';
    END IF;

    v_units := COALESCE((p_medicine->>'units_per_intake')::numeric, 1);
    IF v_units = 'NaN'::numeric OR v_units <= 0 THEN
        RAISE EXCEPTION 'units_per_intake must be greater than 0.' USING ERRCODE = '22023';
    END IF;

    v_start_date := COALESCE(NULLIF(btrim(COALESCE(p_medicine->>'start_date', '')), '')::date, CURRENT_DATE);
    v_end_date := NULLIF(btrim(COALESCE(p_medicine->>'end_date', '')), '')::date;
    IF v_end_date IS NOT NULL AND v_end_date < v_start_date THEN
        RAISE EXCEPTION 'End date cannot be earlier than start date.' USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.medicines (
        patient_id, doctor_id, prescription_id, name, brand_name, medicine_type,
        prescribed_dosage, units_per_intake, frequency, food_timing, start_date, end_date,
        prescribing_doctor_name, prescription_reference, additional_instructions, status
    )
    VALUES (
        p_patient_id,
        v_doctor_id,
        v_prescription_id,
        btrim(p_medicine->>'name'),
        NULLIF(btrim(COALESCE(p_medicine->>'brand_name', '')), ''),
        COALESCE(NULLIF(p_medicine->>'medicine_type', ''), 'tablet'),
        btrim(p_medicine->>'prescribed_dosage'),
        v_units,
        COALESCE(NULLIF(p_medicine->>'frequency', ''), 'once_daily'),
        COALESCE(NULLIF(p_medicine->>'food_timing', ''), 'after_food'),
        v_start_date,
        v_end_date,
        NULLIF(btrim(COALESCE(p_medicine->>'prescribing_doctor_name', '')), ''),
        NULLIF(btrim(COALESCE(p_medicine->>'prescription_reference', '')), ''),
        NULLIF(btrim(COALESCE(p_medicine->>'additional_instructions', '')), ''),
        'active'
    )
    RETURNING * INTO v_med;

    IF p_schedules IS NOT NULL AND jsonb_typeof(p_schedules) = 'array' THEN
        FOR v_sched IN SELECT * FROM jsonb_array_elements(p_schedules) LOOP
            v_dose_qty := COALESCE((v_sched->>'dose_quantity')::numeric, v_med.units_per_intake, 1);
            IF v_dose_qty = 'NaN'::numeric OR v_dose_qty <= 0 THEN
                RAISE EXCEPTION 'Schedule dose_quantity must be greater than 0.' USING ERRCODE = '22023';
            END IF;

            v_grace := COALESCE((v_sched->>'grace_period_minutes')::int, 30);
            IF v_grace < 0 OR v_grace > 720 THEN
                RAISE EXCEPTION 'grace_period_minutes must be between 0 and 720.' USING ERRCODE = '22023';
            END IF;

            v_days := CASE
                WHEN v_sched ? 'days_of_week'
                     AND jsonb_typeof(v_sched->'days_of_week') = 'array'
                     AND jsonb_array_length(v_sched->'days_of_week') > 0
                THEN ARRAY(SELECT jsonb_array_elements_text(v_sched->'days_of_week')::int)
                ELSE ARRAY[1,2,3,4,5,6,7]
            END;
            IF EXISTS (SELECT 1 FROM unnest(v_days) AS d WHERE d < 1 OR d > 7) THEN
                RAISE EXCEPTION 'days_of_week values must be integers between 1 and 7.' USING ERRCODE = '22023';
            END IF;

            INSERT INTO public.medication_schedules (
                medicine_id, patient_id, scheduled_time, dose_quantity, days_of_week,
                reminder_lead_minutes, follow_up_reminder_minutes, grace_period_minutes, is_active
            )
            VALUES (
                v_med.id, p_patient_id, (v_sched->>'scheduled_time')::time,
                v_dose_qty, v_days, 0, 15, v_grace, true
            );
        END LOOP;
    END IF;

    INSERT INTO public.medicine_inventory (
        medicine_id, patient_id, current_stock, low_stock_threshold, unit_name
    )
    VALUES (
        v_med.id,
        p_patient_id,
        COALESCE(p_initial_stock, 0),
        COALESCE(p_low_stock_threshold, 10),
        CASE WHEN v_med.medicine_type = 'syrup' THEN 'ml' ELSE 'tablets' END
    );

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, new_values)
    VALUES (
        p_performed_by,
        'create_medicine',
        'medicine',
        v_med.id,
        jsonb_build_object('name', v_med.name, 'prescribed_dosage', v_med.prescribed_dosage, 'status', v_med.status)
    );

    RETURN v_med;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_medicine_with_schedules_atomic(
    p_medicine_id UUID,
    p_performed_by UUID,
    p_updates JSONB,
    p_replace_schedules BOOLEAN DEFAULT FALSE,
    p_schedules JSONB DEFAULT '[]'::JSONB
)
RETURNS public.medicines
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing public.medicines%ROWTYPE;
    v_updated public.medicines%ROWTYPE;
    v_prescription_id UUID;
    v_doctor_id UUID;
    v_pres_patient UUID;
    v_pres_status TEXT;
    v_doc_patient UUID;
    v_next_start DATE;
    v_next_end DATE;
    v_next_name TEXT;
    v_next_dosage TEXT;
    v_next_units NUMERIC;
    v_sched JSONB;
    v_dose_qty NUMERIC;
    v_grace INT;
    v_days INT[];
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_existing FROM public.medicines WHERE id = p_medicine_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Medicine not found.' USING ERRCODE = 'P0002';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_performed_by, v_existing.patient_id, 'can_edit_medicines');

    IF p_updates ? 'name' THEN
        v_next_name := NULLIF(btrim(COALESCE(p_updates->>'name', '')), '');
        IF v_next_name IS NULL THEN
            RAISE EXCEPTION 'Medicine name cannot be blank.' USING ERRCODE = '22023';
        END IF;
    ELSE
        v_next_name := v_existing.name;
    END IF;

    IF p_updates ? 'prescribed_dosage' THEN
        v_next_dosage := NULLIF(btrim(COALESCE(p_updates->>'prescribed_dosage', '')), '');
        IF v_next_dosage IS NULL THEN
            RAISE EXCEPTION 'Prescribed dosage cannot be blank.' USING ERRCODE = '22023';
        END IF;
    ELSE
        v_next_dosage := v_existing.prescribed_dosage;
    END IF;

    v_next_units := CASE
        WHEN p_updates ? 'units_per_intake' THEN (p_updates->>'units_per_intake')::numeric
        ELSE v_existing.units_per_intake
    END;
    IF v_next_units IS NULL OR v_next_units = 'NaN'::numeric OR v_next_units <= 0 THEN
        RAISE EXCEPTION 'units_per_intake must be greater than 0.' USING ERRCODE = '22023';
    END IF;

    IF p_updates ? 'prescription_id' THEN
        v_prescription_id := NULLIF(btrim(COALESCE(p_updates->>'prescription_id', '')), '')::uuid;
        IF v_prescription_id IS NOT NULL THEN
            SELECT patient_id, status INTO v_pres_patient, v_pres_status
            FROM public.prescriptions WHERE id = v_prescription_id;
            IF NOT FOUND OR v_pres_patient IS DISTINCT FROM v_existing.patient_id THEN
                RAISE EXCEPTION 'Referenced prescription does not belong to patient.' USING ERRCODE = '42501';
            END IF;
            IF v_pres_status = 'revoked' THEN
                RAISE EXCEPTION 'Cannot link medicine to a revoked prescription.' USING ERRCODE = '22023';
            END IF;
        END IF;
    ELSE
        v_prescription_id := v_existing.prescription_id;
    END IF;

    IF p_updates ? 'doctor_id' THEN
        v_doctor_id := NULLIF(btrim(COALESCE(p_updates->>'doctor_id', '')), '')::uuid;
        IF v_doctor_id IS NOT NULL THEN
            SELECT patient_id INTO v_doc_patient FROM public.doctors WHERE id = v_doctor_id;
            IF NOT FOUND OR v_doc_patient IS DISTINCT FROM v_existing.patient_id THEN
                RAISE EXCEPTION 'Referenced doctor does not belong to patient.' USING ERRCODE = '42501';
            END IF;
        END IF;
    ELSE
        v_doctor_id := v_existing.doctor_id;
    END IF;

    v_next_start := CASE WHEN p_updates ? 'start_date' THEN (p_updates->>'start_date')::date ELSE v_existing.start_date END;
    v_next_end := CASE WHEN p_updates ? 'end_date' THEN NULLIF(btrim(COALESCE(p_updates->>'end_date', '')), '')::date ELSE v_existing.end_date END;
    IF v_next_end IS NOT NULL AND v_next_end < v_next_start THEN
        RAISE EXCEPTION 'End date cannot be earlier than start date.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.medicines
    SET name = v_next_name,
        brand_name = CASE WHEN p_updates ? 'brand_name' THEN NULLIF(btrim(COALESCE(p_updates->>'brand_name', '')), '') ELSE brand_name END,
        medicine_type = COALESCE(NULLIF(p_updates->>'medicine_type', ''), medicine_type),
        prescribed_dosage = v_next_dosage,
        units_per_intake = v_next_units,
        frequency = COALESCE(NULLIF(p_updates->>'frequency', ''), frequency),
        food_timing = COALESCE(NULLIF(p_updates->>'food_timing', ''), food_timing),
        start_date = v_next_start,
        end_date = v_next_end,
        doctor_id = v_doctor_id,
        prescription_id = v_prescription_id,
        prescribing_doctor_name = CASE WHEN p_updates ? 'prescribing_doctor_name' THEN NULLIF(btrim(COALESCE(p_updates->>'prescribing_doctor_name', '')), '') ELSE prescribing_doctor_name END,
        prescription_reference = CASE WHEN p_updates ? 'prescription_reference' THEN NULLIF(btrim(COALESCE(p_updates->>'prescription_reference', '')), '') ELSE prescription_reference END,
        additional_instructions = CASE WHEN p_updates ? 'additional_instructions' THEN NULLIF(btrim(COALESCE(p_updates->>'additional_instructions', '')), '') ELSE additional_instructions END
    WHERE id = p_medicine_id
    RETURNING * INTO v_updated;

    IF p_replace_schedules THEN
        UPDATE public.medication_schedules
        SET is_active = false
        WHERE medicine_id = p_medicine_id AND is_active = true;

        IF p_schedules IS NOT NULL AND jsonb_typeof(p_schedules) = 'array' THEN
            FOR v_sched IN SELECT * FROM jsonb_array_elements(p_schedules) LOOP
                v_dose_qty := COALESCE((v_sched->>'dose_quantity')::numeric, v_updated.units_per_intake, 1);
                IF v_dose_qty = 'NaN'::numeric OR v_dose_qty <= 0 THEN
                    RAISE EXCEPTION 'Schedule dose_quantity must be greater than 0.' USING ERRCODE = '22023';
                END IF;

                v_grace := COALESCE((v_sched->>'grace_period_minutes')::int, 30);
                IF v_grace < 0 OR v_grace > 720 THEN
                    RAISE EXCEPTION 'grace_period_minutes must be between 0 and 720.' USING ERRCODE = '22023';
                END IF;

                v_days := CASE
                    WHEN v_sched ? 'days_of_week'
                         AND jsonb_typeof(v_sched->'days_of_week') = 'array'
                         AND jsonb_array_length(v_sched->'days_of_week') > 0
                    THEN ARRAY(SELECT jsonb_array_elements_text(v_sched->'days_of_week')::int)
                    ELSE ARRAY[1,2,3,4,5,6,7]
                END;
                IF EXISTS (SELECT 1 FROM unnest(v_days) AS d WHERE d < 1 OR d > 7) THEN
                    RAISE EXCEPTION 'days_of_week values must be integers between 1 and 7.' USING ERRCODE = '22023';
                END IF;

                INSERT INTO public.medication_schedules (
                    medicine_id, patient_id, scheduled_time, dose_quantity, days_of_week,
                    reminder_lead_minutes, follow_up_reminder_minutes, grace_period_minutes, is_active
                )
                VALUES (
                    p_medicine_id, v_existing.patient_id, (v_sched->>'scheduled_time')::time,
                    v_dose_qty, v_days, 0, 15, v_grace, true
                );
            END LOOP;
        END IF;
    END IF;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_values, new_values)
    VALUES (
        p_performed_by,
        'update_medicine',
        'medicine',
        p_medicine_id,
        jsonb_build_object('name', v_existing.name, 'prescribed_dosage', v_existing.prescribed_dosage),
        jsonb_build_object('name', v_updated.name, 'prescribed_dosage', v_updated.prescribed_dosage, 'schedules_replaced', p_replace_schedules)
    );

    RETURN v_updated;
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_dose_atomic(
    p_dose_id UUID,
    p_performed_by UUID,
    p_notes TEXT DEFAULT NULL
)
RETURNS TABLE (
    transitioned BOOLEAN,
    previous_status TEXT,
    dose JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing public.scheduled_doses%ROWTYPE;
    v_updated public.scheduled_doses%ROWTYPE;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_existing FROM public.scheduled_doses WHERE id = p_dose_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Scheduled dose not found.' USING ERRCODE = 'P0002';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_performed_by, v_existing.patient_id, 'can_confirm_doses');

    IF v_existing.status = 'taken' THEN
        RETURN QUERY SELECT false, v_existing.status, to_jsonb(v_existing);
        RETURN;
    END IF;

    UPDATE public.scheduled_doses
    SET status = 'taken',
        confirmed_at = NOW(),
        confirmed_by = p_performed_by
    WHERE id = p_dose_id
    RETURNING * INTO v_updated;

    INSERT INTO public.medication_logs (
        dose_id, medicine_id, patient_id, action, performed_by,
        original_status, new_status, notes
    )
    VALUES (
        v_updated.id, v_updated.medicine_id, v_updated.patient_id,
        'marked_taken', p_performed_by, v_existing.status, 'taken',
        COALESCE(
            NULLIF(btrim(COALESCE(p_notes, '')), ''),
            CASE WHEN v_existing.status = 'overdue' THEN 'Confirmed after grace period' ELSE 'Taken on schedule' END
        )
    );

    RETURN QUERY SELECT true, v_existing.status, to_jsonb(v_updated);
END;
$$;

-- --------------------------------------------------------------------
-- 5. Harden prescription revocation & add atomic prescription update
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.revoke_prescription_atomic(
    p_prescription_id UUID,
    p_patient_id UUID,
    p_reason TEXT DEFAULT 'Revoked by patient'
)
RETURNS TABLE (
    prescription JSONB,
    storage_path TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing public.prescriptions%ROWTYPE;
    v_updated public.prescriptions%ROWTYPE;
    v_next_rev INT;
    v_clean_reason TEXT;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_patient_id, p_patient_id, NULL);

    SELECT * INTO v_existing
    FROM public.prescriptions
    WHERE id = p_prescription_id AND patient_id = p_patient_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Prescription not found.' USING ERRCODE = 'P0002';
    END IF;

    IF v_existing.status = 'revoked' THEN
        RETURN QUERY SELECT
            jsonb_build_object(
                'id', v_existing.id,
                'patient_id', v_existing.patient_id,
                'doctor_id', v_existing.doctor_id,
                'doctor_name', v_existing.doctor_name,
                'prescription_date', v_existing.prescription_date,
                'status', v_existing.status,
                'revoked_at', v_existing.revoked_at,
                'revoked_reason', v_existing.revoked_reason,
                'updated_at', v_existing.updated_at
            ),
            v_existing.file_url;
        RETURN;
    END IF;

    v_clean_reason := COALESCE(NULLIF(btrim(COALESCE(p_reason, '')), ''), 'Revoked by patient');

    UPDATE public.prescriptions
    SET status = 'revoked',
        revoked_at = COALESCE(revoked_at, NOW()),
        revoked_reason = v_clean_reason
    WHERE id = p_prescription_id
    RETURNING * INTO v_updated;

    SELECT COALESCE(MAX(revision_number), 0) + 1 INTO v_next_rev
    FROM public.prescription_revisions
    WHERE prescription_id = p_prescription_id;

    INSERT INTO public.prescription_revisions (
        prescription_id, revision_number, change_summary, previous_file_url, updated_by
    )
    VALUES (
        p_prescription_id, v_next_rev, 'Revoked: ' || v_clean_reason, NULL, p_patient_id
    );

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_values, new_values)
    VALUES (
        p_patient_id,
        'revoke_prescription',
        'prescription',
        p_prescription_id,
        jsonb_build_object('status', v_existing.status),
        jsonb_build_object('status', 'revoked', 'reason', v_clean_reason)
    );

    RETURN QUERY SELECT
        jsonb_build_object(
            'id', v_updated.id,
            'patient_id', v_updated.patient_id,
            'doctor_id', v_updated.doctor_id,
            'doctor_name', v_updated.doctor_name,
            'prescription_date', v_updated.prescription_date,
            'status', v_updated.status,
            'revoked_at', v_updated.revoked_at,
            'revoked_reason', v_updated.revoked_reason,
            'updated_at', v_updated.updated_at
        ),
        v_existing.file_url;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_prescription_atomic(
    p_prescription_id UUID,
    p_patient_id UUID,
    p_updates JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing public.prescriptions%ROWTYPE;
    v_updated public.prescriptions%ROWTYPE;
    v_doctor_id UUID;
    v_doc_patient UUID;
    v_doc_name TEXT;
    v_next_date DATE;
    v_next_valid_until DATE;
    v_next_rev INT;
    v_change_summary TEXT;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_patient_id, p_patient_id, NULL);

    SELECT * INTO v_existing
    FROM public.prescriptions
    WHERE id = p_prescription_id AND patient_id = p_patient_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Prescription not found.' USING ERRCODE = 'P0002';
    END IF;

    IF v_existing.status = 'revoked' THEN
        RAISE EXCEPTION 'Revoked prescriptions cannot be edited.' USING ERRCODE = '22023';
    END IF;

    IF p_updates ? 'doctor_id' THEN
        v_doctor_id := NULLIF(btrim(COALESCE(p_updates->>'doctor_id', '')), '')::uuid;
        IF v_doctor_id IS NOT NULL THEN
            SELECT patient_id, name INTO v_doc_patient, v_doc_name
            FROM public.doctors WHERE id = v_doctor_id;
            IF NOT FOUND OR v_doc_patient IS DISTINCT FROM p_patient_id THEN
                RAISE EXCEPTION 'Referenced doctor does not belong to patient.' USING ERRCODE = '42501';
            END IF;
        END IF;
    ELSE
        v_doctor_id := v_existing.doctor_id;
    END IF;

    v_next_date := CASE
        WHEN p_updates ? 'prescription_date' AND NULLIF(btrim(COALESCE(p_updates->>'prescription_date', '')), '') IS NOT NULL
        THEN (p_updates->>'prescription_date')::date
        ELSE v_existing.prescription_date
    END;

    v_next_valid_until := CASE
        WHEN p_updates ? 'valid_until' THEN NULLIF(btrim(COALESCE(p_updates->>'valid_until', '')), '')::date
        ELSE v_existing.valid_until
    END;

    IF v_next_valid_until IS NOT NULL AND v_next_valid_until < v_next_date THEN
        RAISE EXCEPTION 'valid_until cannot be earlier than prescription_date.' USING ERRCODE = '22023';
    END IF;

    UPDATE public.prescriptions
    SET doctor_id = v_doctor_id,
        doctor_name = CASE
            WHEN p_updates ? 'doctor_name' AND NULLIF(btrim(COALESCE(p_updates->>'doctor_name', '')), '') IS NOT NULL
                THEN btrim(p_updates->>'doctor_name')
            WHEN p_updates ? 'doctor_id' AND v_doctor_id IS NOT NULL AND v_doc_name IS NOT NULL
                THEN v_doc_name
            WHEN p_updates ? 'doctor_name'
                THEN NULL
            ELSE doctor_name
        END,
        prescription_date = v_next_date,
        valid_until = v_next_valid_until,
        diagnosis = CASE WHEN p_updates ? 'diagnosis' THEN NULLIF(btrim(COALESCE(p_updates->>'diagnosis', '')), '') ELSE diagnosis END,
        notes = CASE WHEN p_updates ? 'notes' THEN NULLIF(btrim(COALESCE(p_updates->>'notes', '')), '') ELSE notes END
    WHERE id = p_prescription_id
    RETURNING * INTO v_updated;

    SELECT COALESCE(MAX(revision_number), 0) + 1 INTO v_next_rev
    FROM public.prescription_revisions
    WHERE prescription_id = p_prescription_id;

    v_change_summary := COALESCE(
        NULLIF(btrim(COALESCE(p_updates->>'change_summary', '')), ''),
        'Updated prescription metadata'
    );

    INSERT INTO public.prescription_revisions (
        prescription_id, revision_number, change_summary, previous_file_url, updated_by
    )
    VALUES (
        p_prescription_id, v_next_rev, v_change_summary, NULL, p_patient_id
    );

    RETURN jsonb_build_object(
        'id', v_updated.id,
        'patient_id', v_updated.patient_id,
        'doctor_id', v_updated.doctor_id,
        'doctor_name', v_updated.doctor_name,
        'prescription_date', v_updated.prescription_date,
        'valid_until', v_updated.valid_until,
        'diagnosis', v_updated.diagnosis,
        'file_name', v_updated.file_name,
        'file_type', v_updated.file_type,
        'file_size', v_updated.file_size,
        'notes', v_updated.notes,
        'status', v_updated.status,
        'updated_at', v_updated.updated_at
    );
END;
$$;

-- --------------------------------------------------------------------
-- 6. Complete atomic caretaker lifecycle RPCs (invite, accept, perms, revoke)
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.invite_caretaker_atomic(
    p_patient_id UUID,
    p_invite_email TEXT,
    p_invite_phone TEXT,
    p_relationship_type TEXT,
    p_permission_level TEXT,
    p_can_receive_overdue_alerts BOOLEAN,
    p_can_receive_missed_alerts BOOLEAN,
    p_can_receive_stock_alerts BOOLEAN,
    p_can_receive_daily_summary BOOLEAN,
    p_can_receive_weekly_reports BOOLEAN,
    p_can_edit_medicines BOOLEAN,
    p_can_confirm_doses BOOLEAN,
    p_notification_channels TEXT[],
    p_invite_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_clean_email TEXT;
    v_clean_token TEXT;
    v_existing_user_id UUID;
    v_existing_user_active BOOLEAN;
    v_existing_status TEXT;
    v_rel public.patient_caretaker_relationships%ROWTYPE;
    v_perms public.caretaker_permissions%ROWTYPE;
    v_is_ro BOOLEAN;
    v_channels TEXT[];
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_patient_id, p_patient_id, NULL);

    v_clean_email := lower(btrim(COALESCE(p_invite_email, '')));
    IF v_clean_email = '' THEN
        RAISE EXCEPTION 'Valid caretaker email is required.' USING ERRCODE = '22023';
    END IF;

    v_clean_token := NULLIF(btrim(COALESCE(p_invite_token, '')), '');
    IF v_clean_token IS NULL OR char_length(v_clean_token) < 32 THEN
        RAISE EXCEPTION 'A cryptographically strong invite token is required.' USING ERRCODE = '22023';
    END IF;

    IF p_permission_level NOT IN ('primary', 'secondary', 'read_only') THEN
        RAISE EXCEPTION 'Invalid permission level: %', p_permission_level USING ERRCODE = '22023';
    END IF;

    IF EXISTS (SELECT 1 FROM public.profiles WHERE id = p_patient_id AND lower(email) = v_clean_email) THEN
        RAISE EXCEPTION 'You cannot invite yourself as a caretaker.' USING ERRCODE = '22023';
    END IF;

    SELECT status INTO v_existing_status
    FROM public.patient_caretaker_relationships
    WHERE patient_id = p_patient_id
      AND lower(invite_email) = v_clean_email
      AND status IN ('pending', 'accepted')
    LIMIT 1;

    IF FOUND THEN
        IF v_existing_status = 'accepted' THEN
            RAISE EXCEPTION 'This caretaker already has active access.' USING ERRCODE = '22023';
        ELSE
            RAISE EXCEPTION 'A pending invitation already exists for this email.' USING ERRCODE = '22023';
        END IF;
    END IF;

    SELECT id, is_active INTO v_existing_user_id, v_existing_user_active
    FROM public.profiles
    WHERE lower(email) = v_clean_email
    LIMIT 1;

    IF v_existing_user_id = p_patient_id THEN
        RAISE EXCEPTION 'You cannot invite yourself as a caretaker.' USING ERRCODE = '22023';
    END IF;

    v_channels := COALESCE(NULLIF(p_notification_channels, '{}'), ARRAY['in_app', 'email']);
    IF EXISTS (
        SELECT 1 FROM unnest(v_channels) AS ch
        WHERE ch NOT IN ('in_app', 'email', 'whatsapp', 'sms', 'push')
    ) THEN
        RAISE EXCEPTION 'Invalid notification channel specified.' USING ERRCODE = '22023';
    END IF;

    v_is_ro := (p_permission_level = 'read_only');

    INSERT INTO public.patient_caretaker_relationships (
        patient_id, caretaker_id, invite_email, invite_phone,
        invite_token, relationship_type, status
    )
    VALUES (
        p_patient_id, v_existing_user_id, v_clean_email,
        NULLIF(btrim(COALESCE(p_invite_phone, '')), ''),
        v_clean_token,
        COALESCE(NULLIF(btrim(COALESCE(p_relationship_type, '')), ''), 'family'),
        'pending'
    )
    RETURNING * INTO v_rel;

    INSERT INTO public.caretaker_permissions (
        relationship_id, permission_level,
        can_receive_overdue_alerts, can_receive_missed_alerts,
        can_receive_stock_alerts, can_receive_daily_summary,
        can_receive_weekly_reports, can_edit_medicines,
        can_confirm_doses, notification_channels
    )
    VALUES (
        v_rel.id, p_permission_level,
        COALESCE(p_can_receive_overdue_alerts, true),
        COALESCE(p_can_receive_missed_alerts, true),
        COALESCE(p_can_receive_stock_alerts, true),
        COALESCE(p_can_receive_daily_summary, true),
        COALESCE(p_can_receive_weekly_reports, true),
        CASE WHEN v_is_ro THEN false ELSE COALESCE(p_can_edit_medicines, false) END,
        CASE WHEN v_is_ro THEN false ELSE COALESCE(p_can_confirm_doses, true) END,
        v_channels
    )
    RETURNING * INTO v_perms;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, new_values)
    VALUES (
        p_patient_id,
        'invite_caretaker',
        'patient_caretaker_relationship',
        v_rel.id,
        jsonb_build_object('invite_email', v_clean_email, 'permission_level', p_permission_level, 'status', 'pending')
    );

    RETURN jsonb_build_object(
        'relationship', to_jsonb(v_rel),
        'permissions', to_jsonb(v_perms),
        'existing_user_id', v_existing_user_id,
        'existing_user_active', COALESCE(v_existing_user_active, false)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.accept_caretaker_invitation_atomic(
    p_invite_token TEXT,
    p_caretaker_user_id UUID,
    p_caretaker_email TEXT,
    p_rotated_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rel public.patient_caretaker_relationships%ROWTYPE;
    v_updated public.patient_caretaker_relationships%ROWTYPE;
    v_clean_token TEXT;
    v_clean_rotated TEXT;
    v_caretaker_active BOOLEAN;
    v_patient_active BOOLEAN;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    v_clean_token := NULLIF(btrim(COALESCE(p_invite_token, '')), '');
    v_clean_rotated := NULLIF(btrim(COALESCE(p_rotated_token, '')), '');
    IF v_clean_token IS NULL THEN
        RAISE EXCEPTION 'Invitation token is required.' USING ERRCODE = '22023';
    END IF;
    IF v_clean_rotated IS NULL OR char_length(v_clean_rotated) < 32 OR v_clean_rotated = v_clean_token THEN
        RAISE EXCEPTION 'A fresh rotated invite token is required.' USING ERRCODE = '22023';
    END IF;

    SELECT is_active INTO v_caretaker_active FROM public.profiles WHERE id = p_caretaker_user_id;
    IF NOT FOUND OR v_caretaker_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Caretaker account is missing or inactive.' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_rel
    FROM public.patient_caretaker_relationships
    WHERE invite_token = v_clean_token
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invitation token.' USING ERRCODE = 'P0002';
    END IF;

    SELECT is_active INTO v_patient_active FROM public.profiles WHERE id = v_rel.patient_id;
    IF NOT FOUND OR v_patient_active IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Inviting patient account is inactive.' USING ERRCODE = '42501';
    END IF;

    IF v_rel.status <> 'pending' THEN
        RAISE EXCEPTION 'Invitation is no longer pending (status: %).', v_rel.status USING ERRCODE = '22023';
    END IF;

    IF v_rel.patient_id = p_caretaker_user_id THEN
        RAISE EXCEPTION 'You cannot accept your own caretaker invitation.' USING ERRCODE = '22023';
    END IF;

    IF v_rel.caretaker_id IS NOT NULL AND v_rel.caretaker_id IS DISTINCT FROM p_caretaker_user_id THEN
        RAISE EXCEPTION 'This invitation is bound to a different caretaker account.' USING ERRCODE = '42501';
    END IF;

    IF lower(btrim(v_rel.invite_email)) <> lower(btrim(COALESCE(p_caretaker_email, ''))) THEN
        RAISE EXCEPTION 'This invitation was issued to a different email address.' USING ERRCODE = '42501';
    END IF;

    UPDATE public.patient_caretaker_relationships
    SET caretaker_id = p_caretaker_user_id,
        status = 'accepted',
        responded_at = NOW(),
        invite_token = v_clean_rotated
    WHERE id = v_rel.id
    RETURNING * INTO v_updated;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, new_values)
    VALUES (
        p_caretaker_user_id,
        'accept_caretaker_invitation',
        'patient_caretaker_relationship',
        v_updated.id,
        jsonb_build_object('patient_id', v_updated.patient_id, 'status', v_updated.status)
    );

    RETURN jsonb_build_object(
        'id', v_updated.id,
        'patient_id', v_updated.patient_id,
        'caretaker_id', v_updated.caretaker_id,
        'relationship_type', v_updated.relationship_type,
        'status', v_updated.status,
        'invited_at', v_updated.invited_at,
        'responded_at', v_updated.responded_at
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_caretaker_permissions_atomic(
    p_relationship_id UUID,
    p_patient_id UUID,
    p_updates JSONB
)
RETURNS public.caretaker_permissions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rel public.patient_caretaker_relationships%ROWTYPE;
    v_existing public.caretaker_permissions%ROWTYPE;
    v_updated public.caretaker_permissions%ROWTYPE;
    v_next_level TEXT;
    v_next_edit BOOLEAN;
    v_next_confirm BOOLEAN;
    v_next_channels TEXT[];
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_patient_id, p_patient_id, NULL);

    SELECT * INTO v_rel
    FROM public.patient_caretaker_relationships
    WHERE id = p_relationship_id AND patient_id = p_patient_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Caretaker relationship not found.' USING ERRCODE = 'P0002';
    END IF;

    IF v_rel.status IN ('revoked', 'rejected') THEN
        RAISE EXCEPTION 'Cannot update permissions for a % caretaker relationship.', v_rel.status USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing
    FROM public.caretaker_permissions
    WHERE relationship_id = p_relationship_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Caretaker permission record not found.' USING ERRCODE = 'P0002';
    END IF;

    v_next_level := COALESCE(NULLIF(p_updates->>'permission_level', ''), v_existing.permission_level);
    IF v_next_level NOT IN ('primary', 'secondary', 'read_only') THEN
        RAISE EXCEPTION 'Invalid permission level: %', v_next_level USING ERRCODE = '22023';
    END IF;

    IF v_next_level = 'read_only' THEN
        v_next_edit := false;
        v_next_confirm := false;
    ELSE
        v_next_edit := CASE WHEN p_updates ? 'can_edit_medicines' THEN (p_updates->>'can_edit_medicines')::boolean ELSE v_existing.can_edit_medicines END;
        v_next_confirm := CASE WHEN p_updates ? 'can_confirm_doses' THEN (p_updates->>'can_confirm_doses')::boolean ELSE v_existing.can_confirm_doses END;
    END IF;

    IF p_updates ? 'notification_channels' THEN
        IF jsonb_typeof(p_updates->'notification_channels') <> 'array' OR jsonb_array_length(p_updates->'notification_channels') = 0 THEN
            RAISE EXCEPTION 'notification_channels must be a non-empty array.' USING ERRCODE = '22023';
        END IF;
        v_next_channels := ARRAY(SELECT jsonb_array_elements_text(p_updates->'notification_channels'));
        IF EXISTS (
            SELECT 1 FROM unnest(v_next_channels) AS ch
            WHERE ch NOT IN ('in_app', 'email', 'whatsapp', 'sms', 'push')
        ) THEN
            RAISE EXCEPTION 'Invalid notification channel specified.' USING ERRCODE = '22023';
        END IF;
    ELSE
        v_next_channels := v_existing.notification_channels;
    END IF;

    UPDATE public.caretaker_permissions
    SET permission_level = v_next_level,
        can_receive_overdue_alerts = CASE WHEN p_updates ? 'can_receive_overdue_alerts' THEN (p_updates->>'can_receive_overdue_alerts')::boolean ELSE can_receive_overdue_alerts END,
        can_receive_missed_alerts = CASE WHEN p_updates ? 'can_receive_missed_alerts' THEN (p_updates->>'can_receive_missed_alerts')::boolean ELSE can_receive_missed_alerts END,
        can_receive_stock_alerts = CASE WHEN p_updates ? 'can_receive_stock_alerts' THEN (p_updates->>'can_receive_stock_alerts')::boolean ELSE can_receive_stock_alerts END,
        can_receive_daily_summary = CASE WHEN p_updates ? 'can_receive_daily_summary' THEN (p_updates->>'can_receive_daily_summary')::boolean ELSE can_receive_daily_summary END,
        can_receive_weekly_reports = CASE WHEN p_updates ? 'can_receive_weekly_reports' THEN (p_updates->>'can_receive_weekly_reports')::boolean ELSE can_receive_weekly_reports END,
        can_edit_medicines = v_next_edit,
        can_confirm_doses = v_next_confirm,
        notification_channels = v_next_channels
    WHERE relationship_id = p_relationship_id
    RETURNING * INTO v_updated;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_values, new_values)
    VALUES (
        p_patient_id,
        'update_caretaker_permissions',
        'patient_caretaker_relationship',
        p_relationship_id,
        jsonb_build_object(
            'permission_level', v_existing.permission_level,
            'can_edit_medicines', v_existing.can_edit_medicines,
            'can_confirm_doses', v_existing.can_confirm_doses
        ),
        jsonb_build_object(
            'permission_level', v_updated.permission_level,
            'can_edit_medicines', v_updated.can_edit_medicines,
            'can_confirm_doses', v_updated.can_confirm_doses
        )
    );

    RETURN v_updated;
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_caretaker_atomic(
    p_relationship_id UUID,
    p_patient_id UUID,
    p_rotated_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rel public.patient_caretaker_relationships%ROWTYPE;
    v_updated public.patient_caretaker_relationships%ROWTYPE;
    v_clean_rotated TEXT;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    PERFORM public.assert_actor_can_access_patient(p_patient_id, p_patient_id, NULL);

    v_clean_rotated := NULLIF(btrim(COALESCE(p_rotated_token, '')), '');
    IF v_clean_rotated IS NULL OR char_length(v_clean_rotated) < 32 THEN
        RAISE EXCEPTION 'A fresh rotated invite token is required.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_rel
    FROM public.patient_caretaker_relationships
    WHERE id = p_relationship_id AND patient_id = p_patient_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Caretaker relationship not found or access denied.' USING ERRCODE = 'P0002';
    END IF;

    IF v_rel.status = 'revoked' THEN
        RETURN jsonb_build_object('id', v_rel.id, 'status', v_rel.status, 'already_revoked', true);
    END IF;

    UPDATE public.patient_caretaker_relationships
    SET status = 'revoked',
        invite_token = v_clean_rotated,
        responded_at = NOW()
    WHERE id = p_relationship_id
    RETURNING * INTO v_updated;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, old_values, new_values)
    VALUES (
        p_patient_id,
        'revoke_caretaker',
        'patient_caretaker_relationship',
        v_updated.id,
        jsonb_build_object('status', v_rel.status, 'caretaker_id', v_rel.caretaker_id),
        jsonb_build_object('status', 'revoked', 'caretaker_id', v_updated.caretaker_id)
    );

    RETURN jsonb_build_object('id', v_updated.id, 'status', v_updated.status, 'already_revoked', false);
END;
$$;

-- --------------------------------------------------------------------
-- 7. Harden consume_rate_limit_atomic & add bounded expired-bucket cleanup
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.consume_rate_limit_atomic(
    p_bucket_key TEXT,
    p_window_ms INT
)
RETURNS TABLE (
    request_count INT,
    reset_at_ms BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_safe_window_ms INT;
    v_new_reset TIMESTAMPTZ;
    v_row public.rate_limit_buckets%ROWTYPE;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

    v_safe_window_ms := LEAST(GREATEST(COALESCE(p_window_ms, 60000), 1000), 86400000);
    v_new_reset := v_now + make_interval(secs => v_safe_window_ms / 1000.0);

    INSERT INTO public.rate_limit_buckets (bucket_key, request_count, reset_at, updated_at)
    VALUES (p_bucket_key, 1, v_new_reset, v_now)
    ON CONFLICT (bucket_key) DO UPDATE
    SET request_count = CASE
            WHEN rate_limit_buckets.reset_at <= v_now THEN 1
            ELSE rate_limit_buckets.request_count + 1
        END,
        reset_at = CASE
            WHEN rate_limit_buckets.reset_at <= v_now THEN v_new_reset
            ELSE rate_limit_buckets.reset_at
        END,
        updated_at = v_now
    RETURNING * INTO v_row;

    RETURN QUERY SELECT
        v_row.request_count,
        (EXTRACT(EPOCH FROM v_row.reset_at) * 1000)::BIGINT;
END;
$$;

CREATE OR REPLACE FUNCTION public.cleanup_expired_rate_limit_buckets(
    p_max_rows INT DEFAULT 1000
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INT;
    v_deleted INT;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    v_limit := LEAST(GREATEST(COALESCE(p_max_rows, 1000), 1), 10000);

    WITH doomed AS (
        SELECT bucket_key
        FROM public.rate_limit_buckets
        WHERE reset_at < NOW() - INTERVAL '5 minutes'
        ORDER BY reset_at ASC
        LIMIT v_limit
    )
    DELETE FROM public.rate_limit_buckets b
    USING doomed d
    WHERE b.bucket_key = d.bucket_key;

    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

-- Restrict ALL service_role-only RPCs strictly
DO $$
DECLARE
    sig TEXT;
BEGIN
    FOREACH sig IN ARRAY ARRAY[
        'public.assert_actor_can_access_patient(UUID, UUID, TEXT)',
        'public.adjust_medicine_stock_atomic(UUID, UUID, NUMERIC, TEXT, TEXT, UUID, NUMERIC, TEXT)',
        'public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT)',
        'public.create_medicine_atomic(UUID, UUID, JSONB, JSONB, NUMERIC, NUMERIC)',
        'public.update_medicine_with_schedules_atomic(UUID, UUID, JSONB, BOOLEAN, JSONB)',
        'public.confirm_dose_atomic(UUID, UUID, TEXT)',
        'public.revoke_prescription_atomic(UUID, UUID, TEXT)',
        'public.update_prescription_atomic(UUID, UUID, JSONB)',
        'public.invite_caretaker_atomic(UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, TEXT[], TEXT)',
        'public.accept_caretaker_invitation_atomic(TEXT, UUID, TEXT, TEXT)',
        'public.update_caretaker_permissions_atomic(UUID, UUID, JSONB)',
        'public.revoke_caretaker_atomic(UUID, UUID, TEXT)',
        'public.consume_rate_limit_atomic(TEXT, INT)',
        'public.cleanup_expired_rate_limit_buckets(INT)'
    ]
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', sig);
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', sig);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', sig);
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', sig);
        END IF;
    END LOOP;
END
$$;

