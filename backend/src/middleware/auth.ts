import { Request, Response, NextFunction } from 'express';
import { supabaseAdmin } from '../config/supabase';
import { Profile, UserRole } from '../types';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    role: UserRole;
    isActive: boolean;
    profile: Profile;
  };
}

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ success: false, error: 'Unauthorized: Missing or invalid token' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ success: false, error: 'Unauthorized: Empty bearer token' });
      return;
    }

    // Verify token cryptographically with Supabase Auth
    const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !user) {
      res.status(401).json({ success: false, error: 'Unauthorized: Invalid or expired token' });
      return;
    }

    // Fetch authoritative persisted profile (never trust JWT user_metadata role)
    const { data: profile, error: profileError } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .eq('id', user.id)
      .single();

    if (profileError || !profile) {
      res.status(403).json({
        success: false,
        error: 'Forbidden: Account profile is missing or unavailable',
      });
      return;
    }

    if (profile.is_active !== true) {
      res.status(403).json({
        success: false,
        error: 'Forbidden: This account has been deactivated',
      });
      return;
    }

    req.user = {
      id: user.id,
      email: profile.email || user.email || '',
      role: profile.role as UserRole,
      isActive: true,
      profile: profile as Profile,
    };

    next();
  } catch (err: any) {
    console.error('[Auth Middleware] Unexpected error:', err?.message || err);
    res.status(500).json({ success: false, error: 'Authentication failed' });
  }
}

