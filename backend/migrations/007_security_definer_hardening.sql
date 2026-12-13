-- ====================================================================
-- MediTrack - Database Migration 007: SECURITY DEFINER Hardening
-- ====================================================================
-- Purpose:
-- Hardens public.is_caretaker_for_patient, which is SECURITY DEFINER
-- (created in migration 001) and is called from RLS policies.
--
-- 1. Pins search_path to "public, pg_temp" (same convention as the
--    SECURITY DEFINER RPCs in migrations 004 and 005). This blocks
--    search_path hijacking of unqualified object names.
-- 2. Revokes the implicit PUBLIC EXECUTE grant and keeps EXECUTE only
--    for the roles that evaluate the RLS policies: anon and authenticated.
--    Revoking from anon would make RLS policy evaluation error for anon
--    requests instead of returning no rows, so anon is kept on purpose.
--
-- The function body is byte-for-byte the same as migration 001. Only the
-- SECURITY DEFINER security properties change. Migration 001 is NOT edited,
-- so its historical checksum stays valid for already-applied databases.
--
-- On databases where migration 001 is already applied, this migration is the
-- forward fix. On fresh databases, 001 creates the function and this migration
-- replaces it with the pinned version.
-- ====================================================================

CREATE OR REPLACE FUNCTION public.is_caretaker_for_patient(check_caretaker_id UUID, check_patient_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM public.patient_caretaker_relationships
        WHERE caretaker_id = check_caretaker_id
          AND patient_id = check_patient_id
          AND status = 'accepted'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.is_caretaker_for_patient(UUID, UUID) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_caretaker_for_patient(UUID, UUID) FROM anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_caretaker_for_patient(UUID, UUID) TO anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_caretaker_for_patient(UUID, UUID) FROM authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_caretaker_for_patient(UUID, UUID) TO authenticated';
    END IF;
END
$$;
