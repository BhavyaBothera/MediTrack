-- ====================================================================
-- MediTrack - Database Migration 010: Forward Hardening, Active-Account
-- RLS Enforcement, Transactional Domain RPCs & Rate-Limit Store
-- ====================================================================
-- Forward-only, non-destructive migration. Preserves migrations 001-009.
-- Addresses defects identified during Phase 5.3 review of 008 & 009:
--   1. Active-account gating (`is_active_user()`) across domain RLS and
--      storage policies so deactivated users lose PostgREST access immediately.
--   2. Closes cross-tenant `p_idempotency_key` return leak in
--      `adjust_medicine_stock_atomic()`.
--   3. Blocks last-active-admin demotion, blank reasons, empty updates, and
--      non-trusted JWT callers in `admin_update_user_account()`.
--   4. Locks `invite_email`, `invite_token`, and `revoked -> pending`
--      transitions in `enforce_relationship_consent_boundary()`.
--   5. Adds `service_role`-only transactional RPCs for medicine creation,
--      schedule replacement, dose confirmation/skip/correction (separate
--      from inventory!), prescription revocation, caretaker acceptance/
--      revocation, and optional multi-instance PostgreSQL rate limiting.
-- ====================================================================

-- --------------------------------------------------------------------
-- 1. Active-user helper & stricter JWT-role resolution helper
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.profiles
        WHERE id = auth.uid()
          AND is_active = true
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_active_user() FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_active_user() FROM anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_active_user() TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_active_user() FROM authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_active_user() TO service_role';
    END IF;
END
$$;

-- Helper returning true only when invoked by a trusted server role
-- (never when PostgREST JWT claim role is 'anon' or 'authenticated').
CREATE OR REPLACE FUNCTION public.is_trusted_server_context()
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_jwt_role TEXT;
BEGIN
    v_jwt_role := COALESCE(
        NULLIF(current_setting('request.jwt.claim.role', true), ''),
        NULLIF(
            CASE
                WHEN NULLIF(current_setting('request.jwt.claims', true), '') IS NOT NULL
                THEN (current_setting('request.jwt.claims', true)::jsonb ->> 'role')
                ELSE NULL
            END,
            ''
        ),
        ''
    );

    IF v_jwt_role IN ('anon', 'authenticated') THEN
        RETURN FALSE;
    END IF;

    IF v_jwt_role = 'service_role' THEN
        RETURN TRUE;
    END IF;

    RETURN current_user IN ('postgres', 'supabase_admin', 'service_role');
END;
$$;

REVOKE ALL ON FUNCTION public.is_trusted_server_context() FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_trusted_server_context() TO authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_trusted_server_context() TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_trusted_server_context() TO service_role';
    END IF;
END
$$;

-- --------------------------------------------------------------------
-- 2. Harden profile privilege & caretaker consent triggers
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_profile_privilege_boundary()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.role IS DISTINCT FROM 'patient' AND NEW.role IS DISTINCT FROM 'caretaker' THEN
                RAISE EXCEPTION '[C-01 SECURITY] Public profile creation cannot assign role "%".', NEW.role
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.is_active IS DISTINCT FROM true THEN
                RAISE EXCEPTION '[C-01 SECURITY] Public profile creation cannot override is_active.'
                    USING ERRCODE = '42501';
            END IF;
        ELSIF TG_OP = 'UPDATE' THEN
            IF NEW.role IS DISTINCT FROM OLD.role THEN
                RAISE EXCEPTION '[C-01 SECURITY] Users cannot modify their own profile role.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
                RAISE EXCEPTION '[C-01 SECURITY] Users cannot modify their own active status.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.id IS DISTINCT FROM OLD.id THEN
                RAISE EXCEPTION '[C-01 SECURITY] Profile ID is immutable.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.email IS DISTINCT FROM OLD.email THEN
                RAISE EXCEPTION '[C-01 SECURITY] Profile email must be changed through Supabase Auth.'
                    USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_profile_privilege_boundary() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.enforce_relationship_consent_boundary()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        IF TG_OP = 'INSERT' THEN
            IF NEW.status <> 'pending' THEN
                RAISE EXCEPTION '[H-04 SECURITY] New caretaker relationships must start in pending status.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.caretaker_id IS NOT NULL AND NEW.caretaker_id = NEW.patient_id THEN
                RAISE EXCEPTION '[H-04 SECURITY] Patient cannot link themselves as their own caretaker.'
                    USING ERRCODE = '42501';
            END IF;
        ELSIF TG_OP = 'UPDATE' THEN
            IF NEW.patient_id IS DISTINCT FROM OLD.patient_id THEN
                RAISE EXCEPTION '[H-04 SECURITY] Relationship patient_id is immutable.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.caretaker_id IS DISTINCT FROM OLD.caretaker_id THEN
                RAISE EXCEPTION '[H-04 SECURITY] Relationship caretaker_id can only be bound by the trusted invitation service.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.invite_email IS DISTINCT FROM OLD.invite_email THEN
                RAISE EXCEPTION '[H-04 SECURITY] Invitation email cannot be altered after creation.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.invite_token IS DISTINCT FROM OLD.invite_token THEN
                RAISE EXCEPTION '[H-04 SECURITY] Invitation token cannot be modified directly.'
                    USING ERRCODE = '42501';
            END IF;
            IF OLD.status IN ('revoked', 'rejected') AND NEW.status IS DISTINCT FROM OLD.status THEN
                RAISE EXCEPTION '[H-04 SECURITY] Revoked or rejected relationships cannot be reopened directly.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.status = 'accepted' AND OLD.status IS DISTINCT FROM 'accepted' THEN
                RAISE EXCEPTION '[H-04 SECURITY] Invitations cannot be marked accepted directly; explicit caretaker acceptance via backend is required.'
                    USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_relationship_consent_boundary() FROM PUBLIC;

