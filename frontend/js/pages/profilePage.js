import { api } from '../api.js';
import { escapeHtml, icon } from '../utils.js';

const TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Singapore',
  'Australia/Sydney',
];

export const profilePage = {
  async render() {
    const user = api.getUser() || {};
    const currentTz = user.timezone || 'Asia/Kolkata';
    const tzOptions = TIMEZONES.includes(currentTz) ? TIMEZONES : [currentTz, ...TIMEZONES];

    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('user', 19)} Profile &amp; Emergency Contact</h2>
          <p class="section-subtitle">Manage your identity details, scheduling timezone, and emergency contact information.</p>
        </div>
      </div>

      <div class="surface-card" style="max-width:720px;">
        <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; padding-bottom:18px; margin-bottom:20px; border-bottom:1px solid var(--border-color);">
          <div style="display:flex; align-items:center; gap:12px;">
            <div class="user-avatar" style="width:46px; height:46px; font-size:18px;">${escapeHtml((user.full_name || user.email || 'M').charAt(0).toUpperCase())}</div>
            <div>
              <div style="font-size:16px; font-weight:700;">${escapeHtml(user.full_name || 'User')}</div>
              <div style="font-size:12.5px; color:var(--text-muted);">${escapeHtml(user.email || '')}</div>
            </div>
          </div>
          <div style="display:flex; gap:8px; align-items:center;">
            <span class="meta-chip" style="text-transform:capitalize;">Role: ${escapeHtml(user.role || 'patient')}</span>
            <span class="status-badge status-active">${user.is_active === false ? 'inactive' : 'active'}</span>
          </div>
        </div>

        <form id="profile-form">
          <div class="form-row">
            <div class="form-group">
              <label class="form-label" for="prof-name">Full Name *</label>
              <input type="text" id="prof-name" class="form-control" value="${escapeHtml(user.full_name || '')}" required minlength="2" />
            </div>
            <div class="form-group">
              <label class="form-label" for="prof-email">Email Address</label>
              <input type="email" id="prof-email" class="form-control" value="${escapeHtml(user.email || '')}" disabled />
              <span class="form-hint">Email and role changes require server-side verification.</span>
            </div>
          </div>

          <div class="form-row">
            <div class="form-group">
              <label class="form-label" for="prof-phone">Phone Number</label>
              <input type="tel" id="prof-phone" class="form-control" value="${escapeHtml(user.phone || '')}" placeholder="+91 ..." />
            </div>
            <div class="form-group">
              <label class="form-label" for="prof-tz">Timezone *</label>
              <select id="prof-tz" class="form-select">
                ${tzOptions.map(tz => `<option value="${escapeHtml(tz)}" ${tz === currentTz ? 'selected' : ''}>${escapeHtml(tz)}</option>`).join('')}
              </select>
            </div>
          </div>

          <h3 style="font-size:14.5px; font-weight:700; margin:18px 0 12px;">Emergency Contact</h3>
          <div class="form-row">
            <div class="form-group">
              <label class="form-label" for="prof-emg-name">Contact Name</label>
              <input type="text" id="prof-emg-name" class="form-control" value="${escapeHtml(user.emergency_contact_name || '')}" placeholder="Optional" />
            </div>
            <div class="form-group">
              <label class="form-label" for="prof-emg-phone">Contact Phone</label>
              <input type="tel" id="prof-emg-phone" class="form-control" value="${escapeHtml(user.emergency_contact_phone || '')}" placeholder="+91 ..." />
            </div>
          </div>

          <div style="margin-top:20px; display:flex; justify-content:flex-end;">
            <button type="submit" class="btn btn-primary" id="btn-save-profile">Save Profile</button>
          </div>
        </form>
      </div>
    `;
  },

  async init() {
    try {
      const meRes = await api.get('/auth/me');
      if (meRes.user) {
        api.setSession(api.getToken(), meRes.user);
        window.app.initUserUI();
        const u = meRes.user;
        const nameEl = document.getElementById('prof-name');
        const phoneEl = document.getElementById('prof-phone');
        const tzEl = document.getElementById('prof-tz');
        const emgNameEl = document.getElementById('prof-emg-name');
        const emgPhoneEl = document.getElementById('prof-emg-phone');
        if (nameEl) nameEl.value = u.full_name || '';
        if (phoneEl) phoneEl.value = u.phone || '';
        if (tzEl && u.timezone) tzEl.value = u.timezone;
        if (emgNameEl) emgNameEl.value = u.emergency_contact_name || '';
        if (emgPhoneEl) emgPhoneEl.value = u.emergency_contact_phone || '';
      }
    } catch {
      // Fall back to cached session profile on transient errors
    }

    document.getElementById('profile-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = document.getElementById('btn-save-profile');
      if (btn) btn.disabled = true;

      try {
        const res = await api.put('/auth/profile', {
          fullName: document.getElementById('prof-name').value.trim(),
          phone: document.getElementById('prof-phone').value.trim() || null,
          timezone: document.getElementById('prof-tz').value,
          emergencyContactName: document.getElementById('prof-emg-name').value.trim() || null,
          emergencyContactPhone: document.getElementById('prof-emg-phone').value.trim() || null,
        });
        if (res.profile) {
          api.setSession(api.getToken(), res.profile);
          window.app.initUserUI();
        }
        window.app.showToast('Profile saved.', 'success');
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  },
};
