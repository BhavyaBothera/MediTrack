import { Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './auth';
import { supabaseAdmin } from '../config/supabase';
import { UserRole } from '../types';
import { isValidUuid } from '../utils/validation';

export function requireRole(allowedRoles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user || !req.user.isActive) {
      res.status(401).json({ success: false, error: 'Unauthorized: Active authentication required' });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({
        success: false,
        error: 'Forbidden: Insufficient role permissions',
      });
      return;
    }

    next();
  };
}

export type CaretakerWritePermission = 'can_edit_medicines' | 'can_confirm_doses';

/**
 * Checks whether the current active user is either:
 * 1. The patient themselves (targetPatientId === req.user.id)
 * 2. An explicitly accepted caretaker for an ACTIVE patient with the required permission
 *    (and not permission_level = 'read_only' for write permissions)
 *
 * Admins do NOT receive a silent universal bypass to patient medical records (C-01).
 * Administrative account management is handled separately under /api/admin.
 */
export async function authorizePatientAccess(
  req: AuthenticatedRequest,
  res: Response,
  _next: NextFunction,
  targetPatientId: string,
  requiredPermission?: CaretakerWritePermission
): Promise<boolean> {
  const user = req.user;
  if (!user || !user.isActive) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return false;
  }

  if (!isValidUuid(targetPatientId)) {
    res.status(400).json({ success: false, error: 'Invalid patient ID format' });
    return false;
  }

  // Patient accessing own data
  if (user.id === targetPatientId) {
    return true;
  }

  // Ensure the target patient profile exists and is active
  const { data: patientProfile, error: patientErr } = await supabaseAdmin
    .from('profiles')
    .select('id, is_active')
    .eq('id', targetPatientId)
    .maybeSingle();

  if (patientErr || !patientProfile || patientProfile.is_active !== true) {
    res.status(403).json({
      success: false,
      error: 'Forbidden: You do not have authorized access to this patient',
    });
    return false;
  }

  // Check explicitly accepted caretaker relationship + permissions
  const { data: relationship, error } = await supabaseAdmin
    .from('patient_caretaker_relationships')
    .select(`
      id,
      status,
      caretaker_permissions (*)
    `)
    .eq('patient_id', targetPatientId)
    .eq('caretaker_id', user.id)
    .eq('status', 'accepted')
    .maybeSingle();

  if (error || !relationship) {
    res.status(403).json({
      success: false,
      error: 'Forbidden: You do not have authorized caretaker access to this patient',
    });
    return false;
  }

  if (requiredPermission) {
    const rawPerms = (relationship as any).caretaker_permissions;
    const perms = Array.isArray(rawPerms) ? rawPerms[0] : rawPerms;
    if (!perms || perms.permission_level === 'read_only' || perms[requiredPermission] !== true) {
      res.status(403).json({
        success: false,
        error: `Forbidden: Caretaker lacks required permission: ${requiredPermission}`,
      });
      return false;
    }
  }

  return true;
}