-- --------------------------------------------------------------------
-- 3. Tighten RLS policies to enforce `is_active_user()` & fix profile view
-- --------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile" ON public.profiles
    FOR SELECT USING (
        auth.uid() = id
        OR (
            public.is_active_user()
            AND is_active = true
            AND public.caretaker_has_permission(auth.uid(), id, 'view')
        )
    );

DROP POLICY IF EXISTS "Patients and accepted caretakers view relationships" ON public.patient_caretaker_relationships;
DROP POLICY IF EXISTS "Patients create pending caretaker invitations" ON public.patient_caretaker_relationships;
DROP POLICY IF EXISTS "Patients revoke own caretaker invitations" ON public.patient_caretaker_relationships;

CREATE POLICY "Patients and accepted caretakers view relationships" ON public.patient_caretaker_relationships
    FOR SELECT USING (
        public.is_active_user()
        AND (
            auth.uid() = patient_id
            OR (auth.uid() = caretaker_id AND status = 'accepted')
        )
    );

CREATE POLICY "Patients create pending caretaker invitations" ON public.patient_caretaker_relationships
    FOR INSERT WITH CHECK (
        public.is_active_user()
        AND auth.uid() = patient_id
        AND status = 'pending'
        AND (caretaker_id IS NULL OR caretaker_id <> auth.uid())
    );

CREATE POLICY "Patients revoke own caretaker invitations" ON public.patient_caretaker_relationships
    FOR UPDATE
    USING (public.is_active_user() AND auth.uid() = patient_id)
    WITH CHECK (public.is_active_user() AND auth.uid() = patient_id AND status IN ('pending', 'revoked'));

DROP POLICY IF EXISTS "View own or accepted caretaker permissions" ON public.caretaker_permissions;
DROP POLICY IF EXISTS "Patients insert caretaker permissions" ON public.caretaker_permissions;
DROP POLICY IF EXISTS "Patients update caretaker permissions" ON public.caretaker_permissions;

CREATE POLICY "View own or accepted caretaker permissions" ON public.caretaker_permissions
    FOR SELECT USING (
        public.is_active_user()
        AND EXISTS (
            SELECT 1 FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND (r.patient_id = auth.uid() OR (r.caretaker_id = auth.uid() AND r.status = 'accepted'))
        )
    );

CREATE POLICY "Patients insert caretaker permissions" ON public.caretaker_permissions
    FOR INSERT WITH CHECK (
        public.is_active_user()
        AND EXISTS (
            SELECT 1 FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND r.patient_id = auth.uid()
        )
    );

