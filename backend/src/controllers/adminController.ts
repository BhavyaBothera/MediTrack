import { Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import { supabaseAdmin } from '../config/supabase';
import { adminUpdateUserSchema, isValidUuid, parsePagination } from '../utils/validation';

export class AdminController {
  /**
   * Operational summary counts (strictly real database counts; no patient clinical PHI).
   */
  async getOverview(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const [usersRes, activeUsersRes, auditCountRes, relationshipsRes] = await Promise.all([
        supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }),
        supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).eq('is_active', true),
        supabaseAdmin.from('audit_logs').select('id', { count: 'exact', head: true }),
        supabaseAdmin
          .from('patient_caretaker_relationships')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'accepted'),
      ]);

      const firstError =
        usersRes.error || activeUsersRes.error || auditCountRes.error || relationshipsRes.error;
      if (firstError) {
        throw firstError;
      }

      res.json({
        success: true,
        overview: {
          totalUsers: usersRes.count ?? 0,
          activeUsers: activeUsersRes.count ?? 0,
          inactiveUsers: Math.max(0, (usersRes.count ?? 0) - (activeUsersRes.count ?? 0)),
          acceptedCaretakerLinks: relationshipsRes.count ?? 0,
          totalAuditEvents: auditCountRes.count ?? 0,
        },
      });
    } catch (err: any) {
      console.error('[AdminController.getOverview]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to load administrative overview' });
    }
  }

  /**
   * Paginated directory of accounts (non-clinical metadata only).
   */
  async listUsers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { page, limit, offset } = parsePagination(req.query as Record<string, any>, { limit: 25, maxLimit: 100 });
      const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
      const role = typeof req.query.role === 'string' ? req.query.role.trim() : '';

      let query = supabaseAdmin
        .from('profiles')
        .select('id, email, full_name, role, is_active, timezone, created_at, updated_at', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (role && ['patient', 'caretaker', 'admin'].includes(role)) {
        query = query.eq('role', role);
      }

      if (search) {
        // Escape LIKE metacharacters before interpolating
        const escaped = search.replace(/[%_,()]/g, '');
        if (escaped) {
          query = query.or(`email.ilike.%${escaped}%,full_name.ilike.%${escaped}%`);
        }
      }

      const { data, error, count } = await query;
      if (error) throw error;

      res.json({
        success: true,
        users: data || [],
        pagination: { page, limit, total: count ?? 0 },
      });
    } catch (err: any) {
      console.error('[AdminController.listUsers]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to list accounts' });
    }
  }

  /**
   * Audited server-side role / active-status update via transactional PostgreSQL RPC.
   */
  async updateUserAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      if (!isValidUuid(id)) {
        res.status(400).json({ success: false, error: 'Invalid user ID format' });
        return;
      }

      const parsed = adminUpdateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const { role, isActive, reason } = parsed.data;
      if (req.user!.id === id && isActive === false) {
        res.status(400).json({ success: false, error: 'Administrators cannot deactivate their own account' });
        return;
      }

      const { data, error } = await supabaseAdmin.rpc('admin_update_user_account', {
        p_actor_id: req.user!.id,
        p_target_user_id: id,
        p_new_role: role ?? null,
        p_new_is_active: isActive ?? null,
        p_reason: reason,
      });

      if (error) {
        const msg = String(error.message || '');
        if (error.code === 'PGRST202' || msg.includes('admin_update_user_account')) {
          res.status(503).json({
            success: false,
            error: 'Account administration RPC is unavailable until migrations 009 and 010 are applied.',
          });
          return;
        }
        if (error.code === '42501') {
          res.status(403).json({ success: false, error: 'Forbidden' });
          return;
        }
        if (error.code === 'P0002') {
          res.status(404).json({ success: false, error: 'User profile not found' });
          return;
        }
        if (error.code === '22023') {
          res.status(400).json({ success: false, error: msg });
          return;
        }
        throw error;
      }

      const updatedUser = Array.isArray(data) ? data[0] : data;
      if (!updatedUser) {
        res.status(500).json({ success: false, error: 'Account update did not return a profile record' });
        return;
      }

      res.json({ success: true, user: updatedUser });
    } catch (err: any) {
      console.error('[AdminController.updateUserAccount]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to update user account' });
    }
  }

  /**
   * Paginated audit trail view for active administrators.
   */
  async listAuditLogs(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { page, limit, offset } = parsePagination(req.query as Record<string, any>, { limit: 40, maxLimit: 100 });
      const { data, error, count } = await supabaseAdmin
        .from('audit_logs')
        .select('id, user_id, action, entity_type, entity_id, old_values, new_values, created_at', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);

      if (error) throw error;

      res.json({
        success: true,
        auditLogs: data || [],
        pagination: { page, limit, total: count ?? 0 },
      });
    } catch (err: any) {
      console.error('[AdminController.listAuditLogs]', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to load audit logs' });
    }
  }
}

export const adminController = new AdminController();

