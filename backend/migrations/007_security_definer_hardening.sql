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
-- 2. Removes the relationship-oracle exposure. The function returns FALSE
--    when auth.uid() is NULL (anonymous caller), and FALSE unless
--    check_caretaker_id equals auth.uid(). A caller can therefore only ask
--    about its OWN caretaker id, never probe another caretaker's links.
--    The accepted-relationship lookup runs only after both identity checks.
-- 3. Revokes the implicit PUBLIC EXECUTE grant and keeps EXECUTE only
--    for the roles that evaluate the RLS policies: anon and authenticated.
--    Revoking from anon would make RLS policy evaluation error for anon
--    requests instead of returning no rows, so anon is kept on purpose.
--    The identity guard limits what anon can learn: with auth.uid() NULL
--    the function always returns FALSE.
--
-- Call sites: all RLS policies pass auth.uid() as check_caretaker_id, so the
-- added equality guard never changes policy results. No TypeScript code calls
-- this function directly. The signature stays is_caretaker_for_patient(uuid, uuid).
--
-- Migration 001 is NOT edited, so its historical checksum stays valid.
-- On databases where 001 is already applied, this migration is the forward fix.
-- ====================================================================

CREATE OR REPLACE FUNCTION public.is_caretaker_for_patient(check_caretaker_id UUID, check_patient_id UUID)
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
