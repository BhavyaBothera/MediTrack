-- ====================================================================
-- MediTrack - Database Migration 008: C-01 Profile Privilege Protection
-- & H-04 Caretaker / Domain Row Level Security Alignment
-- ====================================================================
-- Forward-only, non-destructive migration. Preserves migrations 001-007.
-- Fixes:
--   C-01: Blocks self-registration as admin, self-role/status/email changes,
--         and direct PostgREST privilege escalation on public.profiles.
--   H-04: Replaces caretaker RLS policies that queried zero-policy tables
--         with a hardened SECURITY DEFINER permission helper and adds
--         coherent patient/caretaker RLS policies across domain tables.
--   Storage: Guards UUID cast on storage.objects folder name and allows
--            patient owners to remove revoked/obsolete prescription files.
-- ====================================================================

-- --------------------------------------------------------------------
-- 1. C-01: Helper function for trusted active-admin checks
-- --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_admin()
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
          AND role = 'admin'
          AND is_active = true
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_active_admin() FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_active_admin() FROM anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_active_admin() TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_active_admin() FROM authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_active_admin() TO authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_active_admin() TO service_role';
    END IF;
END
$$;

-- --------------------------------------------------------------------
-- 2. C-01: Trigger protecting public.profiles role, is_active, id, email
-- --------------------------------------------------------------------
-- Uses SECURITY INVOKER so current_user reflects the calling role.
-- Only service_role (backend trusted admin flow) or database owner roles
-- (postgres / supabase_admin) may provision admins or change role/is_active.
CREATE OR REPLACE FUNCTION public.enforce_profile_privilege_boundary()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    jwt_role TEXT;
    is_trusted_server BOOLEAN;
BEGIN
    jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
    is_trusted_server := (
        jwt_role = 'service_role'
        OR current_user IN ('postgres', 'supabase_admin', 'service_role')
    );

    IF TG_OP = 'INSERT' THEN
        IF NOT is_trusted_server THEN
            IF NEW.role IS DISTINCT FROM 'patient' AND NEW.role IS DISTINCT FROM 'caretaker' THEN
                RAISE EXCEPTION '[C-01 SECURITY] Public profile creation cannot assign role "%".', NEW.role
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.is_active IS DISTINCT FROM true THEN
                RAISE EXCEPTION '[C-01 SECURITY] Public profile creation cannot override is_active.'
                    USING ERRCODE = '42501';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF NOT is_trusted_server THEN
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
        RETURN NEW;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_profile_privilege_boundary() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_enforce_profile_privilege_boundary ON public.profiles;
CREATE TRIGGER trg_enforce_profile_privilege_boundary
    BEFORE INSERT OR UPDATE ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.enforce_profile_privilege_boundary();

-- Revoke DELETE on profiles from public PostgREST roles
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE INSERT, UPDATE, DELETE ON TABLE public.profiles FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE DELETE ON TABLE public.profiles FROM authenticated';
    END IF;
END
$$;

-- Tighten public.profiles RLS policies
DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;

CREATE POLICY "Users can view own profile" ON public.profiles
    FOR SELECT USING (
        auth.uid() = id
        OR (
            is_active = true
            AND public.is_caretaker_for_patient(auth.uid(), id)
        )
    );

CREATE POLICY "Users can insert own profile" ON public.profiles
    FOR INSERT WITH CHECK (
        auth.uid() = id
        AND role IN ('patient', 'caretaker')
        AND is_active = true
    );

CREATE POLICY "Users can update own profile" ON public.profiles
    FOR UPDATE
    USING (auth.uid() = id AND is_active = true)
    WITH CHECK (
        auth.uid() = id
        AND role IN ('patient', 'caretaker', 'admin')
        AND is_active = true
    );

