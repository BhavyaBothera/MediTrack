import { Request, Response } from 'express';
import { supabaseAdmin, supabasePublic } from '../config/supabase';
import { AuthenticatedRequest } from '../middleware/auth';
import { env } from '../config/env';
import { registerSchema, loginSchema, updateProfileSchema } from '../utils/validation';

const PUBLIC_SELF_ROLES = new Set(['patient', 'caretaker']);

export class AuthController {
  /**
   * Public user registration.
   * C-01: Never permits registering as 'admin'. Only 'patient' and 'caretaker' are accepted.
   */
  async register(req: Request, res: Response): Promise<void> {
    try {
      // Explicit defense-in-depth rejection before Zod strips or normalizes fields
      if (
        typeof req.body?.role === 'string' &&
        req.body.role.trim().toLowerCase() === 'admin'
      ) {
        res.status(403).json({
          success: false,
          error: 'Administrative accounts cannot be created through public registration.',
        });
        return;
      }

      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const {
        email,
        password,
        fullName,
        phone,
        role,
        timezone,
        emergencyContactName,
        emergencyContactPhone,
      } = parsed.data;

      const assignedRole = PUBLIC_SELF_ROLES.has(role) ? role : 'patient';
      const autoConfirm = env.NODE_ENV !== 'production';

      // 1. Create auth user via Supabase Admin (never store untrusted admin role)
      const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: autoConfirm,
        user_metadata: { full_name: fullName },
      });

      if (authError || !authData.user) {
        res.status(400).json({
          success: false,
          error: 'Unable to create account with the provided credentials',
        });
        return;
      }

      const userId = authData.user.id;

      // 2. Insert authoritative persisted profile (always active, non-admin)
      const { data: profile, error: profileError } = await supabaseAdmin
        .from('profiles')
        .insert({
          id: userId,
          email,
          full_name: fullName,
          phone: phone || null,
          role: assignedRole,
          timezone,
          emergency_contact_name: emergencyContactName || null,
          emergency_contact_phone: emergencyContactPhone || null,
          is_active: true,
        })
        .select('id, email, full_name, phone, role, timezone, emergency_contact_name, emergency_contact_phone, avatar_url, is_active, created_at, updated_at')
        .single();

      if (profileError || !profile) {
        console.error('[Auth Register] Profile creation failed, rolling back auth user:', profileError?.message);
        await supabaseAdmin.auth.admin.deleteUser(userId).catch(() => {});
        res.status(500).json({ success: false, error: 'Failed to initialize user profile' });
        return;
      }

      // 3. Create default notification preferences
      const { error: prefError } = await supabaseAdmin.from('notification_preferences').insert({
        user_id: userId,
        in_app_enabled: true,
        email_enabled: true,
        whatsapp_enabled: false,
        sms_enabled: false,
        push_enabled: true,
      });
      if (prefError) {
        console.warn('[Auth Register] Default notification preferences warning:', prefError.message);
      }

      // 4. Sign in immediately only when auto-confirmed in non-production
      let session: any = null;
      if (autoConfirm) {
        const { data: sessionData } = await supabasePublic.auth.signInWithPassword({ email, password });
        session = sessionData?.session || null;
      }

      res.status(201).json({
        success: true,
        message: autoConfirm
          ? 'Registration successful'
          : 'Registration successful. Please verify your email before signing in.',
        user: profile,
        session,
      });
    } catch (err: any) {
      console.error('[Auth Register] Unexpected error:', err?.message || err);
      res.status(500).json({ success: false, error: 'Registration failed' });
    }
  }

  /**
   * Log in user using authoritative persisted profile and rejecting inactive accounts.
   */
  async login(req: Request, res: Response): Promise<void> {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Valid email and password are required',
        });
        return;
      }

      const { email, password } = parsed.data;
      const { data, error } = await supabasePublic.auth.signInWithPassword({ email, password });

      if (error || !data.user) {
        res.status(401).json({ success: false, error: 'Invalid email or password' });
        return;
      }

      // Never trust user_metadata.role — always load persisted profile
      const { data: profile, error: profileError } = await supabaseAdmin
        .from('profiles')
        .select('id, email, full_name, phone, role, timezone, emergency_contact_name, emergency_contact_phone, avatar_url, is_active, created_at, updated_at')
        .eq('id', data.user.id)
        .single();

      if (profileError || !profile) {
        res.status(403).json({ success: false, error: 'Account profile is missing or unavailable' });
        return;
      }

      if (profile.is_active !== true) {
        res.status(403).json({ success: false, error: 'This account has been deactivated' });
        return;
      }

      res.json({
        success: true,
        user: profile,
        session: data.session,
      });
    } catch (err: any) {
      console.error('[Auth Login] Unexpected error:', err?.message || err);
      res.status(500).json({ success: false, error: 'Login failed' });
    }
  }

  /**
   * Get current authenticated user profile
   */
  async getMe(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Not authenticated' });
      return;
    }

    res.json({
      success: true,
      user: req.user.profile,
    });
  }

  /**
   * Update non-privileged profile fields only.
   * C-01: Explicitly forbids role, is_active, id, or email changes.
   */
  async updateProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, error: 'Not authenticated' });
        return;
      }

      const forbiddenKeys = ['role', 'is_active', 'isActive', 'id', 'email'];
      const attempted = forbiddenKeys.filter(k => req.body && Object.prototype.hasOwnProperty.call(req.body, k));
      if (attempted.length > 0) {
        res.status(403).json({
          success: false,
          error: `Forbidden: Profile fields [${attempted.join(', ')}] cannot be modified by users.`,
        });
        return;
      }

      const parsed = updateProfileSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: 'Validation failed',
          details: parsed.error.errors.map(e => ({ field: e.path.join('.'), message: e.message })),
        });
        return;
      }

      const { fullName, phone, timezone, emergencyContactName, emergencyContactPhone, avatarUrl } = parsed.data;
      const updateData: Record<string, unknown> = {};
      if (fullName !== undefined) updateData.full_name = fullName;
      if (phone !== undefined) updateData.phone = phone;
      if (timezone !== undefined) updateData.timezone = timezone;
      if (emergencyContactName !== undefined) updateData.emergency_contact_name = emergencyContactName;
      if (emergencyContactPhone !== undefined) updateData.emergency_contact_phone = emergencyContactPhone;
      if (avatarUrl !== undefined) updateData.avatar_url = avatarUrl;

      if (Object.keys(updateData).length === 0) {
        res.status(400).json({ success: false, error: 'No updatable profile fields provided' });
        return;
      }

      const { data: updated, error } = await supabaseAdmin
        .from('profiles')
        .update(updateData)
        .eq('id', req.user.id)
        .select('id, email, full_name, phone, role, timezone, emergency_contact_name, emergency_contact_phone, avatar_url, is_active, created_at, updated_at')
        .single();

      if (error || !updated) {
        console.error('[Auth UpdateProfile] Error:', error?.message);
        res.status(500).json({ success: false, error: 'Failed to update profile' });
        return;
      }

      res.json({ success: true, profile: updated });
    } catch (err: any) {
      console.error('[Auth UpdateProfile] Unexpected error:', err?.message || err);
      res.status(500).json({ success: false, error: 'Failed to update profile' });
    }
  }
}

export const authController = new AuthController();

