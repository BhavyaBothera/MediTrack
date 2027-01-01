import { z } from 'zod';
import { isValidTimezone } from './timezone';

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TIME_HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
export const DATE_YYYYMMDD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function parsePagination(
  query: Record<string, any>,
  defaults: { limit?: number; maxLimit?: number } = {}
): { page: number; limit: number; offset: number } {
  const defaultLimit = defaults.limit ?? 50;
  const maxLimit = defaults.maxLimit ?? 200;

  const rawPage = Number.parseInt(String(query.page ?? '1'), 10);
  const rawLimit = Number.parseInt(String(query.limit ?? String(defaultLimit)), 10);

  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, maxLimit) : defaultLimit;
  const offset = (page - 1) * limit;

  return { page, limit, offset };
}

export function sanitizeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Mitigate spreadsheet formula injection (=, +, -, @, tab, CR)
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function sanitizeFilenameSegment(value: string, fallback = 'export'): string {
  const cleaned = String(value || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned || fallback;
}

export function isSafeAvatarUrl(value: string | null | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function redactLogData(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const secretKeys = /password|token|secret|authorization|cookie|key|push_subscription/i;
  if (Array.isArray(input)) {
    return input.map(item => redactLogData(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (secretKeys.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object') {
      out[k] = redactLogData(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export const registerSchema = z.object({
  email: z.string().trim().email('Valid email address is required').max(254).transform(v => v.toLowerCase()),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters long')
    .max(128, 'Password must not exceed 128 characters'),
  fullName: z.string().trim().min(2, 'Full name is required').max(120),
  phone: z.string().trim().max(32).optional().nullable(),
  role: z
    .enum(['patient', 'caretaker'], {
      errorMap: () => ({ message: 'Public registration only allows "patient" or "caretaker" roles.' }),
    })
    .optional()
    .default('patient'),
  timezone: z
    .string()
    .trim()
    .refine(tz => isValidTimezone(tz), 'Invalid IANA timezone identifier')
    .optional()
    .default('Asia/Kolkata'),
  emergencyContactName: z.string().trim().max(120).optional().nullable(),
  emergencyContactPhone: z.string().trim().max(32).optional().nullable(),
});

export const loginSchema = z.object({
  email: z.string().trim().email('Valid email address is required').max(254).transform(v => v.toLowerCase()),
  password: z.string().min(1, 'Password is required').max(128),
});

export const updateProfileSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    phone: z.string().trim().max(32).optional().nullable(),
    timezone: z.string().trim().refine(tz => isValidTimezone(tz), 'Invalid IANA timezone identifier').optional(),
    emergencyContactName: z.string().trim().max(120).optional().nullable(),
    emergencyContactPhone: z.string().trim().max(32).optional().nullable(),
    avatarUrl: z
      .string()
      .trim()
      .max(500)
      .refine(isSafeAvatarUrl, 'Avatar URL must use HTTPS')
      .optional()
      .nullable(),
  })
  .strict();

export const adminUpdateUserSchema = z
  .object({
    role: z.enum(['patient', 'caretaker', 'admin']).optional(),
    isActive: z.boolean().optional(),
    reason: z.string().trim().min(3, 'Reason is required for audit logging').max(300),
  })
  .strict()
  .refine(d => d.role !== undefined || d.isActive !== undefined, {
    message: 'At least one of role or isActive must be provided.',
  });

export const createMedicineSchema = z.object({
  patientId: z.string().uuid().optional(),
  name: z.string().trim().min(1, 'Medicine name is required').max(160),
  brand_name: z.string().trim().max(160).optional().nullable(),
  medicine_type: z
    .enum(['tablet', 'capsule', 'syrup', 'injection', 'drops', 'inhaler', 'cream', 'other'])
    .optional()
    .default('tablet'),
  prescribed_dosage: z.string().trim().min(1, 'Prescribed dosage is required').max(120),
  units_per_intake: z.coerce.number().positive('Units per intake must be greater than 0').max(1000).optional().default(1),
  frequency: z
    .enum(['once_daily', 'twice_daily', 'thrice_daily', 'four_times_daily', 'custom', 'as_needed'])
    .optional()
    .default('once_daily'),
  food_timing: z.enum(['before_food', 'after_food', 'with_food', 'anytime']).optional().default('after_food'),
  start_date: z.string().regex(DATE_YYYYMMDD_REGEX).optional(),
  end_date: z.string().regex(DATE_YYYYMMDD_REGEX).optional().nullable(),
  prescribing_doctor_name: z.string().trim().max(160).optional().nullable(),
  doctor_id: z.string().uuid().optional().nullable(),
  prescription_reference: z.string().trim().max(160).optional().nullable(),
  prescription_id: z.string().uuid().optional().nullable(),
  additional_instructions: z.string().trim().max(1000).optional().nullable(),
  initial_stock: z.coerce.number().min(0).max(100000).optional().default(0),
  low_stock_threshold: z.coerce.number().min(0).max(100000).optional().default(10),
  schedules: z
    .array(
      z.object({
        scheduled_time: z.string().regex(TIME_HHMM_REGEX, 'Use 24-hour HH:MM or HH:MM:SS format'),
        dose_quantity: z.coerce.number().positive().max(1000).optional(),
        days_of_week: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
        grace_period_minutes: z.coerce.number().int().min(0).max(720).optional(),
      })
    )
    .max(12)
    .optional()
    .default([]),
});

export const updateMedicineSchema = createMedicineSchema.partial().omit({ patientId: true });

export const inviteCaretakerSchema = z.object({
  inviteEmail: z.string().trim().email('Valid caretaker email is required').max(254).transform(v => v.toLowerCase()),
  invitePhone: z.string().trim().max(32).optional().nullable(),
  relationshipType: z.string().trim().min(1).max(60).optional().default('family'),
  permissionLevel: z.enum(['primary', 'secondary', 'read_only']).optional().default('primary'),
  canReceiveOverdueAlerts: z.boolean().optional(),
  canReceiveMissedAlerts: z.boolean().optional(),
  canReceiveStockAlerts: z.boolean().optional(),
  canReceiveDailySummary: z.boolean().optional(),
  canReceiveWeeklyReports: z.boolean().optional(),
  canEditMedicines: z.boolean().optional(),
  canConfirmDoses: z.boolean().optional(),
  notificationChannels: z.array(z.enum(['in_app', 'email', 'whatsapp', 'sms', 'push'])).min(1).optional(),
});

export const updateCaretakerPermissionsSchema = z
  .object({
    permissionLevel: z.enum(['primary', 'secondary', 'read_only']).optional(),
    canReceiveOverdueAlerts: z.boolean().optional(),
    canReceiveMissedAlerts: z.boolean().optional(),
    canReceiveStockAlerts: z.boolean().optional(),
    canReceiveDailySummary: z.boolean().optional(),
    canReceiveWeeklyReports: z.boolean().optional(),
    canEditMedicines: z.boolean().optional(),
    canConfirmDoses: z.boolean().optional(),
    notificationChannels: z.array(z.enum(['in_app', 'email', 'whatsapp', 'sms', 'push'])).min(1).optional(),
  })
  .strict();

export const notificationPreferencesSchema = z
  .object({
    in_app_enabled: z.boolean().optional(),
    email_enabled: z.boolean().optional(),
    whatsapp_enabled: z.boolean().optional(),
    sms_enabled: z.boolean().optional(),
    push_enabled: z.boolean().optional(),
    quiet_hours_start: z.string().regex(TIME_HHMM_REGEX).optional().nullable(),
    quiet_hours_end: z.string().regex(TIME_HHMM_REGEX).optional().nullable(),
    push_subscription: z
      .object({
        endpoint: z.string().url().refine(u => u.startsWith('https://'), 'Push endpoint must use HTTPS'),
        keys: z
          .object({
            p256dh: z.string().min(1),
            auth: z.string().min(1),
          })
          .passthrough(),
      })
      .passthrough()
      .optional()
      .nullable(),
  })
  .strict();

export const doctorSchema = z
  .object({
    patientId: z.string().uuid().optional(),
    name: z.string().trim().min(2, 'Doctor name is required').max(160),
    specialization: z.string().trim().max(120).optional().nullable(),
    clinic_hospital: z.string().trim().max(180).optional().nullable(),
    phone: z.string().trim().max(32).optional().nullable(),
    email: z
      .union([z.string().trim().email('Valid email address required').max(254), z.literal('')])
      .optional()
      .nullable()
      .transform(v => (v === '' ? null : v ?? null)),
    address: z.string().trim().max(300).optional().nullable(),
    notes: z.string().trim().max(1000).optional().nullable(),
  })
  .strict();

export const updateDoctorSchema = doctorSchema.partial().omit({ patientId: true });

export const updatePrescriptionSchema = z
  .object({
    doctor_id: z.string().uuid().optional().nullable(),
    doctor_name: z.string().trim().max(160).optional().nullable(),
    prescription_date: z.string().regex(DATE_YYYYMMDD_REGEX, 'Use YYYY-MM-DD format').optional(),
    valid_until: z.string().regex(DATE_YYYYMMDD_REGEX, 'Use YYYY-MM-DD format').optional().nullable(),
    diagnosis: z.string().trim().max(300).optional().nullable(),
    notes: z.string().trim().max(2000).optional().nullable(),
    change_summary: z.string().trim().min(2).max(240).optional(),
  })
  .strict();

