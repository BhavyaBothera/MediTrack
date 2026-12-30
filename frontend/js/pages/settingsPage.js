import { api } from '../api.js';
import { escapeHtml, icon } from '../utils.js';

export const settingsPage = {
  async render() {
    const user = api.getUser();
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('settings', 19)} Settings &amp; Preferences</h2>
          <p class="section-subtitle">Manage alert delivery channels, quiet hours, appearance, and account security posture.</p>
        </div>
      </div>

      <div class="surface-card" style="margin-bottom:20px;">
        <div class="surface-card-header">
          <h3 class="surface-card-title">${icon('activity', 16)} Notification Provider Status</h3>
        </div>
        <div id="settings-channels-grid" class="channels-status-grid">
          <div style="color:var(--text-muted); font-size:13px;">Checking configured channels...</div>
        </div>
      </div>

      <div class="dashboard-two-col" style="margin-top:0;">
        <div class="surface-card">
          <div class="surface-card-header">
            <h3 class="surface-card-title">${icon('bell', 16)} Alert Channels &amp; Quiet Hours</h3>
          </div>
          <form id="settings-pref-form">
            <div style="display:flex; flex-direction:column; gap:12px; margin-bottom:20px; font-size:13.5px;">
              <label style="display:flex; align-items:center; gap:10px;"><input type="checkbox" id="sp-in-app" checked disabled /> In-App Notification Center (always enabled)</label>
              <label style="display:flex; align-items:center; gap:10px;"><input type="checkbox" id="sp-email" /> Email Notifications</label>
              <label style="display:flex; align-items:center; gap:10px;"><input type="checkbox" id="sp-push" /> Browser Push Notifications</label>
              <label style="display:flex; align-items:center; gap:10px;"><input type="checkbox" id="sp-whatsapp" /> WhatsApp Alerts</label>
              <label style="display:flex; align-items:center; gap:10px;"><input type="checkbox" id="sp-sms" /> SMS Alerts</label>
            </div>

            <div class="form-row">
              <div class="form-group">
                <label class="form-label" for="sp-quiet-start">Quiet Hours Start</label>
                <input type="time" id="sp-quiet-start" class="form-control" />
              </div>
              <div class="form-group">
                <label class="form-label" for="sp-quiet-end">Quiet Hours End</label>
                <input type="time" id="sp-quiet-end" class="form-control" />
              </div>
            </div>
            <span class="form-hint" style="margin-bottom:16px;">Critical overdue alerts bypass quiet hours for safety.</span>

            <button type="submit" id="btn-save-settings-pref" class="btn btn-primary btn-sm">Save Notification Preferences</button>
          </form>
        </div>

        <div style="display:flex; flex-direction:column; gap:20px;">
          <div class="surface-card">
            <div class="surface-card-header">
              <h3 class="surface-card-title">${icon(isDark ? 'moon' : 'sun', 16)} Appearance</h3>
            </div>
            <p style="font-size:13px; color:var(--text-secondary); margin-bottom:14px;">Switch between light and dark clinical themes.</p>
            <button type="button" id="btn-settings-theme" class="btn btn-secondary btn-sm">${isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</button>
          </div>

          <div class="surface-card">
            <div class="surface-card-header">
              <h3 class="surface-card-title">${icon('lock', 16)} Security Summary</h3>
            </div>
            <div style="display:grid; gap:8px; font-size:13px; color:var(--text-secondary);">
              <div><strong>Account Role:</strong> <span class="meta-chip" style="text-transform:capitalize;">${escapeHtml(user?.role || 'patient')}</span> (server-managed)</div>
              <div><strong>Status:</strong> <span class="status-badge status-active">${user?.is_active === false ? 'inactive' : 'active'}</span></div>
              <div><strong>Prescriptions:</strong> Private storage, 5-min signed URLs</div>
            </div>
            <a href="#profile" class="btn btn-outline btn-sm" style="margin-top:14px;">Manage Profile &amp; Timezone</a>
          </div>
        </div>
      </div>
    `;
  },

  async init() {
    const themeBtn = document.getElementById('btn-settings-theme');
    themeBtn?.addEventListener('click', () => {
      window.app.toggleTheme();
      const darkNow = document.documentElement.getAttribute('data-theme') === 'dark';
      themeBtn.textContent = darkNow ? 'Switch to Light Mode' : 'Switch to Dark Mode';
    });

    document.getElementById('settings-pref-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const saveBtn = document.getElementById('btn-save-settings-pref');
      if (saveBtn) saveBtn.disabled = true;
      try {
        await api.put('/notifications/preferences', {
          in_app_enabled: true,
          email_enabled: document.getElementById('sp-email').checked,
          push_enabled: document.getElementById('sp-push').checked,
          whatsapp_enabled: document.getElementById('sp-whatsapp').checked,
          sms_enabled: document.getElementById('sp-sms').checked,
          quiet_hours_start: document.getElementById('sp-quiet-start').value || null,
          quiet_hours_end: document.getElementById('sp-quiet-end').value || null,
        });
        window.app.showToast('Preferences saved.', 'success');
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    });

    await Promise.all([this.loadChannels(), this.loadPreferences()]);
  },

  async loadChannels() {
    const slot = document.getElementById('settings-channels-grid');
    if (!slot) return;
    try {
      const res = await api.get('/notifications/status');
      const channels = res.channels || {};
      slot.innerHTML = Object.entries(channels).map(([name, info]) => {
        const isLive = info.mode === 'LIVE';
        return `
          <div style="padding:12px; border:1px solid var(--border-color); border-radius:var(--radius-md); background:var(--bg-surface-alt);">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
              <strong style="font-size:12.5px; text-transform:uppercase;">${escapeHtml(name)}</strong>
              <span class="meta-chip ${isLive ? 'chip-success' : 'chip-warning'}" style="font-size:10px;">${escapeHtml(info.mode)}</span>
            </div>
            <div style="font-size:11.5px; color:var(--text-muted); margin-top:4px;">${isLive ? 'Live external credentials configured' : 'Simulation fallback (no credentials)'}</div>
          </div>
        `;
      }).join('');
    } catch (err) {
      slot.innerHTML = `<div style="color:var(--status-missed-text); font-size:13px;">Unable to check provider status: ${escapeHtml(err.message)}</div>`;
    }
  },

  async loadPreferences() {
    try {
      const res = await api.get('/notifications/preferences');
      const p = res.preferences || {};
      document.getElementById('sp-email').checked = p.email_enabled ?? true;
      document.getElementById('sp-push').checked = p.push_enabled ?? true;
      document.getElementById('sp-whatsapp').checked = p.whatsapp_enabled ?? false;
      document.getElementById('sp-sms').checked = p.sms_enabled ?? false;
      document.getElementById('sp-quiet-start').value = p.quiet_hours_start ? p.quiet_hours_start.slice(0, 5) : '';
      document.getElementById('sp-quiet-end').value = p.quiet_hours_end ? p.quiet_hours_end.slice(0, 5) : '';
    } catch (err) {
      window.app.showToast(err.message, 'error');
    }
  },
};

