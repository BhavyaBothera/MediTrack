-- ====================================================================
-- MediTrack - Database Migration 005: Logical Notification & In-App Idempotency
-- ====================================================================
-- Purpose:
-- Closes concurrent notification-creation and in-app delivery races across
-- scheduler workers by enforcing uniqueness at the PostgreSQL layer:
-- 1. Adds nullable-unique public.notifications.idempotency_key for logical alerts.
-- 2. Adds unique (notification_id, channel) on public.notification_delivery_logs.
-- 3. Adds atomic create_or_get_idempotent_notification() RPC using ON CONFLICT
--    without overwriting original content or recipient ownership on retry.
-- 4. Adds atomic claim_or_create_in_app_delivery() RPC with FOR UPDATE locking,
--    retry-policy backoff handling, dead-letter bounds, and stall recovery.
-- ====================================================================

ALTER TABLE public.notifications
ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'uq_notifications_idempotency_key'
    ) THEN
        ALTER TABLE public.notifications
        ADD CONSTRAINT uq_notifications_idempotency_key UNIQUE (idempotency_key);
    END IF;
END $$;

-- Read-only duplicate preflight before creating uq_deliv_logs_notif_channel:
-- Inspects existing rows in public.notification_delivery_logs, identifies duplicate
-- (notification_id, channel) groups with affected IDs and counts, never deletes or merges
-- any row, and aborts migration 005 if unresolved duplicates remain.
DO $$
DECLARE
    v_dup_group_count INT := 0;
    v_dup_extra_rows  INT := 0;
    v_sample_report   TEXT;
BEGIN
    WITH all_dups AS (
        SELECT
            d.notification_id,
            d.channel,
            COUNT(*)::INT AS row_count,
            STRING_AGG(d.id::TEXT, ',' ORDER BY d.created_at ASC, d.id ASC) AS row_ids
        FROM public.notification_delivery_logs d
        WHERE d.notification_id IS NOT NULL
          AND d.channel IS NOT NULL
        GROUP BY d.notification_id, d.channel
        HAVING COUNT(*) > 1
    ),
    sample_dups AS (
        SELECT *
        FROM all_dups
        ORDER BY row_count DESC, notification_id ASC, channel ASC
        LIMIT 25
    )
    SELECT
        (SELECT COUNT(*)::INT FROM all_dups),
        (SELECT COALESCE(SUM(row_count - 1), 0)::INT FROM all_dups),
        (
            SELECT STRING_AGG(
                format(
                    '(notification_id=%s, channel=%s, count=%s, row_ids=[%s])',
                    s.notification_id,
                    s.channel,
                    s.row_count,
                    s.row_ids
                ),
                '; '
            )
            FROM sample_dups s
        )
    INTO v_dup_group_count, v_dup_extra_rows, v_sample_report;

    IF COALESCE(v_dup_group_count, 0) > 0 THEN
        RAISE EXCEPTION USING
            MESSAGE = format(
                '[MIGRATION 005 PREFLIGHT BLOCKED] Found %s duplicate (notification_id, channel) group(s) totaling %s extra row(s) in public.notification_delivery_logs. Resolve duplicates explicitly without automatic deletion before creating uq_deliv_logs_notif_channel. Affected groups (up to 25): %s',
                v_dup_group_count,
                v_dup_extra_rows,
                COALESCE(v_sample_report, 'none')
            ),
            HINT = 'Inspect public.notification_delivery_logs GROUP BY notification_id, channel HAVING COUNT(*) > 1 and remediate explicitly before re-running migration 005.';
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_deliv_logs_notif_channel
ON public.notification_delivery_logs(notification_id, channel);

COMMENT ON COLUMN public.notifications.idempotency_key IS
'Unique logical event key preventing duplicate notification rows across concurrent workers (NULL permitted for ad-hoc events).';

