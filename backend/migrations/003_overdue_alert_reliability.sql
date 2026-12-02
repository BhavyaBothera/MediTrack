-- ====================================================================
-- MediTrack - Database Migration 003: Overdue Alert Reliability & Concurrency Safety
-- ====================================================================
-- Purpose:
-- Separates clinical overdue detection (scheduled_doses.status = 'overdue')
-- from per-recipient overdue alert dispatch tracking so that:
-- 1. Concurrent scheduler workers use database-backed CAS claim tokens + state.
-- 2. A failed patient or caretaker notification never suppresses retries.
-- 3. Patient and caretaker outcomes are tracked independently per recipient.
-- 4. Partial-failure retries never resend already-dispatched notifications.
-- 5. No dose is ever automatically marked as taken by overdue processing.
-- ====================================================================

ALTER TABLE public.scheduled_doses
ADD COLUMN IF NOT EXISTS overdue_alert_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (overdue_alert_state IN ('pending', 'processing', 'partial_failure', 'completed')),
ADD COLUMN IF NOT EXISTS patient_overdue_alert_sent BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS overdue_processing_started_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS overdue_worker_id TEXT,
ADD COLUMN IF NOT EXISTS overdue_claim_token TEXT,
ADD COLUMN IF NOT EXISTS overdue_last_error TEXT;

CREATE INDEX IF NOT EXISTS idx_doses_overdue_recovery
ON public.scheduled_doses(status, overdue_alert_state, grace_period_expires_at);

CREATE TABLE IF NOT EXISTS public.overdue_alert_dispatches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dose_id UUID NOT NULL REFERENCES public.scheduled_doses(id) ON DELETE CASCADE,
    recipient_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    recipient_role TEXT NOT NULL CHECK (recipient_role IN ('patient', 'caretaker')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dispatched', 'failed')),
    notification_id UUID REFERENCES public.notifications(id) ON DELETE SET NULL,
    attempts INT NOT NULL DEFAULT 0,
    last_error TEXT,
    dispatched_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_overdue_dose_recipient_role UNIQUE (dose_id, recipient_id, recipient_role)
);

CREATE INDEX IF NOT EXISTS idx_overdue_dispatches_dose
ON public.overdue_alert_dispatches(dose_id, status);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgname = 'update_overdue_dispatches_modtime'
    ) THEN
        CREATE TRIGGER update_overdue_dispatches_modtime
            BEFORE UPDATE ON public.overdue_alert_dispatches
            FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
    END IF;
END $$;

