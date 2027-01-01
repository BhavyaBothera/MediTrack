import { api } from '../api.js';
import {
  escapeHtml,
  icon,
  openConfirmModal,
  renderEmptyState,
  renderErrorState,
} from '../utils.js';

export const caretakersPage = {
  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('shield', 19)} Caretakers &amp; Consent</h2>
          <p class="section-subtitle">Explicitly authorize trusted family members or caretakers and revoke access at any time.</p>
        </div>
        <div class="section-actions">
          <button type="button" id="btn-open-accept-invite" class="btn btn-secondary btn-sm">${icon('key', 14)} Accept Invite Token</button>
          <button type="button" id="btn-open-invite-caretaker" class="btn btn-primary btn-sm">${icon('plus', 14)} Invite Caretaker</button>
        </div>
      </div>

      <div id="pending-invitations-slot"></div>

      <div class="medicines-grid" id="caretakers-list-slot">
        <div class="skeleton-dose-card skeleton-shimmer" style="height:190px;"></div>
      </div>

      <!-- Invite Modal -->
      <div class="modal-backdrop" id="invite-modal" role="dialog" aria-modal="true" aria-labelledby="invite-modal-title">
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <h3 id="invite-modal-title">Invite Caretaker</h3>
            <button type="button" class="btn-icon" id="btn-close-invite-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="invite-form">
            <div class="modal-body">
              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-c-email">Caretaker Email *</label>
                  <input type="email" id="form-c-email" class="form-control" placeholder="caretaker@example.com" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-c-phone">Phone (Optional)</label>
                  <input type="tel" id="form-c-phone" class="form-control" placeholder="+91 ..." />
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-c-relation">Relationship</label>
                  <input type="text" id="form-c-relation" class="form-control" value="Family Member" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-c-level">Permission Level</label>
                  <select id="form-c-level" class="form-select">
                    <option value="primary">Primary Caretaker</option>
                    <option value="secondary">Secondary Caretaker</option>
                    <option value="read_only">Read-Only (View &amp; Alerts only)</option>
                  </select>
                </div>
              </div>

              <div style="background:var(--bg-surface-alt); border:1px solid var(--border-color); padding:14px; border-radius:var(--radius-md);">
                <div class="form-label" style="margin-bottom:10px;">Explicit Permissions</div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:13px;">
                  <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="perm-overdue" checked /> Overdue alerts</label>
                  <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="perm-stock" checked /> Low-stock alerts</label>
                  <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="perm-confirm" checked /> Can confirm doses</label>
                  <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="perm-edit" /> Can edit medicines</label>
                </div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-invite">Cancel</button>
              <button type="submit" class="btn btn-primary">Send Invitation</button>
            </div>
          </form>
        </div>
      </div>

      <!-- Edit Permissions Modal -->
      <div class="modal-backdrop" id="edit-perm-modal" role="dialog" aria-modal="true" aria-labelledby="edit-perm-modal-title">
        <div class="modal-content" style="max-width:480px;">
          <div class="modal-header">
            <h3 id="edit-perm-modal-title">Update Caretaker Permissions</h3>
            <button type="button" class="btn-icon" id="btn-close-perm-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="edit-perm-form">
            <div class="modal-body">
              <input type="hidden" id="edit-perm-rel-id" />
              <div class="form-group">
                <label class="form-label" for="edit-perm-level">Permission Level</label>
                <select id="edit-perm-level" class="form-select">
                  <option value="primary">Primary Caretaker</option>
                  <option value="secondary">Secondary Caretaker</option>
                  <option value="read_only">Read-Only</option>
                </select>
              </div>
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:13px;">
                <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ep-overdue" /> Overdue alerts</label>
                <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ep-stock" /> Low-stock alerts</label>
                <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ep-confirm" /> Can confirm doses</label>
                <label style="display:flex; align-items:center; gap:8px;"><input type="checkbox" id="ep-edit" /> Can edit medicines</label>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-perm">Cancel</button>
              <button type="submit" class="btn btn-primary">Save Permissions</button>
            </div>
          </form>
        </div>
      </div>

      <!-- Accept Token Modal -->
      <div class="modal-backdrop" id="accept-modal" role="dialog" aria-modal="true" aria-labelledby="accept-modal-title">
        <div class="modal-content" style="max-width:440px;">
          <div class="modal-header">
            <h3 id="accept-modal-title">Accept Invitation</h3>
            <button type="button" class="btn-icon" id="btn-close-accept-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="accept-form">
            <div class="modal-body">
              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="accept-token-input">Invitation Token *</label>
                <input type="text" id="accept-token-input" class="form-control" placeholder="Paste token from patient" required />
                <span class="form-hint">Must match the email address registered on your account.</span>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-accept">Cancel</button>
              <button type="submit" class="btn btn-primary">Accept &amp; Link</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    const inviteModal = document.getElementById('invite-modal');
    const acceptModal = document.getElementById('accept-modal');
    const permModal = document.getElementById('edit-perm-modal');

    const syncReadOnlyLock = (levelId, confirmId, editId) => {
      const level = document.getElementById(levelId)?.value;
      const confirmEl = document.getElementById(confirmId);
      const editEl = document.getElementById(editId);
      const lock = level === 'read_only';
      if (confirmEl) {
        if (lock) confirmEl.checked = false;
        confirmEl.disabled = lock;
      }
      if (editEl) {
        if (lock) editEl.checked = false;
        editEl.disabled = lock;
      }
    };

    document.getElementById('form-c-level')?.addEventListener('change', () => syncReadOnlyLock('form-c-level', 'perm-confirm', 'perm-edit'));
    document.getElementById('edit-perm-level')?.addEventListener('change', () => syncReadOnlyLock('edit-perm-level', 'ep-confirm', 'ep-edit'));

    document.getElementById('btn-open-invite-caretaker')?.addEventListener('click', () => {
      document.getElementById('invite-form')?.reset();
      syncReadOnlyLock('form-c-level', 'perm-confirm', 'perm-edit');
      inviteModal?.classList.add('active');
    });
    document.getElementById('btn-open-accept-invite')?.addEventListener('click', () => {
      document.getElementById('accept-form')?.reset();
      acceptModal?.classList.add('active');
    });

    document.getElementById('btn-close-invite-modal')?.addEventListener('click', () => inviteModal?.classList.remove('active'));
    document.getElementById('btn-cancel-invite')?.addEventListener('click', () => inviteModal?.classList.remove('active'));
    document.getElementById('btn-close-accept-modal')?.addEventListener('click', () => acceptModal?.classList.remove('active'));
    document.getElementById('btn-cancel-accept')?.addEventListener('click', () => acceptModal?.classList.remove('active'));
    document.getElementById('btn-close-perm-modal')?.addEventListener('click', () => permModal?.classList.remove('active'));
    document.getElementById('btn-cancel-perm')?.addEventListener('click', () => permModal?.classList.remove('active'));

    [inviteModal, acceptModal, permModal].forEach(m => {
      m?.addEventListener('click', e => {
        if (e.target === m) m.classList.remove('active');
      });
    });

    document.getElementById('invite-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await api.post('/caretakers/invite', {
          inviteEmail: document.getElementById('form-c-email').value.trim(),
          invitePhone: document.getElementById('form-c-phone').value.trim() || null,
          relationshipType: document.getElementById('form-c-relation').value.trim(),
          permissionLevel: document.getElementById('form-c-level').value,
          canReceiveOverdueAlerts: document.getElementById('perm-overdue').checked,
          canReceiveStockAlerts: document.getElementById('perm-stock').checked,
          canConfirmDoses: document.getElementById('perm-confirm').checked,
          canEditMedicines: document.getElementById('perm-edit').checked,
        });
        window.app.showToast('Caretaker invitation created.', 'success');
        inviteModal?.classList.remove('active');
        await this.loadCaretakers();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    document.getElementById('edit-perm-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const id = document.getElementById('edit-perm-rel-id').value;
      const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await api.patch(`/caretakers/${id}/permissions`, {
          permissionLevel: document.getElementById('edit-perm-level').value,
          canReceiveOverdueAlerts: document.getElementById('ep-overdue').checked,
          canReceiveStockAlerts: document.getElementById('ep-stock').checked,
          canConfirmDoses: document.getElementById('ep-confirm').checked,
          canEditMedicines: document.getElementById('ep-edit').checked,
        });
        window.app.showToast('Permissions updated.', 'success');
        permModal?.classList.remove('active');
        await this.loadCaretakers();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    document.getElementById('accept-form')?.addEventListener('submit', async e => {
      e.preventDefault();
      const inviteToken = document.getElementById('accept-token-input').value.trim();
      const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await api.post('/caretakers/accept', { inviteToken });
        window.app.showToast('Invitation accepted. Patient linked.', 'success');
        acceptModal?.classList.remove('active');
        window.location.hash = '#patients';
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    await this.loadCaretakers();
  },

  async loadCaretakers() {
    const slot = document.getElementById('caretakers-list-slot');
    if (!slot) return;

    try {
      const res = await api.get('/caretakers');
      const caretakers = res.caretakers || [];

      if (caretakers.length === 0) {
        slot.innerHTML = renderEmptyState({
          iconName: 'shield',
          title: 'No Caretakers Authorized',
          description: 'Invite a trusted family member or caretaker to receive overdue alerts and help monitor schedules.',
          actionsHtml: '<button type="button" id="btn-empty-invite" class="btn btn-primary btn-sm">Invite Caretaker</button>',
        });
        document.getElementById('btn-empty-invite')?.addEventListener('click', () => {
          document.getElementById('btn-open-invite-caretaker')?.click();
        });
        return;
      }

      slot.innerHTML = caretakers.map(c => {
        const isRevoked = c.status === 'revoked';
        const perms = Array.isArray(c.caretaker_permissions) ? (c.caretaker_permissions[0] || {}) : (c.caretaker_permissions || {});
        const prof = c.caretaker || {};

        return `
          <div class="med-card" style="${isRevoked ? 'opacity:0.7;' : ''}">
            <div>
              <div class="med-card-header">
                <div class="med-icon">${icon('shield', 18)}</div>
                <span class="status-badge status-${escapeHtml(c.status)}">${escapeHtml(c.status)}</span>
              </div>
              <div class="med-details" style="margin-top:12px;">
                <h3>${escapeHtml(prof.full_name || c.invite_email)}</h3>
                <p style="color:var(--primary-600); font-weight:600; font-size:12.5px;">${escapeHtml(c.relationship_type || 'Family')}</p>
                <p style="font-size:12px; color:var(--text-muted); margin-top:4px;">${escapeHtml(c.invite_email)}</p>
                <div style="margin-top:10px; display:flex; gap:5px; flex-wrap:wrap;">
                  <span class="meta-chip">${escapeHtml(String(perms.permission_level || 'primary').replace('_', ' '))}</span>
                  ${perms.can_receive_overdue_alerts ? '<span class="meta-chip chip-info">Overdue</span>' : ''}
                  ${perms.can_receive_stock_alerts ? '<span class="meta-chip chip-info">Stock</span>' : ''}
                  ${perms.can_confirm_doses ? '<span class="meta-chip chip-success">Confirm doses</span>' : ''}
                  ${perms.can_edit_medicines ? '<span class="meta-chip chip-warning">Edit meds</span>' : ''}
                </div>
                ${c.status === 'pending' && c.invite_token ? `
                  <div style="margin-top:10px; padding:8px 10px; background:var(--bg-surface-alt); border:1px solid var(--border-color); border-radius:var(--radius-sm); display:flex; justify-content:space-between; align-items:center; gap:6px;">
                    <code style="font-size:11px; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(c.invite_token)}</code>
                    <button type="button" class="btn btn-outline btn-sm btn-copy-token" data-token="${escapeHtml(c.invite_token)}" aria-label="Copy invite token" style="padding:3px 7px;">${icon('copy', 12)}</button>
                  </div>
                ` : ''}
              </div>
            </div>

            ${!isRevoked ? `
              <div style="display:flex; gap:8px;">
                <button type="button" class="btn btn-outline btn-sm btn-edit-perms" style="flex:1;"
                  data-id="${escapeHtml(c.id)}"
                  data-level="${escapeHtml(perms.permission_level || 'primary')}"
                  data-overdue="${perms.can_receive_overdue_alerts ? '1' : '0'}"
                  data-stock="${perms.can_receive_stock_alerts ? '1' : '0'}"
                  data-confirm="${perms.can_confirm_doses ? '1' : '0'}"
                  data-edit="${perms.can_edit_medicines ? '1' : '0'}">Permissions</button>
                <button type="button" class="btn btn-danger btn-sm btn-revoke-caretaker" data-id="${escapeHtml(c.id)}">Revoke</button>
              </div>
            ` : '<span style="font-size:12px; color:var(--text-muted);">Access revoked</span>'}
          </div>
        `;
      }).join('');

      slot.querySelectorAll('.btn-copy-token').forEach(btn => {
        btn.addEventListener('click', async e => {
          const tok = e.currentTarget.getAttribute('data-token');
          try {
            await navigator.clipboard.writeText(tok);
            window.app.showToast('Invite token copied.', 'success');
          } catch {
            window.app.showToast('Copy unavailable; select token manually.', 'warning');
          }
        });
      });

      slot.querySelectorAll('.btn-edit-perms').forEach(btn => {
        btn.addEventListener('click', e => {
          const el = e.currentTarget;
          document.getElementById('edit-perm-rel-id').value = el.getAttribute('data-id');
          const level = el.getAttribute('data-level');
          document.getElementById('edit-perm-level').value = level;
          document.getElementById('ep-overdue').checked = el.getAttribute('data-overdue') === '1';
          document.getElementById('ep-stock').checked = el.getAttribute('data-stock') === '1';
          const isRo = level === 'read_only';
          document.getElementById('ep-confirm').checked = !isRo && el.getAttribute('data-confirm') === '1';
          document.getElementById('ep-edit').checked = !isRo && el.getAttribute('data-edit') === '1';
          document.getElementById('ep-confirm').disabled = isRo;
          document.getElementById('ep-edit').disabled = isRo;
          document.getElementById('edit-perm-modal')?.classList.add('active');
        });
      });

      slot.querySelectorAll('.btn-revoke-caretaker').forEach(btn => {
        btn.addEventListener('click', async e => {
          const id = e.currentTarget.getAttribute('data-id');
          const ok = await openConfirmModal({
            title: 'Revoke Caretaker Access',
            message: 'This immediately ends access to schedules, prescriptions, inventory, and alerts.',
            confirmLabel: 'Revoke Access',
            danger: true,
          });
          if (!ok) return;
          try {
            await api.post(`/caretakers/${id}/revoke`, {});
            window.app.showToast('Caretaker access revoked.', 'success');
            await this.loadCaretakers();
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      slot.innerHTML = renderErrorState({
        title: 'Unable to load caretakers',
        message: err.message,
        retryId: 'btn-retry-caretakers',
      });
      document.getElementById('btn-retry-caretakers')?.addEventListener('click', () => this.loadCaretakers());
    }
  },
};