CREATE OR REPLACE FUNCTION public.create_or_get_idempotent_notification(
    p_recipient_id UUID,
    p_patient_id UUID,
    p_dose_id UUID DEFAULT NULL,
    p_medicine_id UUID DEFAULT NULL,
    p_type TEXT DEFAULT 'system',
    p_title TEXT DEFAULT '',
    p_message TEXT DEFAULT '',
    p_severity TEXT DEFAULT 'info',
    p_status TEXT DEFAULT 'queued',
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    created BOOLEAN,
    notification_id UUID,
    notification JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_key TEXT;
    v_row public.notifications%ROWTYPE;
BEGIN
    IF p_recipient_id IS NULL OR p_patient_id IS NULL OR p_type IS NULL THEN
        RAISE EXCEPTION 'p_recipient_id, p_patient_id, and p_type are required';
    END IF;

    v_key := NULLIF(btrim(p_idempotency_key), '');

    IF v_key IS NULL THEN
        INSERT INTO public.notifications (
            recipient_id,
            patient_id,
            dose_id,
            medicine_id,
            type,
            title,
            message,
            severity,
            status,
            idempotency_key
        )
        VALUES (
            p_recipient_id,
            p_patient_id,
            p_dose_id,
            p_medicine_id,
            p_type,
            p_title,
            p_message,
            COALESCE(p_severity, 'info'),
            COALESCE(p_status, 'queued'),
            NULL
        )
        RETURNING * INTO v_row;

        RETURN QUERY SELECT true, v_row.id, to_jsonb(v_row);
        RETURN;
    END IF;

    INSERT INTO public.notifications (
        recipient_id,
        patient_id,
        dose_id,
        medicine_id,
        type,
        title,
        message,
        severity,
        status,
        idempotency_key
    )
    VALUES (
        p_recipient_id,
        p_patient_id,
        p_dose_id,
        p_medicine_id,
        p_type,
        p_title,
        p_message,
        COALESCE(p_severity, 'info'),
        COALESCE(p_status, 'queued'),
        v_key
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING * INTO v_row;

    IF v_row.id IS NOT NULL THEN
        RETURN QUERY SELECT true, v_row.id, to_jsonb(v_row);
        RETURN;
    END IF;

    SELECT n.*
    INTO v_row
    FROM public.notifications n
    WHERE n.idempotency_key = v_key;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Notification idempotency conflict occurred for key %, but existing row was not found', v_key;
    END IF;

    RETURN QUERY SELECT false, v_row.id, to_jsonb(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_or_create_in_app_delivery(
    p_notification_id UUID,
    p_idempotency_key TEXT,
    p_worker_id TEXT,
    p_claim_token TEXT,
    p_provider_response JSONB DEFAULT '{}'::JSONB,
    p_max_attempts INT DEFAULT 3,
    p_stall_timeout_ms INT DEFAULT 300000
)
RETURNS TABLE (
    action TEXT,
    log_id UUID,
    delivery_log JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_key TEXT;
    v_now_iso TEXT;
    v_processing_meta JSONB;
    v_row public.notification_delivery_logs%ROWTYPE;
    v_updated public.notification_delivery_logs%ROWTYPE;
    v_state TEXT;
    v_attempts INT;
    v_effective_max_attempts INT;
    v_started_at TIMESTAMPTZ;
    v_next_retry_at TIMESTAMPTZ;
BEGIN
    IF p_notification_id IS NULL OR p_worker_id IS NULL OR btrim(p_worker_id) = '' OR p_claim_token IS NULL OR btrim(p_claim_token) = '' THEN
        RAISE EXCEPTION 'p_notification_id, p_worker_id, and p_claim_token are required';
    END IF;

    v_key := NULLIF(btrim(p_idempotency_key), '');
    v_now_iso := to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

    v_processing_meta := COALESCE(p_provider_response, '{}'::JSONB) || jsonb_build_object(
        'outbox_state', 'processing',
        'worker_id', p_worker_id,
        'claim_token', p_claim_token,
        'processing_started_at', v_now_iso,
        'max_attempts', COALESCE(p_max_attempts, 3)
    );
    IF v_key IS NOT NULL THEN
        v_processing_meta := v_processing_meta || jsonb_build_object('idempotency_key', v_key);
    END IF;

    INSERT INTO public.notification_delivery_logs (
        notification_id,
        channel,
        recipient_address,
        status,
        attempts,
        idempotency_key,
        provider_response
    )
    VALUES (
        p_notification_id,
        'in_app',
        NULL,
        'pending',
        0,
        v_key,
        v_processing_meta
    )
    ON CONFLICT DO NOTHING
    RETURNING * INTO v_row;

    IF v_row.id IS NOT NULL THEN
        RETURN QUERY SELECT 'execute'::TEXT, v_row.id, to_jsonb(v_row);
        RETURN;
    END IF;

    SELECT d.*
    INTO v_row
    FROM public.notification_delivery_logs d
    WHERE (d.notification_id = p_notification_id AND d.channel = 'in_app')
       OR (v_key IS NOT NULL AND d.idempotency_key = v_key)
    ORDER BY (d.notification_id = p_notification_id AND d.channel = 'in_app') DESC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Conflict occurred for in_app delivery log (notification_id=%, key=%), but existing row was not found', p_notification_id, v_key;
    END IF;

    IF v_row.channel IS DISTINCT FROM 'in_app' THEN
        RAISE EXCEPTION 'Idempotency key conflict against non-in_app channel "%" for key %', v_row.channel, v_key;
    END IF;

    IF v_row.status IN ('delivered', 'simulated_test_mode') THEN
        RETURN QUERY SELECT 'already_delivered'::TEXT, v_row.id, to_jsonb(v_row);
        RETURN;
    END IF;

    v_state := COALESCE(v_row.provider_response->>'outbox_state', '');
    v_attempts := COALESCE(v_row.attempts, 0);
    v_effective_max_attempts := COALESCE(
        NULLIF(v_row.provider_response->>'max_attempts', '')::INT,
        p_max_attempts,
        3
    );

    IF v_state = 'dead_letter' OR (v_row.status = 'failed' AND v_attempts >= v_effective_max_attempts) THEN
        RETURN QUERY SELECT 'dead_letter'::TEXT, v_row.id, to_jsonb(v_row);
        RETURN;
    END IF;

    IF v_row.status = 'pending' AND v_state = 'processing' THEN
        v_started_at := NULLIF(v_row.provider_response->>'processing_started_at', '')::TIMESTAMPTZ;
        IF v_started_at IS NOT NULL
           AND v_started_at >= NOW() - make_interval(secs => GREATEST(COALESCE(p_stall_timeout_ms, 300000), 0) / 1000.0) THEN
            RETURN QUERY SELECT 'in_progress'::TEXT, v_row.id, to_jsonb(v_row);
            RETURN;
        END IF;

        UPDATE public.notification_delivery_logs d
        SET
            status = 'pending',
            provider_response = COALESCE(d.provider_response, '{}'::JSONB) || v_processing_meta || jsonb_build_object(
                'attempts', v_attempts,
                'recovery_attempts', COALESCE(NULLIF(d.provider_response->>'recovery_attempts', '')::INT, 0) + 1
            )
        WHERE d.id = v_row.id
        RETURNING d.* INTO v_updated;

        RETURN QUERY SELECT 'execute'::TEXT, v_updated.id, to_jsonb(v_updated);
        RETURN;
    END IF;

    IF v_state = 'retry_scheduled' THEN
        v_next_retry_at := NULLIF(v_row.provider_response->>'next_retry_at', '')::TIMESTAMPTZ;
        IF v_next_retry_at IS NOT NULL AND v_next_retry_at > NOW() THEN
            RETURN QUERY SELECT 'retry_backoff'::TEXT, v_row.id, to_jsonb(v_row);
            RETURN;
        END IF;
    END IF;

    UPDATE public.notification_delivery_logs d
    SET
        status = 'pending',
        provider_response = COALESCE(d.provider_response, '{}'::JSONB) || v_processing_meta || jsonb_build_object(
            'attempts', v_attempts
        )
    WHERE d.id = v_row.id
    RETURNING d.* INTO v_updated;

    RETURN QUERY SELECT 'execute'::TEXT, v_updated.id, to_jsonb(v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.create_or_get_idempotent_notification(
    UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_or_get_idempotent_notification(
    UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) TO service_role;

REVOKE ALL ON FUNCTION public.claim_or_create_in_app_delivery(
    UUID, TEXT, TEXT, TEXT, JSONB, INT, INT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_or_create_in_app_delivery(
    UUID, TEXT, TEXT, TEXT, JSONB, INT, INT
) TO service_role;

