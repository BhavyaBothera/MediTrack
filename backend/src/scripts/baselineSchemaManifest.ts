export interface ExpectedConstraintSpec {
  table: string;
  name: string;
  type: 'p' | 'f' | 'u' | 'c';
  definition: string;
}

export interface ExpectedIndexSpec {
  table: string;
  name: string;
  isUnique: boolean;
  isPrimary: boolean;
  indexDef: string;
}

export interface ExpectedTriggerSpec {
  table: string;
  name: string;
  triggerDef: string;
}

export interface ExpectedRlsPolicySpec {
  schema: 'public' | 'storage';
  table: string;
  name: string;
  permissive: string;
  roles: string;
  cmd: string;
  qual: string | null;
  withCheck: string | null;
}

export interface ExpectedColumnSpec {
  table: string;
  column: string;
  dataType: string;
  notNull: boolean;
  hasDefault: boolean;
}

export function normalizeSqlExpr(expr: string | null | undefined): string {
  if (expr === null || expr === undefined) return '';
  return String(expr).replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

export function normalizeTriggerDef(def: string, tableName: string): string {
  // Normalize optional `public.` table qualifier in `ON [public.]<table>`
  const norm = normalizeSqlExpr(def);
  return norm.replace(new RegExp(`\\bON\\s+public\\.${tableName}\\b`, 'i'), `ON ${tableName}`);
}

const RAW_TYPE_MAP: Record<string, string> = {
  UUID: 'uuid',
  TEXT: 'text',
  BOOLEAN: 'boolean',
  NUMERIC: 'numeric',
  DATE: 'date',
  TIME: 'time without time zone',
  TIMESTAMPTZ: 'timestamp with time zone',
  INT: 'integer',
  'INT[]': 'integer[]',
  'TEXT[]': 'text[]',
  BIGINT: 'bigint',
  JSONB: 'jsonb',
};

function parseCreateTableColumns(sql: string): ExpectedColumnSpec[] {
  const specs: ExpectedColumnSpec[] = [];
  const tableRegex = /CREATE TABLE IF NOT EXISTS public\.([a-z0-9_]+)\s*\(([\s\S]*?)\n\);/g;
  let match: RegExpExecArray | null;
  while ((match = tableRegex.exec(sql)) !== null) {
    const table = match[1];
    const body = match[2];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim().replace(/--.*$/, '').trim();
      if (!line) continue;
      if (/^(CONSTRAINT|PRIMARY KEY|UNIQUE|CHECK|FOREIGN KEY)\b/i.test(line)) continue;
      const colMatch = line.match(/^([a-z0-9_]+)\s+([A-Z0-9_\[\]]+)(.*)$/i);
      if (!colMatch) continue;
      const column = colMatch[1];
      const rawType = colMatch[2].toUpperCase();
      const rest = colMatch[3];
      const dataType = RAW_TYPE_MAP[rawType];
      if (!dataType) {
        throw new Error(`Unsupported SQL column type "${rawType}" in ${table}.${column}`);
      }
      specs.push({
        table,
        column,
        dataType,
        notNull: /\bNOT NULL\b/i.test(rest) || /\bPRIMARY KEY\b/i.test(rest),
        hasDefault: /\bDEFAULT\b/i.test(rest),
      });
    }
  }
  return specs;
}

/**
 * Extracts all 223 expected columns across migrations 001-005 directly from the local SQL files.
 */
export function extractExpectedColumnsFromMigrations(sqlByVersion: {
  sql001: string;
  sql002: string;
  sql003: string;
  sql005: string;
}): ExpectedColumnSpec[] {
  const byKey = new Map<string, ExpectedColumnSpec>();
  for (const col of parseCreateTableColumns(sqlByVersion.sql001)) {
    byKey.set(`${col.table}.${col.column}`, col);
  }
  for (const col of parseCreateTableColumns(sqlByVersion.sql003)) {
    byKey.set(`${col.table}.${col.column}`, col);
  }

  // Migration 002 ADD COLUMN IF NOT EXISTS (already in 001, preserved as required invariant)
  if (/ADD COLUMN IF NOT EXISTS idempotency_key TEXT/i.test(sqlByVersion.sql002)) {
    byKey.set('notification_delivery_logs.idempotency_key', {
      table: 'notification_delivery_logs',
      column: 'idempotency_key',
      dataType: 'text',
      notNull: false,
      hasDefault: false,
    });
  }

  // Migration 003 ALTER TABLE public.scheduled_doses ADD COLUMN IF NOT EXISTS
  const alter003Regex = /ADD COLUMN IF NOT EXISTS ([a-z0-9_]+)\s+([A-Z]+)(.*)/gi;
  let m003: RegExpExecArray | null;
  while ((m003 = alter003Regex.exec(sqlByVersion.sql003)) !== null) {
    const column = m003[1];
    const dataType = RAW_TYPE_MAP[m003[2].toUpperCase()];
    if (!dataType) continue;
    // Check current and next line (CHECK constraint may follow on next line, default/NOT NULL is on column line)
    const rest = m003[3];
    byKey.set(`scheduled_doses.${column}`, {
      table: 'scheduled_doses',
      column,
      dataType,
      notNull: /\bNOT NULL\b/i.test(rest),
      hasDefault: /\bDEFAULT\b/i.test(rest),
    });
  }

  // Migration 005 ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS idempotency_key TEXT
  if (/ADD COLUMN IF NOT EXISTS idempotency_key TEXT/i.test(sqlByVersion.sql005)) {
    byKey.set('notifications.idempotency_key', {
      table: 'notifications',
      column: 'idempotency_key',
      dataType: 'text',
      notNull: false,
      hasDefault: false,
    });
  }

  return Array.from(byKey.values());
}

