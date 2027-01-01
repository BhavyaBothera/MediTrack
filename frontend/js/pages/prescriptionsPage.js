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
  doctorsCache: [],
  prescriptionsCache: [],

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

      <div class="modal-backdrop" id="pres-modal" role="dialog" aria-modal="true" aria-labelledby="pres-modal-title">
        <div class="modal-content" style="max-width:580px;">
          <div class="modal-header">
            <h3 id="pres-modal-title">Upload Prescription Document</h3>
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
                  <label class="form-label" for="form-pres-doctor-id">Directory Doctor (Optional)</label>
                  <select id="form-pres-doctor-id" class="form-select">
                    <option value="">Not linked</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-pres-doctor">Prescribing Doctor Name</label>
                  <input type="text" id="form-pres-doctor" class="form-control" placeholder="Optional override" />
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-pres-date">Prescription Date *</label>
                  <input type="date" id="form-pres-date" class="form-control" value="${todayLocalIso()}" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-pres-valid">Valid Until (Optional)</label>
                  <input type="date" id="form-pres-valid" class="form-control" />
                </div>
              </div>

              <div class="form-group">
                <label class="form-label" for="form-pres-diag">Diagnosis / Reason</label>
                <input type="text" id="form-pres-diag" class="form-control" placeholder="Optional" />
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

      <div class="modal-backdrop" id="pres-edit-modal" role="dialog" aria-modal="true" aria-labelledby="pres-edit-modal-title">
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <h3 id="pres-edit-modal-title">Edit Prescription Metadata</h3>
            <button type="button" class="btn-icon" id="btn-close-pres-edit" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="pres-edit-form">
            <div class="modal-body">
              <input type="hidden" id="edit-pres-id" />
              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="edit-pres-doctor-id">Directory Doctor (Optional)</label>
                  <select id="edit-pres-doctor-id" class="form-select">
                    <option value="">Not linked</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="edit-pres-doctor">Prescribing Doctor Name</label>
                  <input type="text" id="edit-pres-doctor" class="form-control" placeholder="Optional override" />
                </div>
              </div>
              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="edit-pres-date">Prescription Date *</label>
                  <input type="date" id="edit-pres-date" class="form-control" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="edit-pres-valid">Valid Until (Optional)</label>
                  <input type="date" id="edit-pres-valid" class="form-control" />
                </div>
              </div>
              <div class="form-group">
                <label class="form-label" for="edit-pres-diag">Diagnosis / Reason</label>
                <input type="text" id="edit-pres-diag" class="form-control" placeholder="Optional" />
              </div>
              <div class="form-group">
                <label class="form-label" for="edit-pres-notes">Notes</label>
                <textarea id="edit-pres-notes" class="form-control" rows="2" placeholder="Optional notes"></textarea>
              </div>
              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="edit-pres-summary">Revision Summary</label>
                <input type="text" id="edit-pres-summary" class="form-control" placeholder="e.g. Linked prescribing doctor" maxlength="240" />
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-pres-edit">Cancel</button>
              <button type="submit" class="btn btn-primary" id="btn-submit-pres-edit">Save Changes</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    const modal = document.getElementById('pres-modal');
    const editModal = document.getElementById('pres-edit-modal');
    const form = document.getElementById('pres-form');
    const editForm = document.getElementById('pres-edit-form');
    const closeModal = () => modal?.classList.remove('active');
    const closeEditModal = () => editModal?.classList.remove('active');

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

    document.getElementById('btn-close-pres-edit')?.addEventListener('click', closeEditModal);
    document.getElementById('btn-cancel-pres-edit')?.addEventListener('click', closeEditModal);
    editModal?.addEventListener('click', e => {
      if (e.target === editModal) closeEditModal();
    });

    const wireDoctorAutoFill = (selectId, inputId) => {
      document.getElementById(selectId)?.addEventListener('change', e => {
        const selected = this.doctorsCache.find(d => d.id === e.currentTarget.value);
        const nameInput = document.getElementById(inputId);
        if (selected && nameInput && !nameInput.value.trim()) {
          nameInput.value = selected.name;
        }
      });
    };
    wireDoctorAutoFill('form-pres-doctor-id', 'form-pres-doctor');
    wireDoctorAutoFill('edit-pres-doctor-id', 'edit-pres-doctor');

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
      const doctorId = document.getElementById('form-pres-doctor-id').value;
      if (doctorId) formData.append('doctorId', doctorId);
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

    editForm?.addEventListener('submit', async e => {
      e.preventDefault();
      const id = document.getElementById('edit-pres-id').value;
      const btn = document.getElementById('btn-submit-pres-edit');
      if (btn) btn.disabled = true;

      const payload = {
        doctor_id: document.getElementById('edit-pres-doctor-id').value || null,
        doctor_name: document.getElementById('edit-pres-doctor').value.trim() || null,
        prescription_date: document.getElementById('edit-pres-date').value,
        valid_until: document.getElementById('edit-pres-valid').value || null,
        diagnosis: document.getElementById('edit-pres-diag').value.trim() || null,
        notes: document.getElementById('edit-pres-notes').value.trim() || null,
      };
      const summary = document.getElementById('edit-pres-summary').value.trim();
      if (summary.length >= 2) payload.change_summary = summary;

      try {
        await api.put(`/prescriptions/${id}`, payload);
        window.app.showToast('Prescription updated and revision logged.', 'success');
        closeEditModal();
        await this.loadPrescriptions();
      } catch (err) {
        window.app.showToast(err.message, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    await Promise.all([this.loadDoctorsDropdown(), this.loadPrescriptions()]);
  },

  async loadDoctorsDropdown() {
    const patientId = api.getActivePatientId();
    if (!patientId) return;
    try {
      const res = await api.get('/doctors', { patientId });
      const doctors = res.doctors || [];
      this.doctorsCache = doctors;
      const options = `<option value="">Not linked</option>${doctors.map(d =>
        `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}${d.specialization ? ` (${escapeHtml(d.specialization)})` : ''}</option>`
      ).join('')}`;
      const uploadSel = document.getElementById('form-pres-doctor-id');
      const editSel = document.getElementById('edit-pres-doctor-id');
      if (uploadSel) uploadSel.innerHTML = options;
      if (editSel) editSel.innerHTML = options;
    } catch {
      // Non-blocking
    }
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
      this.prescriptionsCache = prescriptions;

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
        const doc = p.doctors || null;
        const displayDoctor = doc?.name || p.doctor_name || '';
        const docMeta = doc ? [doc.specialization, doc.clinic_hospital, doc.phone].filter(Boolean).join(' • ') : '';
        const revisions = Array.isArray(p.prescription_revisions)
          ? [...p.prescription_revisions].sort((a, b) => (b.revision_number || 0) - (a.revision_number || 0))
          : [];
        return `
          <div class="med-card" style="${isRevoked ? 'opacity:0.76;' : ''}">
            <div>
              <div class="med-card-header">
                <div class="med-icon">${icon('fileText', 18)}</div>
                <span class="status-badge status-${escapeHtml(p.status)}">${escapeHtml(p.status)}</span>
              </div>

              <div class="med-details" style="margin-top:12px;">
                <h3>${escapeHtml(displayDoctor || 'Prescription Document')}</h3>
                ${docMeta ? `<p style="font-size:12px; color:var(--primary-600); font-weight:500;">${escapeHtml(docMeta)}</p>` : ''}
                <p style="font-size:12px; color:var(--text-muted); margin-top:2px;">${escapeHtml(p.prescription_date)} • ${escapeHtml(p.file_name || 'document')}</p>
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

                ${revisions.length > 0 ? `
                  <details style="margin-top:10px; font-size:12px; color:var(--text-muted);">
                    <summary style="cursor:pointer; font-weight:600;">Revision History (${revisions.length})</summary>
                    <ul style="padding-left:16px; margin-top:6px; display:grid; gap:3px;">
                      ${revisions.slice(0, 5).map(r => `<li>v${escapeHtml(r.revision_number)}: ${escapeHtml(r.change_summary)}</li>`).join('')}
                    </ul>
                  </details>
                ` : ''}
              </div>
            </div>

            <div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap;">
              ${!isRevoked ? `
                <button type="button" class="btn btn-primary btn-sm btn-view-pres" style="flex:1;" data-id="${escapeHtml(p.id)}">${icon('lock', 14)} View</button>
                ${isOwner ? `<button type="button" class="btn btn-outline btn-sm btn-edit-pres" data-id="${escapeHtml(p.id)}">${icon('edit', 14)} Edit</button>` : ''}
                ${isOwner ? `<button type="button" class="btn btn-danger btn-sm btn-revoke-pres" data-id="${escapeHtml(p.id)}">Revoke</button>` : ''}
              ` : '<span style="font-size:12px; color:var(--text-muted);">Document access revoked &amp; removed.</span>'}
            </div>
          </div>
        `;
      }).join('');

      slot.querySelectorAll('.btn-edit-pres').forEach(btn => {
        btn.addEventListener('click', e => {
          const id = e.currentTarget.getAttribute('data-id');
          const pres = this.prescriptionsCache.find(p => p.id === id);
          if (!pres) return;
          document.getElementById('edit-pres-id').value = pres.id;
          document.getElementById('edit-pres-doctor-id').value = pres.doctor_id || '';
          document.getElementById('edit-pres-doctor').value = pres.doctor_name || '';
          document.getElementById('edit-pres-date').value = pres.prescription_date || todayLocalIso();
          document.getElementById('edit-pres-valid').value = pres.valid_until || '';
          document.getElementById('edit-pres-diag').value = pres.diagnosis || '';
          document.getElementById('edit-pres-notes').value = pres.notes || '';
          document.getElementById('edit-pres-summary').value = '';
          document.getElementById('pres-edit-modal')?.classList.add('active');
        });
      });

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