CREATE POLICY "Patients update caretaker permissions" ON public.caretaker_permissions
    FOR UPDATE
    USING (
        public.is_active_user()
        AND EXISTS (
            SELECT 1 FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND r.patient_id = auth.uid()
        )
    )
    WITH CHECK (
        public.is_active_user()
        AND EXISTS (
            SELECT 1 FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND r.patient_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS "Patients and caretakers can view medicines" ON public.medicines;
DROP POLICY IF EXISTS "Patients can insert medicines" ON public.medicines;
DROP POLICY IF EXISTS "Patients and caretakers with permission can update medicines" ON public.medicines;

CREATE POLICY "Patients and caretakers can view medicines" ON public.medicines
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Patients can insert medicines" ON public.medicines
    FOR INSERT WITH CHECK (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    );
CREATE POLICY "Patients and caretakers with permission can update medicines" ON public.medicines
    FOR UPDATE
    USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    )
    WITH CHECK (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    );

DROP POLICY IF EXISTS "View scheduled doses" ON public.scheduled_doses;
DROP POLICY IF EXISTS "Update scheduled doses" ON public.scheduled_doses;
CREATE POLICY "View scheduled doses" ON public.scheduled_doses
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Update scheduled doses" ON public.scheduled_doses
    FOR UPDATE
    USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_confirm_doses'))
    )
    WITH CHECK (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_confirm_doses'))
    );

DROP POLICY IF EXISTS "View own or patient doctors" ON public.doctors;
DROP POLICY IF EXISTS "Patients manage own doctors" ON public.doctors;
CREATE POLICY "View own or patient doctors" ON public.doctors
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Patients manage own doctors" ON public.doctors
    FOR ALL
    USING (public.is_active_user() AND auth.uid() = patient_id)
    WITH CHECK (public.is_active_user() AND auth.uid() = patient_id);

DROP POLICY IF EXISTS "View medication schedules" ON public.medication_schedules;
DROP POLICY IF EXISTS "Manage medication schedules" ON public.medication_schedules;
CREATE POLICY "View medication schedules" ON public.medication_schedules
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Manage medication schedules" ON public.medication_schedules
    FOR ALL
    USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    )
    WITH CHECK (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    );

DROP POLICY IF EXISTS "View medication logs" ON public.medication_logs;
DROP POLICY IF EXISTS "Insert medication logs" ON public.medication_logs;
CREATE POLICY "View medication logs" ON public.medication_logs
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Insert medication logs" ON public.medication_logs
    FOR INSERT WITH CHECK (
        public.is_active_user()
        AND performed_by = auth.uid()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_confirm_doses'))
    );

DROP POLICY IF EXISTS "View prescriptions" ON public.prescriptions;
DROP POLICY IF EXISTS "Patients manage own prescriptions" ON public.prescriptions;
CREATE POLICY "View prescriptions" ON public.prescriptions
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Patients manage own prescriptions" ON public.prescriptions
    FOR ALL
    USING (public.is_active_user() AND auth.uid() = patient_id)
    WITH CHECK (public.is_active_user() AND auth.uid() = patient_id);

DROP POLICY IF EXISTS "View prescription revisions" ON public.prescription_revisions;
DROP POLICY IF EXISTS "Patients insert prescription revisions" ON public.prescription_revisions;
CREATE POLICY "View prescription revisions" ON public.prescription_revisions
    FOR SELECT USING (
        public.is_active_user()
        AND EXISTS (
            SELECT 1 FROM public.prescriptions p
            WHERE p.id = prescription_revisions.prescription_id
              AND (p.patient_id = auth.uid() OR public.caretaker_has_permission(auth.uid(), p.patient_id, 'view'))
        )
    );
CREATE POLICY "Patients insert prescription revisions" ON public.prescription_revisions
    FOR INSERT WITH CHECK (
        public.is_active_user()
        AND updated_by = auth.uid()
        AND EXISTS (
            SELECT 1 FROM public.prescriptions p
            WHERE p.id = prescription_revisions.prescription_id
              AND p.patient_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS "View medicine inventory" ON public.medicine_inventory;
DROP POLICY IF EXISTS "Manage medicine inventory" ON public.medicine_inventory;
CREATE POLICY "View medicine inventory" ON public.medicine_inventory
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );
CREATE POLICY "Manage medicine inventory" ON public.medicine_inventory
    FOR ALL
    USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    )
    WITH CHECK (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines'))
    );

