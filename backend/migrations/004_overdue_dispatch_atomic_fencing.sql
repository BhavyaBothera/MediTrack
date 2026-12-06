-- ====================================================================
-- MediTrack - Database Migration 004: Atomic Claim Fencing for Overdue Dispatches
-- ====================================================================
-- Purpose:
-- Eliminates the time-of-check/time-of-use (TOCTOU) race between checking
-- scheduled_doses.status / overdue_claim_token and updating overdue_alert_dispatches.
-- A stale worker whose claim token was superseded (or whose dose left 'overdue')
-- is rejected atomically under a FOR UPDATE row lock on public.scheduled_doses.
-- ====================================================================

CREATE OR REPLACE FUNCTION public.fenced_update_overdue_dispatch(
    p_dose_id UUID,
    p_claim_token TEXT,
    p_dispatch_id UUID,
    p_status TEXT,
    p_notification_id UUID DEFAULT NULL,
    p_attempts INT DEFAULT 0,
    p_last_error TEXT DEFAULT NULL,
    p_dispatched_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (
    fenced_out BOOLEAN,
    rows_updated INT,
    current_dose_status TEXT,
    updated_dispatch JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_dose_status TEXT;
    v_dose_claim_token TEXT;
    v_updated public.overdue_alert_dispatches%ROWTYPE;
BEGIN
    IF p_dose_id IS NULL OR p_dispatch_id IS NULL OR p_status IS NULL THEN
        RAISE EXCEPTION 'p_dose_id, p_dispatch_id, and p_status are required';
    END IF;

    IF p_status NOT IN ('pending', 'dispatched', 'failed') THEN
        RAISE EXCEPTION 'Invalid overdue_alert_dispatches status: %', p_status;
    END IF;

    IF p_claim_token IS NULL OR btrim(p_claim_token) = '' THEN
        SELECT sd.status
        INTO v_dose_status
        FROM public.scheduled_doses sd
        WHERE sd.id = p_dose_id
        FOR UPDATE;

        RETURN QUERY SELECT true, 0, v_dose_status, NULL::JSONB;
        RETURN;
    END IF;

    SELECT sd.status, sd.overdue_claim_token
    INTO v_dose_status, v_dose_claim_token
    FROM public.scheduled_doses sd
    WHERE sd.id = p_dose_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT true, 0, NULL::TEXT, NULL::JSONB;
        RETURN;
    END IF;

    IF v_dose_status IS DISTINCT FROM 'overdue'
       OR v_dose_claim_token IS DISTINCT FROM p_claim_token THEN
        RETURN QUERY SELECT true, 0, v_dose_status, NULL::JSONB;
        RETURN;
    END IF;

    UPDATE public.overdue_alert_dispatches d
    SET
        status = p_status,
        notification_id = COALESCE(p_notification_id, d.notification_id),
        attempts = COALESCE(p_attempts, d.attempts),
        last_error = p_last_error,
        dispatched_at = CASE
            WHEN p_status = 'dispatched' THEN COALESCE(p_dispatched_at, d.dispatched_at, NOW())
            ELSE d.dispatched_at
        END
    WHERE d.id = p_dispatch_id
      AND d.dose_id = p_dose_id
    RETURNING d.* INTO v_updated;

    IF NOT FOUND THEN
        RETURN QUERY SELECT false, 0, v_dose_status, NULL::JSONB;
        RETURN;
    END IF;

    RETURN QUERY SELECT false, 1, v_dose_status, to_jsonb(v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.fenced_update_overdue_dispatch(
    UUID,
    TEXT,
    UUID,
    TEXT,
    UUID,
    INT,
    TEXT,
    TIMESTAMPTZ
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fenced_update_overdue_dispatch(
    UUID,
    TEXT,
    UUID,
    TEXT,
    UUID,
    INT,
    TEXT,
    TIMESTAMPTZ
) TO service_role;