-- --------------------------------------------------------------------
-- 3. H-04: Active caretaker + granular permission SECURITY DEFINER helper
-- --------------------------------------------------------------------
-- Verifies:
--   - Caller is authenticated and querying only their own caretaker ID
--   - Both patient and caretaker profiles are active (is_active = true)
--   - Relationship status is 'accepted'
--   - Optional granular permission is explicitly granted and compatible with level
CREATE OR REPLACE FUNCTION public.caretaker_has_permission(
    check_caretaker_id UUID,
    check_patient_id UUID,
    required_permission TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN FALSE;
    END IF;

    IF check_caretaker_id IS DISTINCT FROM auth.uid() THEN
        RETURN FALSE;
    END IF;

    IF check_patient_id IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.patient_caretaker_relationships r
        JOIN public.caretaker_permissions cp ON cp.relationship_id = r.id
        JOIN public.profiles patient_prof ON patient_prof.id = r.patient_id AND patient_prof.is_active = true
        JOIN public.profiles caretaker_prof ON caretaker_prof.id = r.caretaker_id AND caretaker_prof.is_active = true
        WHERE r.caretaker_id = check_caretaker_id
          AND r.patient_id = check_patient_id
          AND r.status = 'accepted'
          AND (
              (required_permission = 'view')
              OR (required_permission = 'can_edit_medicines' AND cp.permission_level <> 'read_only' AND cp.can_edit_medicines = true)
              OR (required_permission = 'can_confirm_doses' AND cp.permission_level <> 'read_only' AND cp.can_confirm_doses = true)
              OR (required_permission = 'can_receive_overdue_alerts' AND cp.can_receive_overdue_alerts = true)
              OR (required_permission = 'can_receive_missed_alerts' AND cp.can_receive_missed_alerts = true)
              OR (required_permission = 'can_receive_stock_alerts' AND cp.can_receive_stock_alerts = true)
          )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.caretaker_has_permission(UUID, UUID, TEXT) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.caretaker_has_permission(UUID, UUID, TEXT) FROM anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.caretaker_has_permission(UUID, UUID, TEXT) TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.caretaker_has_permission(UUID, UUID, TEXT) FROM authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.caretaker_has_permission(UUID, UUID, TEXT) TO authenticated';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.caretaker_has_permission(UUID, UUID, TEXT) TO service_role';
    END IF;
END
$$;

-- Tighten patient_caretaker_relationships so patients cannot self-accept invites
CREATE OR REPLACE FUNCTION public.enforce_relationship_consent_boundary()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    jwt_role TEXT;
    is_trusted_server BOOLEAN;
BEGIN
    jwt_role := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
    is_trusted_server := (
        jwt_role = 'service_role'
        OR current_user IN ('postgres', 'supabase_admin', 'service_role')
    );

    IF NOT is_trusted_server THEN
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

DROP TRIGGER IF EXISTS trg_enforce_relationship_consent_boundary ON public.patient_caretaker_relationships;
CREATE TRIGGER trg_enforce_relationship_consent_boundary
    BEFORE INSERT OR UPDATE ON public.patient_caretaker_relationships
    FOR EACH ROW EXECUTE FUNCTION public.enforce_relationship_consent_boundary();

-- --------------------------------------------------------------------
-- 4. H-04: Policies on patient_caretaker_relationships & caretaker_permissions
-- --------------------------------------------------------------------
DROP POLICY IF EXISTS "Patients and accepted caretakers view relationships" ON public.patient_caretaker_relationships;
DROP POLICY IF EXISTS "Patients create pending caretaker invitations" ON public.patient_caretaker_relationships;
DROP POLICY IF EXISTS "Patients revoke own caretaker invitations" ON public.patient_caretaker_relationships;

CREATE POLICY "Patients and accepted caretakers view relationships" ON public.patient_caretaker_relationships
    FOR SELECT USING (
        auth.uid() = patient_id
        OR (auth.uid() = caretaker_id AND status = 'accepted')
    );

CREATE POLICY "Patients create pending caretaker invitations" ON public.patient_caretaker_relationships
    FOR INSERT WITH CHECK (
        auth.uid() = patient_id
        AND status = 'pending'
        AND (caretaker_id IS NULL OR caretaker_id <> auth.uid())
    );

CREATE POLICY "Patients revoke own caretaker invitations" ON public.patient_caretaker_relationships
    FOR UPDATE
    USING (auth.uid() = patient_id)
    WITH CHECK (auth.uid() = patient_id AND status IN ('pending', 'revoked'));

DROP POLICY IF EXISTS "View own or accepted caretaker permissions" ON public.caretaker_permissions;
DROP POLICY IF EXISTS "Patients insert caretaker permissions" ON public.caretaker_permissions;
DROP POLICY IF EXISTS "Patients update caretaker permissions" ON public.caretaker_permissions;

CREATE POLICY "View own or accepted caretaker permissions" ON public.caretaker_permissions
    FOR SELECT USING (
        EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND (
                  r.patient_id = auth.uid()
                  OR (r.caretaker_id = auth.uid() AND r.status = 'accepted')
              )
        )
    );

