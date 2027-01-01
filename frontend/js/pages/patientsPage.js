import { api } from '../api.js';
import { escapeHtml, formatDateShort, icon, renderEmptyState, renderErrorState } from '../utils.js';

export const patientsPage = {
  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('users', 19)} Authorized Patients</h2>
          <p class="section-subtitle">Manage patients who have granted you explicit caretaker consent.</p>
        </div>
        <button type="button" id="btn-patients-accept" class="btn btn-primary btn-sm">${icon('key', 14)} Accept Invite Token</button>
      </div>

      <div id="pending-patient-invites-slot" style="margin-bottom:20px;"></div>

      <div class="medicines-grid" id="patients-list-slot">
        <div class="skeleton-dose-card skeleton-shimmer" style="height:170px;"></div>
      </div>

      <div class="modal-backdrop" id="patients-accept-modal" role="dialog" aria-modal="true" aria-labelledby="pt-accept-modal-title">
        <div class="modal-content" style="max-width:440px;">
          <div class="modal-header">
            <h3 id="pt-accept-modal-title">Accept Patient Invitation</h3>
            <button type="button" class="btn-icon" id="btn-close-pt-accept" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="patients-accept-form">
            <div class="modal-body">
              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="pt-accept-token">Invitation Token *</label>
                <input type="text" id="pt-accept-token" class="form-control" placeholder="Paste token shared by patient" required />
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-pt-accept">Cancel</button>
              <button type="submit" class="btn btn-primary">Accept &amp; Link</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    const modal = document.getElementById('patients-accept-modal');
    document.getElementById('btn-patients-accept')?.addEventListener('click', () => {
      document.getElementById('patients-accept-form')?.reset();
      modal?.classList.add('active');
    });
    document.getElementById('btn-close-pt-accept')?.addEventListener('click', () => modal?.classList.remove('active'));
    document.getElementById('btn-cancel-pt-accept')?.addEventListener('click', () => modal?.classList.remove('active'));
    modal?.addEventListener('click', e => {
      if (e.target === modal) modal.classList.remove('active');
    });

    document.getElementById('patients-accept-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await api.post('/caretakers/accept', { inviteToken: document.getElementById('pt-accept-token').value.trim() });
        window.app.showToast('Patient linked successfully.', 'success');
        modal?.classList.remove('active');
        await this.loadData();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    await this.loadData();
  },

  async loadData() {
    const slot = document.getElementById('patients-list-slot');
    const pendingSlot = document.getElementById('pending-patient-invites-slot');
    if (!slot) return;

    try {
      const [patientsRes, pendingRes] = await Promise.all([
        api.get('/caretakers/my-patients'),
        api.get('/caretakers/pending-invitations').catch(() => ({ invitations: [] })),
      ]);

      const pending = pendingRes.invitations || [];
      if (pendingSlot) {
        pendingSlot.innerHTML = pending.length > 0
          ? `
            <div class="notice-banner notice-info">
              ${icon('info', 16)}
              <div>
                <strong>${pending.length} pending invitation(s) for your email.</strong>
                Ask the patient to share their single-use invitation token to confirm consent and link access.
              </div>
            </div>
          `
          : '';
      }

      const patients = patientsRes.patients || [];
      const activeId = api.getActivePatientId();

      if (patients.length === 0) {
        slot.innerHTML = renderEmptyState({
          iconName: 'users',
          title: 'No Linked Patients Yet',
          description: 'Once a patient invites your email and you accept their invitation token, their authorized care workspace appears here.',
        });
        return;
      }

      slot.innerHTML = patients.map(rel => {
        const pt = rel.patient || {};
        const perms = Array.isArray(rel.caretaker_permissions) ? (rel.caretaker_permissions[0] || {}) : (rel.caretaker_permissions || {});
        const isCurrent = pt.id && pt.id === activeId;

        return `
          <div class="med-card" style="${isCurrent ? 'border-color:var(--primary-600);' : ''}">
            <div>
              <div class="med-card-header">
                <div class="med-icon">${icon('user', 18)}</div>
                <span class="status-badge status-accepted">${isCurrent ? 'Active View' : 'Authorized'}</span>
              </div>
              <div class="med-details" style="margin-top:12px;">
                <h3>${escapeHtml(pt.full_name || 'Patient')}</h3>
                <p style="font-size:12.5px; color:var(--primary-600); font-weight:600;">${escapeHtml(rel.relationship_type || 'family')}</p>
                <p style="font-size:12px; color:var(--text-muted); margin-top:4px;">${escapeHtml(pt.email || '')}</p>
                ${pt.timezone ? `<p style="font-size:12px; color:var(--text-muted);">Timezone: ${escapeHtml(pt.timezone)}</p>` : ''}
                <p style="font-size:12px; color:var(--text-muted);">Linked: ${escapeHtml(formatDateShort(rel.responded_at || rel.invited_at))}</p>

                <div style="margin-top:10px; display:flex; gap:5px; flex-wrap:wrap;">
                  <span class="meta-chip">${escapeHtml(String(perms.permission_level || 'read_only').replace('_', ' '))}</span>
                  ${perms.can_confirm_doses ? '<span class="meta-chip chip-success">Confirm doses</span>' : ''}
                  ${perms.can_edit_medicines ? '<span class="meta-chip chip-warning">Edit meds</span>' : ''}
                </div>
              </div>
            </div>

            <button type="button" class="btn ${isCurrent ? 'btn-secondary' : 'btn-primary'} btn-sm btn-select-patient" data-id="${escapeHtml(pt.id)}">
              ${isCurrent ? 'Open Dashboard' : 'Monitor Patient'}
            </button>
          </div>
        `;
      }).join('');

      slot.querySelectorAll('.btn-select-patient').forEach(btn => {
        btn.addEventListener('click', e => {
          const id = e.currentTarget.getAttribute('data-id');
          api.setActivePatientId(id);
          window.app.showToast('Active patient updated.', 'info');
          window.location.hash = '#dashboard';
        });
      });
    } catch (err) {
      slot.innerHTML = renderErrorState({
        title: 'Unable to load authorized patients',
        message: err.message,
        retryId: 'btn-retry-patients',
      });
      document.getElementById('btn-retry-patients')?.addEventListener('click', () => this.loadData());
    }
  },
};

