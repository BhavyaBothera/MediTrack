import { api } from '../api.js';
import {
  escapeHtml,
  icon,
  openPromptModal,
  renderEmptyState,
  renderErrorState,
  todayLocalIso,
} from '../utils.js';

export const prescriptionsPage = {
  async render() {
    const user = api.getUser();
    const isOwnerView = !user || api.getActivePatientId() === user.id;

    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('fileText', 19)} Prescriptions</h2>
          <p class="section-subtitle">Private encrypted storage with short-lived (5-minute) signed links and patient-only uploads.</p>
        </div>
        ${isOwnerView ? `<button type="button" id="btn-open-upload-pres" class="btn btn-primary">${icon('upload', 15)} Upload Prescription</button>` : ''}
      </div>

      <div class="notice-banner notice-warning">
        ${icon('alert', 16)}
        <div><strong>Advisory Review Only:</strong> Medication text extraction inspects only notes you provide and never auto-creates or alters prescriptions or active medicines.</div>
      </div>

      <div class="medicines-grid" id="prescriptions-list-slot">
        <div class="skeleton-dose-card skeleton-shimmer" style="height:180px;"></div>
        <div class="skeleton-dose-card skeleton-shimmer" style="height:180px;"></div>
      </div>

      <div class="modal-backdrop" id="pres-modal">
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <h3>Upload Prescription Document</h3>
            <button type="button" class="btn-icon" id="btn-close-pres-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="pres-form">
            <div class="modal-body">
              <div class="form-group">
                <label class="form-label" for="form-pres-file">Document (PDF, JPEG, PNG, WebP — max 10 MB) *</label>
                <input type="file" id="form-pres-file" class="form-control" accept="application/pdf,image/jpeg,image/png,image/webp" required />
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-pres-doctor">Prescribing Doctor</label>
                  <input type="text" id="form-pres-doctor" class="form-control" placeholder="Optional" />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-pres-date">Prescription Date *</label>
                  <input type="date" id="form-pres-date" class="form-control" value="${todayLocalIso()}" required />
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-pres-valid">Valid Until (Optional)</label>
                  <input type="date" id="form-pres-valid" class="form-control" />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-pres-diag">Diagnosis / Reason</label>
                  <input type="text" id="form-pres-diag" class="form-control" placeholder="Optional" />
                </div>
              </div>

              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="form-pres-notes">Notes (Optional advisory text parsing)</label>
                <textarea id="form-pres-notes" class="form-control" rows="3" placeholder="Paste prescription notes if you want advisory name/dosage suggestions to review manually."></textarea>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-pres">Cancel</button>
              <button type="submit" class="btn btn-primary" id="btn-submit-pres">Upload Securely</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    const modal = document.getElementById('pres-modal');
    const form = document.getElementById('pres-form');
    const closeModal = () => modal?.classList.remove('active');

    document.getElementById('btn-open-upload-pres')?.addEventListener('click', () => {
      form?.reset();
      document.getElementById('form-pres-date').value = todayLocalIso();
      modal?.classList.add('active');
    });
    document.getElementById('btn-close-pres-modal')?.addEventListener('click', closeModal);
    document.getElementById('btn-cancel-pres')?.addEventListener('click', closeModal);
    modal?.addEventListener('click', e => {
      if (e.target === modal) closeModal();
    });

    form?.addEventListener('submit', async e => {
      e.preventDefault();
      const file = document.getElementById('form-pres-file').files[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) {
        window.app.showToast('File exceeds the 10 MB size limit.', 'error');
        return;
      }

      const btn = document.getElementById('btn-submit-pres');
      if (btn) btn.disabled = true;

      const formData = new FormData();
      formData.append('prescriptionFile', file);
      formData.append('doctorName', document.getElementById('form-pres-doctor').value.trim());
      formData.append('prescriptionDate', document.getElementById('form-pres-date').value);
      const validUntil = document.getElementById('form-pres-valid').value;
      if (validUntil) formData.append('validUntil', validUntil);
      formData.append('diagnosis', document.getElementById('form-pres-diag').value.trim());
      formData.append('notes', document.getElementById('form-pres-notes').value.trim());

      try {
        await api.upload('/prescriptions/upload', formData);
        window.app.showToast('Prescription uploaded to private storage.', 'success');
        closeModal();
        await this.loadPrescriptions();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    await this.loadPrescriptions();
  },

  async loadPrescriptions() {
    const slot = document.getElementById('prescriptions-list-slot');
    const patientId = api.getActivePatientId();
    const user = api.getUser();
    const isOwner = user && patientId === user.id;
    if (!slot) return;

    if (!patientId) {
      slot.innerHTML = renderEmptyState({
        iconName: 'users',
        title: 'No Patient Selected',
        description: 'Select an authorized patient under Patients to view prescriptions.',
      });
      return;
    }

    try {
      const res = await api.get('/prescriptions', { patientId });
      const prescriptions = res.prescriptions || [];

      if (prescriptions.length === 0) {
        slot.innerHTML = renderEmptyState({
          iconName: 'fileText',
          title: 'No Prescriptions Uploaded',
          description: 'Store prescription PDFs or images privately and link them to your medications.',
          actionsHtml: isOwner ? '<button type="button" id="btn-empty-upload-pres" class="btn btn-primary btn-sm">Upload Prescription</button>' : '',
        });
        document.getElementById('btn-empty-upload-pres')?.addEventListener('click', () => {
          document.getElementById('btn-open-upload-pres')?.click();
        });
        return;
      }

      slot.innerHTML = prescriptions.map(p => {
        const isRevoked = p.status === 'revoked';
        const suggestions = Array.isArray(p.ocr_data) ? p.ocr_data : [];
        return `
          <div class="med-card" style="${isRevoked ? 'opacity:0.72;' : ''}">
            <div>
              <div class="med-card-header">
                <div class="med-icon">${icon('fileText', 18)}</div>
                <span class="status-badge status-${escapeHtml(p.status)}">${escapeHtml(p.status)}</span>
              </div>

              <div class="med-details" style="margin-top:12px;">
                <h3>${escapeHtml(p.doctor_name ? `Dr. ${p.doctor_name}` : 'Prescription Document')}</h3>
                <p style="font-size:12px; color:var(--text-muted);">${escapeHtml(p.prescription_date)} • ${escapeHtml(p.file_name || 'document')}</p>
                ${p.valid_until ? `<p style="font-size:12px; color:var(--text-muted);">Valid until: ${escapeHtml(p.valid_until)}</p>` : ''}
                ${p.diagnosis ? `<p style="margin-top:6px;"><strong>Diagnosis:</strong> ${escapeHtml(p.diagnosis)}</p>` : ''}
                ${p.notes ? `<p style="font-size:12.5px; color:var(--text-secondary); margin-top:6px;">${escapeHtml(p.notes)}</p>` : ''}
                ${isRevoked && p.revoked_reason ? `<p style="font-size:12px; color:var(--status-missed-text); margin-top:6px;">Revoked: ${escapeHtml(p.revoked_reason)}</p>` : ''}

                ${suggestions.length > 0 ? `
                  <div style="margin-top:12px; padding:10px 12px; background:var(--bg-surface-alt); border-radius:var(--radius-md); font-size:12px; border:1px solid var(--border-color);">
                    <strong style="color:var(--primary-600);">Unverified Suggestions (from notes):</strong>
                    <ul style="padding-left:18px; margin-top:4px;">
                      ${suggestions.map(s => `<li>${escapeHtml(s.name)} ${escapeHtml(s.dosage)}</li>`).join('')}
                    </ul>
                  </div>
                ` : ''}
              </div>
            </div>

            <div style="display:flex; gap:8px; margin-top:8px;">
              ${!isRevoked ? `
                <button type="button" class="btn btn-primary btn-sm btn-view-pres" style="flex:1;" data-id="${escapeHtml(p.id)}">${icon('lock', 14)} View Signed Link</button>
                ${isOwner ? `<button type="button" class="btn btn-danger btn-sm btn-revoke-pres" data-id="${escapeHtml(p.id)}">Revoke</button>` : ''}
              ` : '<span style="font-size:12px; color:var(--text-muted);">Document access revoked &amp; removed.</span>'}
            </div>
          </div>
        `;
      }).join('');

      slot.querySelectorAll('.btn-view-pres').forEach(btn => {
        btn.addEventListener('click', async e => {
          const id = e.currentTarget.getAttribute('data-id');
          try {
            const res = await api.get(`/prescriptions/${id}/view-url`);
            if (res.signedUrl) {
              window.open(res.signedUrl, '_blank', 'noopener,noreferrer');
            }
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });

      slot.querySelectorAll('.btn-revoke-pres').forEach(btn => {
        btn.addEventListener('click', async e => {
          const id = e.currentTarget.getAttribute('data-id');
          const resPrompt = await openPromptModal({
            title: 'Revoke Prescription Access',
            message: 'This revokes access and removes the private file from storage while keeping the audit record.',
            label: 'Reason for revocation',
            placeholder: 'e.g. Superseded by updated prescription',
            confirmLabel: 'Revoke Document',
            danger: true,
          });
          if (!resPrompt) return;
          try {
            await api.post(`/prescriptions/${id}/revoke`, { reason: resPrompt.value });
            window.app.showToast('Prescription revoked and file removed.', 'success');
            await this.loadPrescriptions();
          } catch (err) {
            window.app.showToast(err.message, 'error');
          }
        });
      });
    } catch (err) {
      slot.innerHTML = renderErrorState({
        title: 'Unable to load prescriptions',
        message: err.message,
        retryId: 'btn-retry-pres',
      });
      document.getElementById('btn-retry-pres')?.addEventListener('click', () => this.loadPrescriptions());
    }
  },
};