DROP POLICY IF EXISTS "View inventory transactions" ON public.inventory_transactions;
CREATE POLICY "View inventory transactions" ON public.inventory_transactions
    FOR SELECT USING (
        public.is_active_user()
        AND (auth.uid() = patient_id OR public.caretaker_has_permission(auth.uid(), patient_id, 'view'))
    );

DROP POLICY IF EXISTS "Users manage own notification preferences" ON public.notification_preferences;
CREATE POLICY "Users manage own notification preferences" ON public.notification_preferences
    FOR ALL
    USING (public.is_active_user() AND auth.uid() = user_id)
    WITH CHECK (public.is_active_user() AND auth.uid() = user_id);

DROP POLICY IF EXISTS "Recipients view own notifications" ON public.notifications;
DROP POLICY IF EXISTS "Recipients update own notifications" ON public.notifications;
CREATE POLICY "Recipients view own notifications" ON public.notifications
    FOR SELECT USING (public.is_active_user() AND auth.uid() = recipient_id);
CREATE POLICY "Recipients update own notifications" ON public.notifications
    FOR UPDATE
    USING (public.is_active_user() AND auth.uid() = recipient_id)
    WITH CHECK (public.is_active_user() AND auth.uid() = recipient_id);

DROP POLICY IF EXISTS "Recipients view own delivery logs" ON public.notification_delivery_logs;
CREATE POLICY "Recipients view own delivery logs" ON public.notification_delivery_logs
    FOR SELECT USING (
        public.is_active_user()
        AND EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.id = notification_delivery_logs.notification_id
              AND n.recipient_id = auth.uid()
        )
    );

DROP POLICY IF EXISTS "Users view own audit logs" ON public.audit_logs;
CREATE POLICY "Users view own audit logs" ON public.audit_logs
    FOR SELECT USING (public.is_active_user() AND auth.uid() = user_id);

DROP POLICY IF EXISTS "Patients can upload prescriptions" ON storage.objects;
DROP POLICY IF EXISTS "Patients and caretakers can view prescriptions" ON storage.objects;
DROP POLICY IF EXISTS "Patients can delete own prescriptions" ON storage.objects;

CREATE POLICY "Patients can upload prescriptions" ON storage.objects
    FOR INSERT WITH CHECK (
        bucket_id = 'prescriptions'
        AND public.is_active_user()
        AND auth.uid()::text = (storage.foldername(name))[1]
    );