export const EXPECTED_COLUMN_COMMENTS: ReadonlyArray<{
  table: string;
  column: string;
  expectedComment: string;
}> = [
  {
    table: 'notification_delivery_logs',
    column: 'idempotency_key',
    expectedComment:
      'Unique, stable idempotency key preventing duplicate delivery job enqueue attempts across concurrent workers.',
  },
  {
    table: 'notifications',
    column: 'idempotency_key',
    expectedComment:
      'Unique logical event key preventing duplicate notification rows across concurrent workers (NULL permitted for ad-hoc events).',
  },
];

export const EXPECTED_CONSTRAINTS: readonly ExpectedConstraintSpec[] = [
  { table: 'audit_logs', name: 'audit_logs_user_id_fkey', type: 'f', definition: 'FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE SET NULL' },
  { table: 'audit_logs', name: 'audit_logs_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'caretaker_permissions', name: 'caretaker_permissions_permission_level_check', type: 'c', definition: "CHECK (permission_level = ANY (ARRAY['primary'::text, 'secondary'::text, 'read_only'::text]))" },
  { table: 'caretaker_permissions', name: 'caretaker_permissions_relationship_id_fkey', type: 'f', definition: 'FOREIGN KEY (relationship_id) REFERENCES patient_caretaker_relationships(id) ON DELETE CASCADE' },
  { table: 'caretaker_permissions', name: 'caretaker_permissions_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'caretaker_permissions', name: 'caretaker_permissions_relationship_id_key', type: 'u', definition: 'UNIQUE (relationship_id)' },
  { table: 'doctors', name: 'doctors_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'doctors', name: 'doctors_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'inventory_transactions', name: 'inventory_transactions_transaction_type_check', type: 'c', definition: "CHECK (transaction_type = ANY (ARRAY['dose_deduction'::text, 'manual_refill'::text, 'adjustment'::text, 'correction'::text]))" },
  { table: 'inventory_transactions', name: 'inventory_transactions_dose_id_fkey', type: 'f', definition: 'FOREIGN KEY (dose_id) REFERENCES scheduled_doses(id) ON DELETE SET NULL' },
  { table: 'inventory_transactions', name: 'inventory_transactions_inventory_id_fkey', type: 'f', definition: 'FOREIGN KEY (inventory_id) REFERENCES medicine_inventory(id) ON DELETE CASCADE' },
  { table: 'inventory_transactions', name: 'inventory_transactions_medicine_id_fkey', type: 'f', definition: 'FOREIGN KEY (medicine_id) REFERENCES medicines(id) ON DELETE CASCADE' },
  { table: 'inventory_transactions', name: 'inventory_transactions_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'inventory_transactions', name: 'inventory_transactions_performed_by_fkey', type: 'f', definition: 'FOREIGN KEY (performed_by) REFERENCES profiles(id)' },
  { table: 'inventory_transactions', name: 'inventory_transactions_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'inventory_transactions', name: 'inventory_transactions_idempotency_key_key', type: 'u', definition: 'UNIQUE (idempotency_key)' },
  { table: 'medication_logs', name: 'medication_logs_action_check', type: 'c', definition: "CHECK (action = ANY (ARRAY['marked_taken'::text, 'skipped'::text, 'corrected'::text, 'discontinued'::text, 'schedule_modified'::text, 'stock_adjusted'::text]))" },
  { table: 'medication_logs', name: 'medication_logs_dose_id_fkey', type: 'f', definition: 'FOREIGN KEY (dose_id) REFERENCES scheduled_doses(id) ON DELETE SET NULL' },
  { table: 'medication_logs', name: 'medication_logs_medicine_id_fkey', type: 'f', definition: 'FOREIGN KEY (medicine_id) REFERENCES medicines(id) ON DELETE CASCADE' },
  { table: 'medication_logs', name: 'medication_logs_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'medication_logs', name: 'medication_logs_performed_by_fkey', type: 'f', definition: 'FOREIGN KEY (performed_by) REFERENCES profiles(id)' },
  { table: 'medication_logs', name: 'medication_logs_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'medication_schedules', name: 'medication_schedules_medicine_id_fkey', type: 'f', definition: 'FOREIGN KEY (medicine_id) REFERENCES medicines(id) ON DELETE CASCADE' },
  { table: 'medication_schedules', name: 'medication_schedules_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'medication_schedules', name: 'medication_schedules_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'medicine_inventory', name: 'medicine_inventory_current_stock_check', type: 'c', definition: 'CHECK (current_stock >= 0::numeric)' },
  { table: 'medicine_inventory', name: 'medicine_inventory_medicine_id_fkey', type: 'f', definition: 'FOREIGN KEY (medicine_id) REFERENCES medicines(id) ON DELETE CASCADE' },
  { table: 'medicine_inventory', name: 'medicine_inventory_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'medicine_inventory', name: 'medicine_inventory_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'medicine_inventory', name: 'medicine_inventory_medicine_id_key', type: 'u', definition: 'UNIQUE (medicine_id)' },
  { table: 'medicines', name: 'medicines_food_timing_check', type: 'c', definition: "CHECK (food_timing = ANY (ARRAY['before_food'::text, 'after_food'::text, 'with_food'::text, 'anytime'::text]))" },
  { table: 'medicines', name: 'medicines_frequency_check', type: 'c', definition: "CHECK (frequency = ANY (ARRAY['once_daily'::text, 'twice_daily'::text, 'thrice_daily'::text, 'four_times_daily'::text, 'custom'::text, 'as_needed'::text]))" },
  { table: 'medicines', name: 'medicines_medicine_type_check', type: 'c', definition: "CHECK (medicine_type = ANY (ARRAY['tablet'::text, 'capsule'::text, 'syrup'::text, 'injection'::text, 'drops'::text, 'inhaler'::text, 'cream'::text, 'other'::text]))" },
  { table: 'medicines', name: 'medicines_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['active'::text, 'discontinued'::text, 'archived'::text]))" },
  { table: 'medicines', name: 'medicines_doctor_id_fkey', type: 'f', definition: 'FOREIGN KEY (doctor_id) REFERENCES doctors(id) ON DELETE SET NULL' },
  { table: 'medicines', name: 'medicines_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'medicines', name: 'medicines_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_channel_check', type: 'c', definition: "CHECK (channel = ANY (ARRAY['in_app'::text, 'email'::text, 'whatsapp'::text, 'sms'::text, 'push'::text]))" },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['pending'::text, 'delivered'::text, 'failed'::text, 'simulated_test_mode'::text]))" },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_notification_id_fkey', type: 'f', definition: 'FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE' },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_idempotency_key_key', type: 'u', definition: 'UNIQUE (idempotency_key)' },
  { table: 'notification_preferences', name: 'notification_preferences_user_id_fkey', type: 'f', definition: 'FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'notification_preferences', name: 'notification_preferences_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'notification_preferences', name: 'notification_preferences_user_id_key', type: 'u', definition: 'UNIQUE (user_id)' },
  { table: 'notifications', name: 'notifications_severity_check', type: 'c', definition: "CHECK (severity = ANY (ARRAY['info'::text, 'warning'::text, 'critical'::text]))" },
  { table: 'notifications', name: 'notifications_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['queued'::text, 'sent'::text, 'delivered'::text, 'failed'::text, 'read'::text]))" },
  { table: 'notifications', name: 'notifications_type_check', type: 'c', definition: "CHECK (type = ANY (ARRAY['initial_reminder'::text, 'follow_up_reminder'::text, 'caretaker_overdue_alert'::text, 'caretaker_late_confirmation'::text, 'low_stock_alert'::text, 'refill_reminder'::text, 'system'::text]))" },
  { table: 'notifications', name: 'notifications_dose_id_fkey', type: 'f', definition: 'FOREIGN KEY (dose_id) REFERENCES scheduled_doses(id) ON DELETE SET NULL' },
  { table: 'notifications', name: 'notifications_medicine_id_fkey', type: 'f', definition: 'FOREIGN KEY (medicine_id) REFERENCES medicines(id) ON DELETE SET NULL' },
  { table: 'notifications', name: 'notifications_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'notifications', name: 'notifications_recipient_id_fkey', type: 'f', definition: 'FOREIGN KEY (recipient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'notifications', name: 'notifications_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'notifications', name: 'uq_notifications_idempotency_key', type: 'u', definition: 'UNIQUE (idempotency_key)' },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_recipient_role_check', type: 'c', definition: "CHECK (recipient_role = ANY (ARRAY['patient'::text, 'caretaker'::text]))" },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['pending'::text, 'dispatched'::text, 'failed'::text]))" },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_dose_id_fkey', type: 'f', definition: 'FOREIGN KEY (dose_id) REFERENCES scheduled_doses(id) ON DELETE CASCADE' },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_notification_id_fkey', type: 'f', definition: 'FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE SET NULL' },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_recipient_id_fkey', type: 'f', definition: 'FOREIGN KEY (recipient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'overdue_alert_dispatches', name: 'uq_overdue_dose_recipient_role', type: 'u', definition: 'UNIQUE (dose_id, recipient_id, recipient_role)' },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['pending'::text, 'accepted'::text, 'rejected'::text, 'revoked'::text]))" },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_caretaker_id_fkey', type: 'f', definition: 'FOREIGN KEY (caretaker_id) REFERENCES profiles(id) ON DELETE SET NULL' },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_invite_token_key', type: 'u', definition: 'UNIQUE (invite_token)' },
  { table: 'prescription_revisions', name: 'prescription_revisions_prescription_id_fkey', type: 'f', definition: 'FOREIGN KEY (prescription_id) REFERENCES prescriptions(id) ON DELETE CASCADE' },
  { table: 'prescription_revisions', name: 'prescription_revisions_updated_by_fkey', type: 'f', definition: 'FOREIGN KEY (updated_by) REFERENCES profiles(id)' },
  { table: 'prescription_revisions', name: 'prescription_revisions_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'prescriptions', name: 'prescriptions_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['active'::text, 'archived'::text]))" },
  { table: 'prescriptions', name: 'prescriptions_doctor_id_fkey', type: 'f', definition: 'FOREIGN KEY (doctor_id) REFERENCES doctors(id) ON DELETE SET NULL' },
  { table: 'prescriptions', name: 'prescriptions_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'prescriptions', name: 'prescriptions_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'profiles', name: 'profiles_role_check', type: 'c', definition: "CHECK (role = ANY (ARRAY['patient'::text, 'caretaker'::text, 'admin'::text]))" },
  { table: 'profiles', name: 'profiles_id_fkey', type: 'f', definition: 'FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE' },
  { table: 'profiles', name: 'profiles_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'profiles', name: 'profiles_email_key', type: 'u', definition: 'UNIQUE (email)' },
  { table: 'scheduled_doses', name: 'scheduled_doses_overdue_alert_state_check', type: 'c', definition: "CHECK (overdue_alert_state = ANY (ARRAY['pending'::text, 'processing'::text, 'partial_failure'::text, 'completed'::text]))" },
  { table: 'scheduled_doses', name: 'scheduled_doses_status_check', type: 'c', definition: "CHECK (status = ANY (ARRAY['pending'::text, 'taken'::text, 'overdue'::text, 'missed'::text, 'skipped'::text]))" },
  { table: 'scheduled_doses', name: 'scheduled_doses_confirmed_by_fkey', type: 'f', definition: 'FOREIGN KEY (confirmed_by) REFERENCES profiles(id)' },
  { table: 'scheduled_doses', name: 'scheduled_doses_medicine_id_fkey', type: 'f', definition: 'FOREIGN KEY (medicine_id) REFERENCES medicines(id) ON DELETE CASCADE' },
  { table: 'scheduled_doses', name: 'scheduled_doses_patient_id_fkey', type: 'f', definition: 'FOREIGN KEY (patient_id) REFERENCES profiles(id) ON DELETE CASCADE' },
  { table: 'scheduled_doses', name: 'scheduled_doses_schedule_id_fkey', type: 'f', definition: 'FOREIGN KEY (schedule_id) REFERENCES medication_schedules(id) ON DELETE CASCADE' },
  { table: 'scheduled_doses', name: 'scheduled_doses_pkey', type: 'p', definition: 'PRIMARY KEY (id)' },
  { table: 'scheduled_doses', name: 'uq_schedule_date', type: 'u', definition: 'UNIQUE (schedule_id, scheduled_date)' },
];

export const EXPECTED_INDEXES: readonly ExpectedIndexSpec[] = [
  { table: 'audit_logs', name: 'audit_logs_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX audit_logs_pkey ON public.audit_logs USING btree (id)' },
  { table: 'audit_logs', name: 'idx_audit_logs_entity', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_audit_logs_entity ON public.audit_logs USING btree (entity_type, entity_id)' },
  { table: 'audit_logs', name: 'idx_audit_logs_user', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_audit_logs_user ON public.audit_logs USING btree (user_id)' },
  { table: 'caretaker_permissions', name: 'caretaker_permissions_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX caretaker_permissions_pkey ON public.caretaker_permissions USING btree (id)' },
  { table: 'caretaker_permissions', name: 'caretaker_permissions_relationship_id_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX caretaker_permissions_relationship_id_key ON public.caretaker_permissions USING btree (relationship_id)' },
  { table: 'doctors', name: 'doctors_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX doctors_pkey ON public.doctors USING btree (id)' },
  { table: 'inventory_transactions', name: 'idx_inv_tx_dose', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_inv_tx_dose ON public.inventory_transactions USING btree (dose_id)' },
  { table: 'inventory_transactions', name: 'idx_inv_tx_inventory', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_inv_tx_inventory ON public.inventory_transactions USING btree (inventory_id)' },
  { table: 'inventory_transactions', name: 'inventory_transactions_idempotency_key_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX inventory_transactions_idempotency_key_key ON public.inventory_transactions USING btree (idempotency_key)' },
  { table: 'inventory_transactions', name: 'inventory_transactions_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX inventory_transactions_pkey ON public.inventory_transactions USING btree (id)' },
  { table: 'medication_logs', name: 'idx_med_logs_dose', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_med_logs_dose ON public.medication_logs USING btree (dose_id)' },
  { table: 'medication_logs', name: 'idx_med_logs_patient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_med_logs_patient ON public.medication_logs USING btree (patient_id)' },
  { table: 'medication_logs', name: 'medication_logs_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX medication_logs_pkey ON public.medication_logs USING btree (id)' },
  { table: 'medication_schedules', name: 'idx_schedules_medicine', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_schedules_medicine ON public.medication_schedules USING btree (medicine_id)' },
  { table: 'medication_schedules', name: 'idx_schedules_patient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_schedules_patient ON public.medication_schedules USING btree (patient_id)' },
  { table: 'medication_schedules', name: 'medication_schedules_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX medication_schedules_pkey ON public.medication_schedules USING btree (id)' },
  { table: 'medicine_inventory', name: 'idx_inventory_patient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_inventory_patient ON public.medicine_inventory USING btree (patient_id)' },
  { table: 'medicine_inventory', name: 'medicine_inventory_medicine_id_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX medicine_inventory_medicine_id_key ON public.medicine_inventory USING btree (medicine_id)' },
  { table: 'medicine_inventory', name: 'medicine_inventory_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX medicine_inventory_pkey ON public.medicine_inventory USING btree (id)' },
  { table: 'medicines', name: 'idx_medicines_patient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_medicines_patient ON public.medicines USING btree (patient_id)' },
  { table: 'medicines', name: 'idx_medicines_status', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_medicines_status ON public.medicines USING btree (status)' },
  { table: 'medicines', name: 'medicines_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX medicines_pkey ON public.medicines USING btree (id)' },
  { table: 'notification_delivery_logs', name: 'idx_deliv_logs_idempotency', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX idx_deliv_logs_idempotency ON public.notification_delivery_logs USING btree (idempotency_key)' },
  { table: 'notification_delivery_logs', name: 'idx_deliv_logs_notif', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_deliv_logs_notif ON public.notification_delivery_logs USING btree (notification_id)' },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_idempotency_key_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX notification_delivery_logs_idempotency_key_key ON public.notification_delivery_logs USING btree (idempotency_key)' },
  { table: 'notification_delivery_logs', name: 'notification_delivery_logs_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX notification_delivery_logs_pkey ON public.notification_delivery_logs USING btree (id)' },
  { table: 'notification_delivery_logs', name: 'uq_deliv_logs_notif_channel', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX uq_deliv_logs_notif_channel ON public.notification_delivery_logs USING btree (notification_id, channel)' },
  { table: 'notification_preferences', name: 'notification_preferences_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX notification_preferences_pkey ON public.notification_preferences USING btree (id)' },
  { table: 'notification_preferences', name: 'notification_preferences_user_id_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX notification_preferences_user_id_key ON public.notification_preferences USING btree (user_id)' },
  { table: 'notifications', name: 'idx_notif_recipient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_notif_recipient ON public.notifications USING btree (recipient_id)' },
  { table: 'notifications', name: 'idx_notif_status', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_notif_status ON public.notifications USING btree (status)' },
  { table: 'notifications', name: 'notifications_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX notifications_pkey ON public.notifications USING btree (id)' },
  { table: 'notifications', name: 'uq_notifications_idempotency_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX uq_notifications_idempotency_key ON public.notifications USING btree (idempotency_key)' },
  { table: 'overdue_alert_dispatches', name: 'idx_overdue_dispatches_dose', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_overdue_dispatches_dose ON public.overdue_alert_dispatches USING btree (dose_id, status)' },
  { table: 'overdue_alert_dispatches', name: 'overdue_alert_dispatches_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX overdue_alert_dispatches_pkey ON public.overdue_alert_dispatches USING btree (id)' },
  { table: 'overdue_alert_dispatches', name: 'uq_overdue_dose_recipient_role', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX uq_overdue_dose_recipient_role ON public.overdue_alert_dispatches USING btree (dose_id, recipient_id, recipient_role)' },
  { table: 'patient_caretaker_relationships', name: 'idx_caretaker_caretaker', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_caretaker_caretaker ON public.patient_caretaker_relationships USING btree (caretaker_id)' },
  { table: 'patient_caretaker_relationships', name: 'idx_caretaker_patient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_caretaker_patient ON public.patient_caretaker_relationships USING btree (patient_id)' },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_invite_token_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX patient_caretaker_relationships_invite_token_key ON public.patient_caretaker_relationships USING btree (invite_token)' },
  { table: 'patient_caretaker_relationships', name: 'patient_caretaker_relationships_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX patient_caretaker_relationships_pkey ON public.patient_caretaker_relationships USING btree (id)' },
  { table: 'prescription_revisions', name: 'prescription_revisions_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX prescription_revisions_pkey ON public.prescription_revisions USING btree (id)' },
  { table: 'prescriptions', name: 'idx_prescriptions_patient', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_prescriptions_patient ON public.prescriptions USING btree (patient_id)' },
  { table: 'prescriptions', name: 'prescriptions_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX prescriptions_pkey ON public.prescriptions USING btree (id)' },
  { table: 'profiles', name: 'profiles_email_key', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX profiles_email_key ON public.profiles USING btree (email)' },
  { table: 'profiles', name: 'profiles_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX profiles_pkey ON public.profiles USING btree (id)' },
  { table: 'scheduled_doses', name: 'idx_doses_due_monitoring', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_doses_due_monitoring ON public.scheduled_doses USING btree (status, scheduled_timestamp, grace_period_expires_at)' },
  { table: 'scheduled_doses', name: 'idx_doses_overdue_recovery', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_doses_overdue_recovery ON public.scheduled_doses USING btree (status, overdue_alert_state, grace_period_expires_at)' },
  { table: 'scheduled_doses', name: 'idx_doses_patient_date', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_doses_patient_date ON public.scheduled_doses USING btree (patient_id, scheduled_date)' },
  { table: 'scheduled_doses', name: 'idx_doses_status', isUnique: false, isPrimary: false, indexDef: 'CREATE INDEX idx_doses_status ON public.scheduled_doses USING btree (status)' },
  { table: 'scheduled_doses', name: 'scheduled_doses_pkey', isUnique: true, isPrimary: true, indexDef: 'CREATE UNIQUE INDEX scheduled_doses_pkey ON public.scheduled_doses USING btree (id)' },
  { table: 'scheduled_doses', name: 'uq_schedule_date', isUnique: true, isPrimary: false, indexDef: 'CREATE UNIQUE INDEX uq_schedule_date ON public.scheduled_doses USING btree (schedule_id, scheduled_date)' },
];

export const EXPECTED_TRIGGERS: readonly ExpectedTriggerSpec[] = [
  { table: 'caretaker_permissions', name: 'update_permissions_modtime', triggerDef: 'CREATE TRIGGER update_permissions_modtime BEFORE UPDATE ON caretaker_permissions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'doctors', name: 'update_doctors_modtime', triggerDef: 'CREATE TRIGGER update_doctors_modtime BEFORE UPDATE ON doctors FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'medication_schedules', name: 'update_schedules_modtime', triggerDef: 'CREATE TRIGGER update_schedules_modtime BEFORE UPDATE ON medication_schedules FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'medicine_inventory', name: 'update_inventory_modtime', triggerDef: 'CREATE TRIGGER update_inventory_modtime BEFORE UPDATE ON medicine_inventory FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'medicines', name: 'update_medicines_modtime', triggerDef: 'CREATE TRIGGER update_medicines_modtime BEFORE UPDATE ON medicines FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'notification_preferences', name: 'update_preferences_modtime', triggerDef: 'CREATE TRIGGER update_preferences_modtime BEFORE UPDATE ON notification_preferences FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'notifications', name: 'update_notifications_modtime', triggerDef: 'CREATE TRIGGER update_notifications_modtime BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'overdue_alert_dispatches', name: 'update_overdue_dispatches_modtime', triggerDef: 'CREATE TRIGGER update_overdue_dispatches_modtime BEFORE UPDATE ON overdue_alert_dispatches FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'patient_caretaker_relationships', name: 'update_relationships_modtime', triggerDef: 'CREATE TRIGGER update_relationships_modtime BEFORE UPDATE ON patient_caretaker_relationships FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'prescriptions', name: 'update_prescriptions_modtime', triggerDef: 'CREATE TRIGGER update_prescriptions_modtime BEFORE UPDATE ON prescriptions FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'profiles', name: 'update_profiles_modtime', triggerDef: 'CREATE TRIGGER update_profiles_modtime BEFORE UPDATE ON profiles FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
  { table: 'scheduled_doses', name: 'update_doses_modtime', triggerDef: 'CREATE TRIGGER update_doses_modtime BEFORE UPDATE ON scheduled_doses FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()' },
];

export const EXPECTED_RLS_POLICIES: readonly ExpectedRlsPolicySpec[] = [
  { schema: 'public', table: 'medicines', name: 'Patients and caretakers can view medicines', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'SELECT', qual: '((auth.uid() = patient_id) OR is_caretaker_for_patient(auth.uid(), patient_id))', withCheck: null },
  { schema: 'public', table: 'medicines', name: 'Patients and caretakers with permission can update medicines', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'UPDATE', qual: '((auth.uid() = patient_id) OR (is_caretaker_for_patient(auth.uid(), patient_id) AND (EXISTS ( SELECT 1 FROM (caretaker_permissions cp JOIN patient_caretaker_relationships r ON ((cp.relationship_id = r.id))) WHERE ((r.caretaker_id = auth.uid()) AND (r.patient_id = medicines.patient_id) AND (cp.can_edit_medicines = true))))))', withCheck: null },
  { schema: 'public', table: 'medicines', name: 'Patients can insert medicines', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'INSERT', qual: null, withCheck: '(auth.uid() = patient_id)' },
  { schema: 'public', table: 'notifications', name: 'Recipients update own notifications', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'UPDATE', qual: '(auth.uid() = recipient_id)', withCheck: null },
  { schema: 'public', table: 'notifications', name: 'Recipients view own notifications', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'SELECT', qual: '(auth.uid() = recipient_id)', withCheck: null },
  { schema: 'public', table: 'profiles', name: 'Users can insert own profile', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'INSERT', qual: null, withCheck: '(auth.uid() = id)' },
  { schema: 'public', table: 'profiles', name: 'Users can update own profile', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'UPDATE', qual: '(auth.uid() = id)', withCheck: null },
  { schema: 'public', table: 'profiles', name: 'Users can view own profile', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'SELECT', qual: '((auth.uid() = id) OR is_caretaker_for_patient(auth.uid(), id))', withCheck: null },
  { schema: 'public', table: 'scheduled_doses', name: 'Update scheduled doses', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'UPDATE', qual: '((auth.uid() = patient_id) OR (is_caretaker_for_patient(auth.uid(), patient_id) AND (EXISTS ( SELECT 1 FROM (caretaker_permissions cp JOIN patient_caretaker_relationships r ON ((cp.relationship_id = r.id))) WHERE ((r.caretaker_id = auth.uid()) AND (r.patient_id = scheduled_doses.patient_id) AND (cp.can_confirm_doses = true))))))', withCheck: null },
  { schema: 'public', table: 'scheduled_doses', name: 'View scheduled doses', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'SELECT', qual: '((auth.uid() = patient_id) OR is_caretaker_for_patient(auth.uid(), patient_id))', withCheck: null },
  { schema: 'storage', table: 'objects', name: 'Patients and caretakers can view prescriptions', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'SELECT', qual: "((bucket_id = 'prescriptions'::text) AND (((auth.uid())::text = (storage.foldername(name))[1]) OR is_caretaker_for_patient(auth.uid(), ((storage.foldername(name))[1])::uuid)))", withCheck: null },
  { schema: 'storage', table: 'objects', name: 'Patients can upload prescriptions', permissive: 'PERMISSIVE', roles: '{public}', cmd: 'INSERT', qual: null, withCheck: "((bucket_id = 'prescriptions'::text) AND ((auth.uid())::text = (storage.foldername(name))[1]))" },
];

/**
 * Migration 006 (RLS gap correction). Kept separate from
 * HISTORICAL_BASELINE_MIGRATIONS on purpose: baseline ledger repair must never
 * insert 006 as already applied. It is applied only by the migration runner.
 */
export const EXPECTED_MIGRATION_006 = {
  version: '006',
  file: '006_enable_overdue_dispatches_rls.sql',
  sha256: 'f1c0c466ae57d5fb4ae33b9d9d336ad346b07018888db0e7e4d93d4cfe9277cb',
} as const;

/**
 * All 17 application tables that must have RLS enabled. The first 16 come from
 * migration 001; overdue_alert_dispatches is enabled by migration 006.
 */
export const EXPECTED_RLS_ENABLED_TABLES: readonly string[] = [
  'profiles',
  'doctors',
  'medicines',
  'medication_schedules',
  'scheduled_doses',
  'medication_logs',
  'patient_caretaker_relationships',
  'caretaker_permissions',
  'prescriptions',
  'prescription_revisions',
  'medicine_inventory',
  'inventory_transactions',
  'notifications',
  'notification_preferences',
  'notification_delivery_logs',
  'audit_logs',
  'overdue_alert_dispatches',
];

/**
 * Tables whose intended access model is default-deny: RLS enabled and exactly
 * zero policies. Do not add policies for these tables.
 */
export const EXPECTED_DEFAULT_DENY_TABLES: readonly string[] = ['overdue_alert_dispatches'];

/**
 * Forward security and transactional migrations (008-011).
 * Kept strictly separate from HISTORICAL_BASELINE_MIGRATIONS (001-005):
 * baseline repair never inserts 008-011 into schema_migrations, and these
 * pinned hashes let audit/preflight tooling detect local tampering or partial
 * weakened deployments.
 */
export const FORWARD_HARDENING_MIGRATIONS: ReadonlyArray<{
  version: string;
  file: string;
  expectedSha256: string;
}> = [
  {
    version: '008',
    file: '008_profile_privilege_and_caretaker_rls.sql',
    expectedSha256: '35b2d6ca494fa503c4699fce62eb6092b941094ff2d56b6323d93e5b3b731e80',
  },
  {
    version: '009',
    file: '009_schema_integrity_and_workflows.sql',
    expectedSha256: 'cd2544944725807608257c06e99f8b3f34fc97255a9c39984d2d992d9c847079',
  },
  {
    version: '010',
    file: '010_transactional_workflows_and_hardening.sql',
    expectedSha256: '3ed86d064190ae566d68db2151e83ba8c29466b367cf1ffac1887b534b7b57f9',
  },
  {
    version: '011',
    file: '011_caretaker_rpcs_and_hardening.sql',
    expectedSha256: '1e53522c3209fcf5bf97a677805a34cce5574e5e136bf6c24aecaaf6bacfc9ab',
  },
] as const;

export const EXPECTED_FORWARD_DEFAULT_DENY_TABLES: readonly string[] = ['rate_limit_buckets'];

export const EXPECTED_FORWARD_COLUMNS_009: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'medicines', column: 'prescription_id' },
  { table: 'prescriptions', column: 'revoked_at' },
  { table: 'prescriptions', column: 'revoked_reason' },
];

export const EXPECTED_FORWARD_SECURITY_HELPERS: readonly string[] = [
  'is_active_admin',
  'is_active_user',
  'is_trusted_server_context',
  'caretaker_has_permission',
  'enforce_profile_privilege_boundary',
  'enforce_relationship_consent_boundary',
  'prevent_patient_id_mutation',
];

export const EXPECTED_FORWARD_SERVICE_ROLE_RPCS: readonly string[] = [
  'assert_actor_can_access_patient',
  'adjust_medicine_stock_atomic',
  'admin_update_user_account',
  'create_medicine_atomic',
  'update_medicine_with_schedules_atomic',
  'confirm_dose_atomic',
  'revoke_prescription_atomic',
  'update_prescription_atomic',
  'invite_caretaker_atomic',
  'accept_caretaker_invitation_atomic',
  'update_caretaker_permissions_atomic',
  'revoke_caretaker_atomic',
  'consume_rate_limit_atomic',
  'cleanup_expired_rate_limit_buckets',
];

