import crypto from 'crypto';

export interface MockStoreData {
  logs?: any[];
  notifications?: any[];
  profiles?: any[];
  preferences?: any[];
  medicines?: any[];
  medication_schedules?: any[];
  scheduled_doses?: any[];
  medicine_inventory?: any[];
  inventory_transactions?: any[];
  medication_logs?: any[];
  patient_caretaker_relationships?: any[];
  caretaker_permissions?: any[];
  overdue_alert_dispatches?: any[];
  audit_logs?: any[];
}

/**
 * In-memory Supabase PostgREST-compatible mock client for local unit and isolation tests.
 */
export function createMockSupabaseClient(initialData?: MockStoreData) {
  const store: Record<string, any[]> = {
    notification_delivery_logs: [...(initialData?.logs || [])],
    notifications: [...(initialData?.notifications || [])],
    profiles: [...(initialData?.profiles || [])],
    notification_preferences: [...(initialData?.preferences || [])],
    medicines: [...(initialData?.medicines || [])],
    medication_schedules: [...(initialData?.medication_schedules || [])],
    scheduled_doses: [...(initialData?.scheduled_doses || [])],
    medicine_inventory: [...(initialData?.medicine_inventory || [])],
    inventory_transactions: [...(initialData?.inventory_transactions || [])],
    medication_logs: [...(initialData?.medication_logs || [])],
    patient_caretaker_relationships: [...(initialData?.patient_caretaker_relationships || [])],
    caretaker_permissions: [...(initialData?.caretaker_permissions || [])],
    overdue_alert_dispatches: [...(initialData?.overdue_alert_dispatches || [])],
    audit_logs: [...(initialData?.audit_logs || [])],
  };

  function enrichJoinedRow(tableName: string, row: any): any {
    const copy = { ...row };
    if (tableName === 'scheduled_doses') {
      if (!copy.medicines && copy.medicine_id) {
        copy.medicines = store.medicines.find(m => m.id === copy.medicine_id) || null;
      }
      if (!copy.patient && copy.patient_id) {
        copy.patient = store.profiles.find(p => p.id === copy.patient_id) || null;
      }
    } else if (tableName === 'patient_caretaker_relationships') {
      if (!copy.caretaker_permissions) {
        copy.caretaker_permissions = store.caretaker_permissions.filter(p => p.relationship_id === copy.id);
      }
    } else if (tableName === 'medication_schedules') {
      if (!copy.medicines && copy.medicine_id) {
        copy.medicines = store.medicines.find(m => m.id === copy.medicine_id) || null;
      }
    } else if (tableName === 'notification_delivery_logs') {
      if (!copy.notification && copy.notification_id) {
        copy.notification = store.notifications.find(n => n.id === copy.notification_id) || null;
      }
    } else if (tableName === 'notifications') {
      if (!copy.delivery_logs) {
        copy.delivery_logs = store.notification_delivery_logs.filter(l => l.notification_id === copy.id);
      }
    }
    return copy;
  }

  function createTableQuery(tableName: string) {
    if (!store[tableName]) store[tableName] = [];
    const filters: Array<(row: any) => boolean> = [];
    let updateData: any = null;
    let insertData: any = null;
    let upsertData: any = null;
    let isDelete = false;
    let isHeadCount = false;
    let limitCount: number | null = null;
    const orderCols: Array<{ col: string; ascending: boolean }> = [];

    const builder: any = {
      select: (_fields?: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.head) isHeadCount = true;
        return builder;
      },
      eq: (column: string, value: any) => {
        filters.push(row => {
          if (column.includes('.')) {
            const [rel, field] = column.split('.');
            const enriched = enrichJoinedRow(tableName, row);
            return enriched[rel]?.[field] === value;
          }
          return row[column] === value;
        });
        return builder;
      },
      neq: (column: string, value: any) => {
        filters.push(row => row[column] !== value);
        return builder;
      },
      in: (column: string, values: any[]) => {
        filters.push(row => values.includes(row[column]));
        return builder;
      },
      lte: (column: string, value: any) => {
        filters.push(row => row[column] <= value);
        return builder;
      },
      gte: (column: string, value: any) => {
        filters.push(row => row[column] >= value);
        return builder;
      },
      is: (column: string, value: any) => {
        filters.push(row => (value === null ? row[column] === null || row[column] === undefined : row[column] === value));
        return builder;
      },
      contains: (column: string, jsonSubset: Record<string, any>) => {
        filters.push(row => {
          const val = row[column];
          if (!val || typeof val !== 'object') return false;
          return Object.keys(jsonSubset).every(k => val[k] === jsonSubset[k]);
        });
        return builder;
      },
      order: (column: string, opts?: { ascending?: boolean }) => {
        orderCols.push({ col: column, ascending: opts?.ascending !== false });
        return builder;
      },
      limit: (n: number) => {
        limitCount = n;
        return builder;
      },
      insert: (payload: any) => {
        insertData = payload;
        return builder;
      },
      upsert: (payload: any) => {
        upsertData = payload;
        return builder;
      },
      update: (payload: any) => {
        updateData = payload;
        return builder;
      },
      delete: () => {
        isDelete = true;
        return builder;
      },
      single: async () => {
        const res = await builder.execute();
        if (res.error) return { data: null, error: res.error };
        const item = res.data && res.data.length > 0 ? res.data[0] : null;
        if (!item) return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
        return { data: item, error: null };
      },
      maybeSingle: async () => {
        const res = await builder.execute();
        if (res.error) return { data: null, error: res.error };
        const item = res.data && res.data.length > 0 ? res.data[0] : null;
        return { data: item, error: null };
      },
      execute: async () => {
        const table = store[tableName];
        if (insertData) {
          const rows = Array.isArray(insertData) ? insertData : [insertData];
          const inserted: any[] = [];
          for (const r of rows) {
            // Enforce unique constraints modeled in unit tests
            if (tableName === 'notifications' && r.idempotency_key) {
              const dup = table.find(existing => existing.idempotency_key === r.idempotency_key);
              if (dup) {
                return {
                  data: null,
                  error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_notifications_idempotency_key"' },
                };
              }
            }
            if (tableName === 'notification_delivery_logs' && r.idempotency_key) {
              const dup = table.find(existing => existing.idempotency_key === r.idempotency_key);
              if (dup) {
                return {
                  data: null,
                  error: { code: '23505', message: 'duplicate key value violates unique constraint "notification_delivery_logs_idempotency_key"' },
                };
              }
            }
            if (tableName === 'notification_delivery_logs' && r.notification_id && r.channel) {
              const dup = table.find(
                existing => existing.notification_id === r.notification_id && existing.channel === r.channel
              );
              if (dup) {
                return {
                  data: null,
                  error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_deliv_logs_notif_channel"' },
                };
              }
            }
            if (tableName === 'scheduled_doses' && r.schedule_id && r.scheduled_date) {
              const dup = table.find(existing => existing.schedule_id === r.schedule_id && existing.scheduled_date === r.scheduled_date);
              if (dup) {
                return {
                  data: null,
                  error: { code: '23505', message: 'duplicate key value violates unique constraint "scheduled_doses_schedule_id_scheduled_date"' },
                };
              }
            }
            if (tableName === 'overdue_alert_dispatches' && r.dose_id && r.recipient_id && r.recipient_role) {
              const dup = table.find(
                existing =>
                  existing.dose_id === r.dose_id &&
                  existing.recipient_id === r.recipient_id &&
                  existing.recipient_role === r.recipient_role
              );
              if (dup) {
                return {
                  data: null,
                  error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_overdue_dose_recipient_role"' },
                };
              }
            }
            const defaults =
              tableName === 'scheduled_doses'
                ? {
                    status: 'pending',
                    initial_reminder_sent: false,
                    follow_up_reminder_sent: false,
                    caretaker_alert_sent: false,
                    patient_overdue_alert_sent: false,
                    overdue_alert_state: 'pending',
                    overdue_processing_started_at: null,
                    overdue_worker_id: null,
                    overdue_claim_token: null,
                    overdue_last_error: null,
                  }
                : tableName === 'overdue_alert_dispatches'
                ? {
                    status: 'pending',
                    attempts: 0,
                    notification_id: null,
                    last_error: null,
                    dispatched_at: null,
                  }
                : {};
            const newRow = {
              id: r.id || crypto.randomUUID(),
              created_at: r.created_at || new Date().toISOString(),
              ...defaults,
              ...r,
            };
            table.push(newRow);
            inserted.push(enrichJoinedRow(tableName, newRow));
          }
          return { data: inserted, error: null };
        }
        if (upsertData) {
          const rows = Array.isArray(upsertData) ? upsertData : [upsertData];
          const upserted: any[] = [];
          for (const r of rows) {
            const idx =
              tableName === 'overdue_alert_dispatches' && r.dose_id && r.recipient_id && r.recipient_role
                ? table.findIndex(
                    existing =>
                      existing.dose_id === r.dose_id &&
                      existing.recipient_id === r.recipient_id &&
                      existing.recipient_role === r.recipient_role
                  )
                : r.user_id
                ? table.findIndex(existing => existing.user_id === r.user_id)
                : table.findIndex(existing => existing.id && existing.id === r.id);
            if (idx >= 0) {
              table[idx] = { ...table[idx], ...r };
              upserted.push(table[idx]);
            } else {
              const newRow = { id: r.id || crypto.randomUUID(), ...r };
              table.push(newRow);
              upserted.push(newRow);
            }
          }
          return { data: upserted, error: null };
        }
        if (isDelete) {
          const toKeep = table.filter(r => !filters.every(f => f(r)));
          const deleted = table.filter(r => filters.every(f => f(r)));
          store[tableName] = toKeep;
          return { data: deleted, error: null };
        }
        if (updateData) {
          const updated: any[] = [];
          for (let i = 0; i < table.length; i++) {
            if (filters.every(f => f(table[i]))) {
              table[i] = { ...table[i], ...updateData };
              updated.push(enrichJoinedRow(tableName, table[i]));
            }
          }
          return { data: updated, error: null };
        }

        let matching = table.filter(r => filters.every(f => f(r))).map(r => enrichJoinedRow(tableName, r));
        for (const ord of orderCols) {
          matching.sort((a, b) => {
            if (a[ord.col] < b[ord.col]) return ord.ascending ? -1 : 1;
            if (a[ord.col] > b[ord.col]) return ord.ascending ? 1 : -1;
            return 0;
          });
        }
        const totalCount = matching.length;
        if (limitCount !== null) {
          matching = matching.slice(0, limitCount);
        }
        if (isHeadCount) {
          return { data: null, count: totalCount, error: null };
        }
        return { data: matching, count: totalCount, error: null };
      },
      then: (resolve: any, reject: any) => builder.execute().then(resolve, reject),
    };

    return builder;
  }

  return {
    from: (tableName: string) => createTableQuery(tableName),
    rpc: async (
      fnName: string,
      params: Record<string, any> = {}
    ): Promise<{ data: any; error: any }> => {
      if (fnName === 'create_or_get_idempotent_notification') {
        const {
          p_recipient_id,
          p_patient_id,
          p_dose_id = null,
          p_medicine_id = null,
          p_type = 'system',
          p_title = '',
          p_message = '',
          p_severity = 'info',
          p_status = 'queued',
          p_idempotency_key = null,
        } = params || {};

        if (!p_recipient_id || !p_patient_id || !p_type) {
          return {
            data: null,
            error: { code: '22004', message: 'p_recipient_id, p_patient_id, and p_type are required' },
          };
        }

        const cleanKey = p_idempotency_key ? String(p_idempotency_key).trim() : '';
        const keyOrNull = cleanKey.length > 0 ? cleanKey : null;
        const notifs: any[] = store.notifications || [];

        if (keyOrNull) {
          const existing = notifs.find((n: any) => n.idempotency_key === keyOrNull);
          if (existing) {
            return {
              data: [
                {
                  created: false,
                  notification_id: existing.id,
                  notification: { ...existing },
                },
              ],
              error: null,
            };
          }
        }

        const nowIso = new Date().toISOString();
        const newRow = {
          id: crypto.randomUUID(),
          recipient_id: p_recipient_id,
          patient_id: p_patient_id,
          dose_id: p_dose_id,
          medicine_id: p_medicine_id,
          type: p_type,
          title: p_title,
          message: p_message,
          severity: p_severity || 'info',
          status: p_status || 'queued',
          is_read: false,
          idempotency_key: keyOrNull,
          created_at: nowIso,
          updated_at: nowIso,
        };
        notifs.push(newRow);

        return {
          data: [
            {
              created: true,
              notification_id: newRow.id,
              notification: { ...newRow },
            },
          ],
          error: null,
        };
      }

      if (fnName === 'claim_or_create_in_app_delivery') {
        const {
          p_notification_id,
          p_idempotency_key = null,
          p_worker_id,
          p_claim_token,
          p_provider_response = {},
          p_max_attempts = 3,
          p_stall_timeout_ms = 300000,
        } = params || {};

        if (
          !p_notification_id ||
          !p_worker_id ||
          String(p_worker_id).trim() === '' ||
          !p_claim_token ||
          String(p_claim_token).trim() === ''
        ) {
          return {
            data: null,
            error: { code: '22004', message: 'p_notification_id, p_worker_id, and p_claim_token are required' },
          };
        }

        const cleanKey = p_idempotency_key ? String(p_idempotency_key).trim() : '';
        const keyOrNull = cleanKey.length > 0 ? cleanKey : null;
        const nowIso = new Date().toISOString();
        const effectiveMax = Number(p_max_attempts || 3);
        const processingMeta: Record<string, any> = {
          ...(p_provider_response || {}),
          outbox_state: 'processing',
          worker_id: p_worker_id,
          claim_token: p_claim_token,
          processing_started_at: nowIso,
          max_attempts: effectiveMax,
        };
        if (keyOrNull) {
          processingMeta.idempotency_key = keyOrNull;
        }

        const logs: any[] = store.notification_delivery_logs || [];
        let existingIdx = logs.findIndex(
          (d: any) => d.notification_id === p_notification_id && d.channel === 'in_app'
        );
        if (existingIdx === -1 && keyOrNull) {
          existingIdx = logs.findIndex((d: any) => d.idempotency_key === keyOrNull);
        }

        if (existingIdx === -1) {
          const newLog = {
            id: crypto.randomUUID(),
            notification_id: p_notification_id,
            channel: 'in_app',
            recipient_address: null,
            status: 'pending',
            attempts: 0,
            error_message: null,
            delivered_at: null,
            idempotency_key: keyOrNull,
            provider_response: processingMeta,
            created_at: nowIso,
          };
          logs.push(newLog);
          return {
            data: [
              {
                action: 'execute',
                log_id: newLog.id,
                delivery_log: { ...newLog },
              },
            ],
            error: null,
          };
        }

        const currentLog = logs[existingIdx];
        if (currentLog.channel !== 'in_app') {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: `Idempotency key conflict against non-in_app channel "${currentLog.channel}"`,
            },
          };
        }

        if (currentLog.status === 'delivered' || currentLog.status === 'simulated_test_mode') {
          return {
            data: [
              {
                action: 'already_delivered',
                log_id: currentLog.id,
                delivery_log: { ...currentLog },
              },
            ],
            error: null,
          };
        }

        const meta = currentLog.provider_response || {};
        const state = meta.outbox_state || '';
        const attempts = Number(currentLog.attempts || 0);
        const rowMaxAttempts = Number(meta.max_attempts || effectiveMax);

        if (state === 'dead_letter' || (currentLog.status === 'failed' && attempts >= rowMaxAttempts)) {
          return {
            data: [
              {
                action: 'dead_letter',
                log_id: currentLog.id,
                delivery_log: { ...currentLog },
              },
            ],
            error: null,
          };
        }

        if (currentLog.status === 'pending' && state === 'processing') {
          const startedMs = meta.processing_started_at
            ? new Date(meta.processing_started_at).getTime()
            : NaN;
          const stallMs = Math.max(Number(p_stall_timeout_ms ?? 300000), 0);
          if (!Number.isNaN(startedMs) && startedMs >= Date.now() - stallMs) {
            return {
              data: [
                {
                  action: 'in_progress',
                  log_id: currentLog.id,
                  delivery_log: { ...currentLog },
                },
              ],
              error: null,
            };
          }

          const updatedLog = {
            ...currentLog,
            status: 'pending',
            provider_response: {
              ...meta,
              ...processingMeta,
              attempts,
              recovery_attempts: Number(meta.recovery_attempts || 0) + 1,
            },
          };
          logs[existingIdx] = updatedLog;
          return {
            data: [
              {
                action: 'execute',
                log_id: updatedLog.id,
                delivery_log: { ...updatedLog },
              },
            ],
            error: null,
          };
        }

        if (state === 'retry_scheduled' && meta.next_retry_at) {
          const retryAtMs = new Date(meta.next_retry_at).getTime();
          if (!Number.isNaN(retryAtMs) && retryAtMs > Date.now()) {
            return {
              data: [
                {
                  action: 'retry_backoff',
                  log_id: currentLog.id,
                  delivery_log: { ...currentLog },
                },
              ],
              error: null,
            };
          }
        }

        const updatedRetryLog = {
          ...currentLog,
          status: 'pending',
          provider_response: {
            ...meta,
            ...processingMeta,
            attempts,
          },
        };
        logs[existingIdx] = updatedRetryLog;
        return {
          data: [
            {
              action: 'execute',
              log_id: updatedRetryLog.id,
              delivery_log: { ...updatedRetryLog },
            },
          ],
          error: null,
        };
      }

      if (fnName !== 'fenced_update_overdue_dispatch') {
        return {
          data: null,
          error: {
            code: 'PGRST202',
            message: `Could not find the function public.${fnName} in the schema cache`,
          },
        };
      }

      const {
        p_dose_id,
        p_claim_token,
        p_dispatch_id,
        p_status,
        p_notification_id = null,
        p_attempts = 0,
        p_last_error = null,
        p_dispatched_at = null,
      } = params || {};

      if (!p_dose_id || !p_dispatch_id || !p_status) {
        return {
          data: null,
          error: {
            code: '22004',
            message: 'p_dose_id, p_dispatch_id, and p_status are required',
          },
        };
      }

      if (!['pending', 'dispatched', 'failed'].includes(p_status)) {
        return {
          data: null,
          error: {
            code: '22023',
            message: `Invalid overdue_alert_dispatches status: ${p_status}`,
          },
        };
      }

      const doses: any[] = store.scheduled_doses || [];
      const dose = doses.find((r: any) => r.id === p_dose_id);

      if (!p_claim_token || String(p_claim_token).trim() === '') {
        return {
          data: [
            {
              fenced_out: true,
              rows_updated: 0,
              current_dose_status: dose ? dose.status : null,
              updated_dispatch: null,
            },
          ],
          error: null,
        };
      }

      if (!dose || dose.status !== 'overdue' || dose.overdue_claim_token !== p_claim_token) {
        return {
          data: [
            {
              fenced_out: true,
              rows_updated: 0,
              current_dose_status: dose ? dose.status : null,
              updated_dispatch: null,
            },
          ],
          error: null,
        };
      }

      const dispatches: any[] = store.overdue_alert_dispatches || [];
      const dispatchIdx = dispatches.findIndex(
        (r: any) => r.id === p_dispatch_id && r.dose_id === p_dose_id
      );

      if (dispatchIdx === -1) {
        return {
          data: [
            {
              fenced_out: false,
              rows_updated: 0,
              current_dose_status: dose.status,
              updated_dispatch: null,
            },
          ],
          error: null,
        };
      }

      const currentRow = dispatches[dispatchIdx];
      const updatedRow = {
        ...currentRow,
        status: p_status,
        notification_id: p_notification_id ?? currentRow.notification_id ?? null,
        attempts: p_attempts ?? currentRow.attempts,
        last_error: p_last_error ?? null,
        dispatched_at:
          p_status === 'dispatched'
            ? p_dispatched_at ?? currentRow.dispatched_at ?? new Date().toISOString()
            : currentRow.dispatched_at,
        updated_at: new Date().toISOString(),
      };
      dispatches[dispatchIdx] = updatedRow;

      return {
        data: [
          {
            fenced_out: false,
            rows_updated: 1,
            current_dose_status: dose.status,
            updated_dispatch: { ...updatedRow },
          },
        ],
        error: null,
      };
    },
    auth: {
      admin: {
        deleteUser: async (_id: string) => ({ error: null }),
      },
    },
    _store: store,
  };
}