CREATE POLICY "Patients insert caretaker permissions" ON public.caretaker_permissions
    FOR INSERT WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND r.patient_id = auth.uid()
        )
    );

CREATE POLICY "Patients update caretaker permissions" ON public.caretaker_permissions
    FOR UPDATE
    USING (
        EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND r.patient_id = auth.uid()
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1
            FROM public.patient_caretaker_relationships r
            WHERE r.id = caretaker_permissions.relationship_id
              AND r.patient_id = auth.uid()
        )
    );

-- --------------------------------------------------------------------
-- 5. H-04: Align medicines & scheduled_doses policies (no zero-policy join!)
-- --------------------------------------------------------------------
DROP POLICY IF EXISTS "Patients and caretakers can view medicines" ON public.medicines;
DROP POLICY IF EXISTS "Patients can insert medicines" ON public.medicines;
DROP POLICY IF EXISTS "Patients and caretakers with permission can update medicines" ON public.medicines;

CREATE POLICY "Patients and caretakers can view medicines" ON public.medicines
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );

CREATE POLICY "Patients can insert medicines" ON public.medicines
    FOR INSERT WITH CHECK (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    );

CREATE POLICY "Patients and caretakers with permission can update medicines" ON public.medicines
    FOR UPDATE
    USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    )
    WITH CHECK (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    );

DROP POLICY IF EXISTS "View scheduled doses" ON public.scheduled_doses;
DROP POLICY IF EXISTS "Update scheduled doses" ON public.scheduled_doses;

CREATE POLICY "View scheduled doses" ON public.scheduled_doses
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );

CREATE POLICY "Update scheduled doses" ON public.scheduled_doses
    FOR UPDATE
    USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_confirm_doses')
    )
    WITH CHECK (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_confirm_doses')
    );

-- --------------------------------------------------------------------
-- 6. Domain Table RLS Alignment (doctors, schedules, logs, prescriptions,
--    inventory, preferences, delivery logs, audit logs)
-- --------------------------------------------------------------------
-- Doctors: patient-owned; accepted caretakers read-only
DROP POLICY IF EXISTS "View own or patient doctors" ON public.doctors;
DROP POLICY IF EXISTS "Patients manage own doctors" ON public.doctors;
CREATE POLICY "View own or patient doctors" ON public.doctors
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );
CREATE POLICY "Patients manage own doctors" ON public.doctors
    FOR ALL
    USING (auth.uid() = patient_id)
    WITH CHECK (auth.uid() = patient_id);

-- Medication schedules
DROP POLICY IF EXISTS "View medication schedules" ON public.medication_schedules;
DROP POLICY IF EXISTS "Manage medication schedules" ON public.medication_schedules;
CREATE POLICY "View medication schedules" ON public.medication_schedules
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );
CREATE POLICY "Manage medication schedules" ON public.medication_schedules
    FOR ALL
    USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    )
    WITH CHECK (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    );

-- Medication logs: append-only for authorized actors; no direct UPDATE/DELETE
DROP POLICY IF EXISTS "View medication logs" ON public.medication_logs;
DROP POLICY IF EXISTS "Insert medication logs" ON public.medication_logs;
CREATE POLICY "View medication logs" ON public.medication_logs
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );
CREATE POLICY "Insert medication logs" ON public.medication_logs
    FOR INSERT WITH CHECK (
        performed_by = auth.uid()
        AND (
            auth.uid() = patient_id
            OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_confirm_doses')
        )
    );

-- Prescriptions & revisions: patient-owned writes; accepted caretakers read-only
DROP POLICY IF EXISTS "View prescriptions" ON public.prescriptions;
DROP POLICY IF EXISTS "Patients manage own prescriptions" ON public.prescriptions;
CREATE POLICY "View prescriptions" ON public.prescriptions
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );
CREATE POLICY "Patients manage own prescriptions" ON public.prescriptions
    FOR ALL
    USING (auth.uid() = patient_id)
    WITH CHECK (auth.uid() = patient_id);