CREATE POLICY "Patients and caretakers can view prescriptions" ON storage.objects
    FOR SELECT USING (
        bucket_id = 'prescriptions'
        AND public.is_active_user()
        AND (
            auth.uid()::text = (storage.foldername(name))[1]
            OR (
                (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                AND public.caretaker_has_permission(auth.uid(), ((storage.foldername(name))[1])::uuid, 'view')
            )
        )
    );
CREATE POLICY "Patients can delete own prescriptions" ON storage.objects
    FOR DELETE USING (
        bucket_id = 'prescriptions'
        AND public.is_active_user()
        AND auth.uid()::text = (storage.foldername(name))[1]
    );

-- --------------------------------------------------------------------
-- 4. Fix cross-tenant idempotency leak & alert flag in adjust_medicine_stock_atomic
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
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

    IF p_transaction_type NOT IN ('manual_refill', 'adjustment', 'correction') THEN
        RAISE EXCEPTION 'Invalid stock transaction type: %', p_transaction_type USING ERRCODE = '22023';
    END IF;

    IF p_transaction_type = 'manual_refill' AND p_quantity_change <= 0 THEN
        RAISE EXCEPTION 'manual_refill quantity_change must be positive' USING ERRCODE = '22023';
    END IF;

    IF p_idempotency_key IS NOT NULL AND btrim(p_idempotency_key) <> '' THEN
        SELECT * INTO v_existing_tx
        FROM public.inventory_transactions
        WHERE idempotency_key = btrim(p_idempotency_key);

        IF FOUND THEN
            -- Strict tenant & medicine ownership verification prevents cross-patient leakage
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
    v_threshold := CASE
        WHEN p_new_threshold IS NOT NULL THEN GREATEST(0, p_new_threshold)
        ELSE v_inv.low_stock_threshold
    END;
    v_low := v_new_balance <= v_threshold;

    INSERT INTO public.inventory_transactions (
        inventory_id, medicine_id, patient_id, transaction_type,
        quantity_change, balance_after, reference_note, idempotency_key, performed_by
    )
    VALUES (
        v_inv.id, p_medicine_id, p_patient_id, p_transaction_type,
        v_new_balance - v_inv.current_stock, v_new_balance,
        COALESCE(NULLIF(btrim(p_reference_note), ''), 'Stock update'),
        NULLIF(btrim(p_idempotency_key), ''), p_performed_by
    )
    RETURNING id INTO v_tx_id;

    UPDATE public.medicine_inventory
    SET current_stock = v_new_balance,
        low_stock_threshold = v_threshold,
        last_refill_date = CASE WHEN p_transaction_type = 'manual_refill' THEN CURRENT_DATE ELSE last_refill_date END,
        last_refill_quantity = CASE WHEN p_transaction_type = 'manual_refill' THEN p_quantity_change ELSE last_refill_quantity END,
        -- Reset alert flag when stock rises above threshold; preserve existing flag when still low
        low_stock_alert_sent = CASE WHEN v_low THEN v_inv.low_stock_alert_sent ELSE false END
    WHERE id = v_inv.id;

    RETURN QUERY SELECT v_inv.id, v_new_balance, v_threshold, v_low, v_tx_id, false;
END;
$$;

-- --------------------------------------------------------------------
-- 5. Harden admin_update_user_account (last-admin guard, reason, caller check)
-- --------------------------------------------------------------------
-- PostgreSQL cannot change a function's return type via CREATE OR REPLACE.
-- Drop the 009 signature (which returned public.profiles) before recreating
-- it with the restricted TABLE return shape below.
DROP FUNCTION IF EXISTS public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT);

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

    SELECT * INTO v_actor FROM public.profiles WHERE profiles.id = p_actor_id;
    IF NOT FOUND OR v_actor.role <> 'admin' OR v_actor.is_active <> true THEN
        RAISE EXCEPTION '[C-01 SECURITY] Actor % is not an active admin.', p_actor_id USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_target FROM public.profiles WHERE profiles.id = p_target_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target profile % not found.', p_target_user_id USING ERRCODE = 'P0002';
    END IF;

    IF p_new_role IS NOT NULL AND p_new_role NOT IN ('patient', 'caretaker', 'admin') THEN
        RAISE EXCEPTION 'Invalid role: %', p_new_role USING ERRCODE = '22023';
    END IF;

    IF p_actor_id = p_target_user_id AND p_new_is_active = false THEN
        RAISE EXCEPTION 'Admins cannot deactivate their own account.' USING ERRCODE = '22023';
    END IF;

    -- Prevent demoting or deactivating the last active administrator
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
-- 6. Transactional RPCs: Medicine creation, Schedule replacement, Dose
--    lifecycle (strictly separate from inventory!), Prescription revoke,
--    and Caretaker accept / revoke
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
    v_sched JSONB;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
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

    v_start_date := COALESCE(NULLIF(btrim(COALESCE(p_medicine->>'start_date', '')), '')::date, CURRENT_DATE);
    v_end_date := NULLIF(btrim(COALESCE(p_medicine->>'end_date', '')), '')::date;
    IF v_end_date IS NOT NULL AND v_end_date < v_start_date THEN
        RAISE EXCEPTION 'End date cannot be earlier than start date.' USING ERRCODE = '22023';
    END IF;

    IF NULLIF(btrim(COALESCE(p_medicine->>'name', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Medicine name is required.' USING ERRCODE = '22023';
    END IF;
    IF NULLIF(btrim(COALESCE(p_medicine->>'prescribed_dosage', '')), '') IS NULL THEN
        RAISE EXCEPTION 'Prescribed dosage is required.' USING ERRCODE = '22023';
    END IF;
    IF p_medicine ? 'units_per_intake' AND (p_medicine->>'units_per_intake')::numeric <= 0 THEN
        RAISE EXCEPTION 'units_per_intake must be greater than 0.' USING ERRCODE = '22023';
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
        p_medicine->>'name',
        NULLIF(p_medicine->>'brand_name', ''),
        COALESCE(NULLIF(p_medicine->>'medicine_type', ''), 'tablet'),
        p_medicine->>'prescribed_dosage',
        COALESCE((p_medicine->>'units_per_intake')::numeric, 1),
        COALESCE(NULLIF(p_medicine->>'frequency', ''), 'once_daily'),
        COALESCE(NULLIF(p_medicine->>'food_timing', ''), 'after_food'),
        v_start_date,
        v_end_date,
        NULLIF(p_medicine->>'prescribing_doctor_name', ''),
        NULLIF(p_medicine->>'prescription_reference', ''),
        NULLIF(p_medicine->>'additional_instructions', ''),
        'active'
    )
    RETURNING * INTO v_med;

    IF p_schedules IS NOT NULL AND jsonb_typeof(p_schedules) = 'array' THEN
        FOR v_sched IN SELECT * FROM jsonb_array_elements(p_schedules) LOOP
            INSERT INTO public.medication_schedules (
                medicine_id, patient_id, scheduled_time, dose_quantity, days_of_week,
                reminder_lead_minutes, follow_up_reminder_minutes, grace_period_minutes, is_active
            )
            VALUES (
                v_med.id,
                p_patient_id,
                (v_sched->>'scheduled_time')::time,
                COALESCE((v_sched->>'dose_quantity')::numeric, v_med.units_per_intake, 1),
                CASE
                    WHEN v_sched ? 'days_of_week'
                         AND jsonb_typeof(v_sched->'days_of_week') = 'array'
                         AND jsonb_array_length(v_sched->'days_of_week') > 0
                    THEN ARRAY(SELECT jsonb_array_elements_text(v_sched->'days_of_week')::int)
                    ELSE ARRAY[1,2,3,4,5,6,7]
                END,
                0,
                15,
                COALESCE((v_sched->>'grace_period_minutes')::int, 30),
                true
            );
        END LOOP;
    END IF;

    INSERT INTO public.medicine_inventory (
        medicine_id, patient_id, current_stock, low_stock_threshold, unit_name
    )
    VALUES (
        v_med.id,
        p_patient_id,
        GREATEST(COALESCE(p_initial_stock, 0), 0),
        GREATEST(COALESCE(p_low_stock_threshold, 10), 0),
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
    v_sched JSONB;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing FROM public.medicines WHERE id = p_medicine_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Medicine not found.' USING ERRCODE = 'P0002';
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
    SET name = COALESCE(NULLIF(p_updates->>'name', ''), name),
        brand_name = CASE WHEN p_updates ? 'brand_name' THEN NULLIF(p_updates->>'brand_name', '') ELSE brand_name END,
        medicine_type = COALESCE(NULLIF(p_updates->>'medicine_type', ''), medicine_type),
        prescribed_dosage = COALESCE(NULLIF(p_updates->>'prescribed_dosage', ''), prescribed_dosage),
        units_per_intake = COALESCE((p_updates->>'units_per_intake')::numeric, units_per_intake),
        frequency = COALESCE(NULLIF(p_updates->>'frequency', ''), frequency),
        food_timing = COALESCE(NULLIF(p_updates->>'food_timing', ''), food_timing),
        start_date = v_next_start,
        end_date = v_next_end,
        doctor_id = v_doctor_id,
        prescription_id = v_prescription_id,
        prescribing_doctor_name = CASE WHEN p_updates ? 'prescribing_doctor_name' THEN NULLIF(p_updates->>'prescribing_doctor_name', '') ELSE prescribing_doctor_name END,
        prescription_reference = CASE WHEN p_updates ? 'prescription_reference' THEN NULLIF(p_updates->>'prescription_reference', '') ELSE prescription_reference END,
        additional_instructions = CASE WHEN p_updates ? 'additional_instructions' THEN NULLIF(p_updates->>'additional_instructions', '') ELSE additional_instructions END
    WHERE id = p_medicine_id
    RETURNING * INTO v_updated;

    IF p_replace_schedules THEN
        UPDATE public.medication_schedules
        SET is_active = false
        WHERE medicine_id = p_medicine_id AND is_active = true;

        IF p_schedules IS NOT NULL AND jsonb_typeof(p_schedules) = 'array' THEN
            FOR v_sched IN SELECT * FROM jsonb_array_elements(p_schedules) LOOP
                INSERT INTO public.medication_schedules (
                    medicine_id, patient_id, scheduled_time, dose_quantity, days_of_week,
                    reminder_lead_minutes, follow_up_reminder_minutes, grace_period_minutes, is_active
                )
                VALUES (
                    p_medicine_id,
                    v_existing.patient_id,
                    (v_sched->>'scheduled_time')::time,
                    COALESCE((v_sched->>'dose_quantity')::numeric, v_updated.units_per_intake, 1),
                    CASE
                        WHEN v_sched ? 'days_of_week'
                             AND jsonb_typeof(v_sched->'days_of_week') = 'array'
                             AND jsonb_array_length(v_sched->'days_of_week') > 0
                        THEN ARRAY(SELECT jsonb_array_elements_text(v_sched->'days_of_week')::int)
                        ELSE ARRAY[1,2,3,4,5,6,7]
                    END,
                    0,
                    15,
                    COALESCE((v_sched->>'grace_period_minutes')::int, 30),
                    true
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

-- Dose confirmation RPC (strictly decoupled from inventory deduction!)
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

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing FROM public.scheduled_doses WHERE id = p_dose_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Scheduled dose not found.' USING ERRCODE = 'P0002';
    END IF;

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

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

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

    RETURN QUERY SELECT
        jsonb_build_object(
            'id', v_updated.id,
            'patient_id', v_updated.patient_id,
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
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_rel
    FROM public.patient_caretaker_relationships
    WHERE invite_token = btrim(p_invite_token)
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Invalid or expired invitation token.' USING ERRCODE = 'P0002';
    END IF;

    IF v_rel.status <> 'pending' THEN
        RAISE EXCEPTION 'Invitation is no longer pending (status: %).', v_rel.status USING ERRCODE = '22023';
    END IF;

    IF v_rel.patient_id = p_caretaker_user_id THEN
        RAISE EXCEPTION 'You cannot accept your own caretaker invitation.' USING ERRCODE = '22023';
    END IF;

    IF lower(btrim(v_rel.invite_email)) <> lower(btrim(COALESCE(p_caretaker_email, ''))) THEN
        RAISE EXCEPTION 'This invitation was issued to a different email address.' USING ERRCODE = '42501';
    END IF;

    UPDATE public.patient_caretaker_relationships
    SET caretaker_id = p_caretaker_user_id,
        status = 'accepted',
        responded_at = NOW(),
        invite_token = p_rotated_token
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

-- --------------------------------------------------------------------
-- 7. Multi-instance PostgreSQL Rate-Limit Store (RLS default-deny)
-- --------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
    bucket_key TEXT PRIMARY KEY,
    request_count INT NOT NULL DEFAULT 1,
    reset_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.rate_limit_buckets FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE public.rate_limit_buckets FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE public.rate_limit_buckets FROM authenticated';
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset_at
    ON public.rate_limit_buckets(reset_at);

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
    v_new_reset TIMESTAMPTZ := v_now + make_interval(secs => GREATEST(COALESCE(p_window_ms, 60000), 1000) / 1000.0);
    v_row public.rate_limit_buckets%ROWTYPE;
BEGIN
    IF NOT public.is_trusted_server_context() THEN
        RAISE EXCEPTION 'Unauthorized direct RPC execution' USING ERRCODE = '42501';
    END IF;

    IF NULLIF(btrim(COALESCE(p_bucket_key, '')), '') IS NULL OR char_length(p_bucket_key) > 512 THEN
        RAISE EXCEPTION 'Invalid rate-limit bucket key.' USING ERRCODE = '22023';
    END IF;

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

-- Restrict ALL service_role-only RPCs strictly
DO $$
DECLARE
    sig TEXT;
BEGIN
    FOREACH sig IN ARRAY ARRAY[
        'public.adjust_medicine_stock_atomic(UUID, UUID, NUMERIC, TEXT, TEXT, UUID, NUMERIC, TEXT)',
        'public.admin_update_user_account(UUID, UUID, TEXT, BOOLEAN, TEXT)',
        'public.create_medicine_atomic(UUID, UUID, JSONB, JSONB, NUMERIC, NUMERIC)',
        'public.update_medicine_with_schedules_atomic(UUID, UUID, JSONB, BOOLEAN, JSONB)',
        'public.confirm_dose_atomic(UUID, UUID, TEXT)',
        'public.revoke_prescription_atomic(UUID, UUID, TEXT)',
        'public.accept_caretaker_invitation_atomic(TEXT, UUID, TEXT, TEXT)',
        'public.consume_rate_limit_atomic(TEXT, INT)'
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
