import { api } from '../api.js';
import { escapeHtml, formatDateTimeShort, icon, openPromptModal, renderErrorState } from '../utils.js';

export const adminPage = {
  search: '',
  roleFilter: '',

  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('lock', 19)} Admin Console</h2>
          <p class="section-subtitle">Manage account roles and active status via audited server-side RPCs. Patient clinical records are not exposed here.</p>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-label">Total Accounts</div>
          <div class="stat-value" id="adm-total">—</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Active Accounts</div>
          <div class="stat-value" id="adm-active">—</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Deactivated</div>
          <div class="stat-value" id="adm-inactive">—</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Caretaker Links</div>
          <div class="stat-value" id="adm-links">—</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Audit Events</div>
          <div class="stat-value" id="adm-audits">—</div>
        </div>
      </div>

      <div class="surface-card" style="margin-bottom:22px;">
        <div class="surface-card-header">
          <h3 class="surface-card-title">User Directory</h3>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <select id="adm-role-filter" class="form-select" style="width:140px;">
              <option value="">All roles</option>
              <option value="patient">Patient</option>
              <option value="caretaker">Caretaker</option>
              <option value="admin">Admin</option>
            </select>
            <input type="text" id="adm-search" class="form-control" style="width:210px;" placeholder="Search email or name..." />
          </div>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Status</th>
                <th>Timezone</th>
                <th>Created</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody id="adm-users-body">
              <tr><td colspan="6" style="text-align:center; padding:28px; color:var(--text-muted);">Loading accounts...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="surface-card">
        <div class="surface-card-header">
          <h3 class="surface-card-title">Recent Audit Log</h3>
        </div>
        <div class="table-responsive">
          <table class="data-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Action</th>
                <th>Entity</th>
                <th>Actor ID</th>
                <th>Changes</th>
              </tr>
            </thead>
            <tbody id="adm-audit-body">
              <tr><td colspan="5" style="text-align:center; padding:28px; color:var(--text-muted);">Loading audit log...</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    `;
  },

  async init() {
    document.getElementById('adm-role-filter')?.addEventListener('change', e => {
      this.roleFilter = e.target.value;
      this.loadUsers();
    });

    let timer;
    document.getElementById('adm-search')?.addEventListener('input', e => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.search = e.target.value.trim();
        this.loadUsers();
      }, 220);
    });

    await Promise.all([this.loadOverview(), this.loadUsers(), this.loadAuditLogs()]);
  },

  async loadOverview() {
    try {
      const res = await api.get('/admin/overview');
      const o = res.overview || {};
      document.getElementById('adm-total').textContent = o.totalUsers ?? 0;
      document.getElementById('adm-active').textContent = o.activeUsers ?? 0;
      document.getElementById('adm-inactive').textContent = o.inactiveUsers ?? 0;
      document.getElementById('adm-links').textContent = o.acceptedCaretakerLinks ?? 0;
      document.getElementById('adm-audits').textContent = o.totalAuditEvents ?? 0;
    } catch {
      // Non-blocking
    }
  },

  async loadUsers() {
    const tbody = document.getElementById('adm-users-body');
    if (!tbody) return;
    try {
      const res = await api.get('/admin/users', { search: this.search, role: this.roleFilter });
      const users = res.users || [];
      if (users.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding:24px; color:var(--text-muted);">No matching accounts.</td></tr>`;
        return;
      }

      tbody.innerHTML = users.map(u => `
        <tr>
          <td>
            <strong>${escapeHtml(u.full_name || '—')}</strong>
            <div style="font-size:12px; color:var(--text-muted);">${escapeHtml(u.email)}</div>
          </td>
          <td><span class="meta-chip" style="text-transform:capitalize;">${escapeHtml(u.role)}</span></td>
          <td><span class="status-badge ${u.is_active ? 'status-active' : 'status-inactive'}">${u.is_active ? 'active' : 'inactive'}</span></td>
          <td>${escapeHtml(u.timezone || '—')}</td>
          <td>${escapeHtml(formatDateTimeShort(u.created_at))}</td>
          <td style="text-align:right; white-space:nowrap;">
            <button type="button" class="btn btn-outline btn-sm btn-adm-role" data-id="${escapeHtml(u.id)}" data-role="${escapeHtml(u.role)}">Role</button>
            <button type="button" class="btn ${u.is_active ? 'btn-danger' : 'btn-success'} btn-sm btn-adm-toggle" data-id="${escapeHtml(u.id)}" data-active="${u.is_active ? '1' : '0'}">${u.is_active ? 'Deactivate' : 'Activate'}</button>
          </td>
        </tr>
      `).join('');

      tbody.querySelectorAll('.btn-adm-role').forEach(btn => {
        btn.addEventListener('click', async e => {
          const id = e.currentTarget.getAttribute('data-id');
          const curRole = e.currentTarget.getAttribute('data-role');
          const resPrompt = await openPromptModal({
            title: 'Update Account Role',
            message: 'Role updates execute atomically on the server and write to audit_logs.',
            selectLabel: 'New Role',
            selectOptions: [
              { value: 'patient', label: 'Patient', selected: curRole === 'patient' },
              { value: 'caretaker', label: 'Caretaker', selected: curRole === 'caretaker' },
              { value: 'admin', label: 'Admin', selected: curRole === 'admin' },
            ],
            label: 'Audit reason',
            placeholder: 'Reason for role change',
            confirmLabel: 'Apply Role',
          });
          if (!resPrompt) return;
          try {
            await api.patch(`/admin/users/${id}`, { role: resPrompt.selected, reason: resPrompt.value });
            window.app.showToast('Account role updated.', 'success');
            await Promise.all([this.loadUsers(), this.loadAuditLogs(), this.loadOverview()]);
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });

      tbody.querySelectorAll('.btn-adm-toggle').forEach(btn => {
        btn.addEventListener('click', async e => {
          const id = e.currentTarget.getAttribute('data-id');
          const isActive = e.currentTarget.getAttribute('data-active') === '1';
          const resPrompt = await openPromptModal({
            title: isActive ? 'Deactivate Account' : 'Reactivate Account',
            message: isActive ? 'The user will immediately lose API and direct database access.' : 'Restores account access.',
            label: 'Audit reason',
            placeholder: 'Reason for status change',
            confirmLabel: isActive ? 'Deactivate' : 'Reactivate',
            danger: isActive,
          });
          if (!resPrompt) return;
          try {
            await api.patch(`/admin/users/${id}`, { isActive: !isActive, reason: resPrompt.value });
            window.app.showToast(`Account ${isActive ? 'deactivated' : 'reactivated'}.`, 'success');
            await Promise.all([this.loadUsers(), this.loadAuditLogs(), this.loadOverview()]);
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6">${renderErrorState({ title: 'Unable to load accounts', message: err.message })}</td></tr>`;
    }
  },

  async loadAuditLogs() {
    const tbody = document.getElementById('adm-audit-body');
    if (!tbody) return;
    try {
      const res = await api.get('/admin/audit-logs', { limit: 30 });
      const rows = res.auditLogs || [];
      if (rows.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding:24px; color:var(--text-muted);">No audit events recorded yet.</td></tr>`;
        return;
      }
      tbody.innerHTML = rows.map(r => `
        <tr>
          <td>${escapeHtml(formatDateTimeShort(r.created_at))}</td>
          <td><strong>${escapeHtml(r.action)}</strong></td>
          <td>${escapeHtml(r.entity_type)}</td>
          <td><code style="font-size:11px;">${escapeHtml(r.user_id || 'system')}</code></td>
          <td><code style="font-size:11px; color:var(--text-secondary);">${escapeHtml(JSON.stringify(r.new_values || {}))}</code></td>
        </tr>
      `).join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5">${renderErrorState({ title: 'Unable to load audit logs', message: err.message })}</td></tr>`;
    }
  },
};