DROP POLICY IF EXISTS "View prescription revisions" ON public.prescription_revisions;
DROP POLICY IF EXISTS "Patients insert prescription revisions" ON public.prescription_revisions;
CREATE POLICY "View prescription revisions" ON public.prescription_revisions
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM public.prescriptions p
            WHERE p.id = prescription_revisions.prescription_id
              AND (
                  p.patient_id = auth.uid()
                  OR public.caretaker_has_permission(auth.uid(), p.patient_id, 'view')
              )
        )
    );
CREATE POLICY "Patients insert prescription revisions" ON public.prescription_revisions
    FOR INSERT WITH CHECK (
        updated_by = auth.uid()
        AND EXISTS (
            SELECT 1 FROM public.prescriptions p
            WHERE p.id = prescription_revisions.prescription_id
              AND p.patient_id = auth.uid()
        )
    );

-- Medicine inventory & transactions
DROP POLICY IF EXISTS "View medicine inventory" ON public.medicine_inventory;
DROP POLICY IF EXISTS "Manage medicine inventory" ON public.medicine_inventory;
CREATE POLICY "View medicine inventory" ON public.medicine_inventory
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );
CREATE POLICY "Manage medicine inventory" ON public.medicine_inventory
    FOR ALL
    USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    )
    WITH CHECK (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'can_edit_medicines')
    );

DROP POLICY IF EXISTS "View inventory transactions" ON public.inventory_transactions;
CREATE POLICY "View inventory transactions" ON public.inventory_transactions
    FOR SELECT USING (
        auth.uid() = patient_id
        OR public.caretaker_has_permission(auth.uid(), patient_id, 'view')
    );

-- Notification preferences: owner only
DROP POLICY IF EXISTS "Users manage own notification preferences" ON public.notification_preferences;
CREATE POLICY "Users manage own notification preferences" ON public.notification_preferences
    FOR ALL
    USING (auth.uid() = user_id)
    WITH CHECK (auth.uid() = user_id);

-- Notification delivery logs: recipient read-only (writes strictly via service_role)
DROP POLICY IF EXISTS "Recipients view own delivery logs" ON public.notification_delivery_logs;
CREATE POLICY "Recipients view own delivery logs" ON public.notification_delivery_logs
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.id = notification_delivery_logs.notification_id
              AND n.recipient_id = auth.uid()
        )
    );

-- Notifications: update policy WITH CHECK keeps recipient_id immutable
DROP POLICY IF EXISTS "Recipients update own notifications" ON public.notifications;
CREATE POLICY "Recipients update own notifications" ON public.notifications
    FOR UPDATE
    USING (auth.uid() = recipient_id)
    WITH CHECK (auth.uid() = recipient_id);

-- Audit logs: user views only their own events; writes strictly via service_role
DROP POLICY IF EXISTS "Users view own audit logs" ON public.audit_logs;
CREATE POLICY "Users view own audit logs" ON public.audit_logs
    FOR SELECT USING (auth.uid() = user_id);

-- --------------------------------------------------------------------
-- 7. Prescription Storage Policies: Guard ::uuid cast & allow patient delete
-- --------------------------------------------------------------------
DROP POLICY IF EXISTS "Patients can upload prescriptions" ON storage.objects;
DROP POLICY IF EXISTS "Patients and caretakers can view prescriptions" ON storage.objects;
DROP POLICY IF EXISTS "Patients can delete own prescriptions" ON storage.objects;

CREATE POLICY "Patients can upload prescriptions" ON storage.objects
    FOR INSERT WITH CHECK (
        bucket_id = 'prescriptions'
        AND auth.uid() IS NOT NULL
        AND auth.uid()::text = (storage.foldername(name))[1]
    );

CREATE POLICY "Patients and caretakers can view prescriptions" ON storage.objects
    FOR SELECT USING (
        bucket_id = 'prescriptions'
        AND auth.uid() IS NOT NULL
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
        AND auth.uid() IS NOT NULL
        AND auth.uid()::text = (storage.foldername(name))[1]
    );

