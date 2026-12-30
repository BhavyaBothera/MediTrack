import { api } from '../api.js';
import {
  escapeHtml,
  icon,
  openConfirmModal,
  renderEmptyState,
  renderErrorState,
} from '../utils.js';

export const doctorsPage = {
  searchQuery: '',
  doctorsCache: [],

  isOwnerPatient() {
    const user = api.getUser();
    const activePatientId = api.getActivePatientId();
    return Boolean(user && activePatientId && user.id === activePatientId);
  },

  async render() {
    const canManage = this.isOwnerPatient();
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('stethoscope', 19)} Doctors Directory</h2>
          <p class="section-subtitle">Manage prescribing clinicians, specialties, clinic details, and contact information.</p>
        </div>
        ${canManage ? `<button type="button" id="btn-open-add-doctor" class="btn btn-primary">${icon('plus', 15)} Add Doctor</button>` : ''}
      </div>

      ${!canManage ? `
        <div class="notice-banner notice-info">
          ${icon('info', 16)}
          <div><strong>Read-only view:</strong> Only the patient account owner may add, edit, or remove prescribers in their directory.</div>
        </div>
      ` : ''}

      <div style="display:flex; justify-content:space-between; align-items:center; gap:14px; margin-bottom:18px; flex-wrap:wrap;">
        <div class="search-input-wrap" style="max-width:360px; width:100%;">
          ${icon('search', 15)}
          <input type="text" id="doctor-search-input" class="form-control" placeholder="Search by name, specialty, or clinic..." aria-label="Search doctors" />
        </div>
      </div>

      <div class="medicines-grid" id="doctors-list-slot">
        <div class="skeleton-dose-card skeleton-shimmer" style="height:170px;"></div>
        <div class="skeleton-dose-card skeleton-shimmer" style="height:170px;"></div>
      </div>

      <div class="modal-backdrop" id="doctor-modal" role="dialog" aria-modal="true" aria-labelledby="doctor-modal-title">
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <h3 id="doctor-modal-title">Add Doctor</h3>
            <button type="button" class="btn-icon" id="btn-close-doctor-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="doctor-form">
            <div class="modal-body">
              <input type="hidden" id="form-doctor-id" />

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-doctor-name">Doctor Name *</label>
                  <input type="text" id="form-doctor-name" class="form-control" placeholder="e.g. Dr. Ananya Rao" minlength="2" maxlength="160" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-doctor-spec">Specialization</label>
                  <input type="text" id="form-doctor-spec" class="form-control" placeholder="e.g. Cardiology" maxlength="120" />
                </div>
              </div>

              <div class="form-group">
                <label class="form-label" for="form-doctor-clinic">Clinic / Hospital</label>
                <input type="text" id="form-doctor-clinic" class="form-control" placeholder="Optional clinic or hospital name" maxlength="180" />
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-doctor-phone">Phone</label>
                  <input type="tel" id="form-doctor-phone" class="form-control" placeholder="+91 ..." maxlength="32" />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-doctor-email">Email</label>
                  <input type="email" id="form-doctor-email" class="form-control" placeholder="clinic@example.com" maxlength="254" />
                </div>
              </div>

              <div class="form-group">
                <label class="form-label" for="form-doctor-address">Address</label>
                <input type="text" id="form-doctor-address" class="form-control" placeholder="Optional street / suite / city" maxlength="300" />
              </div>

              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="form-doctor-notes">Notes</label>
                <textarea id="form-doctor-notes" class="form-control" rows="2" placeholder="Visiting hours or follow-up instructions" maxlength="1000"></textarea>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-doctor">Cancel</button>
              <button type="submit" class="btn btn-primary" id="btn-save-doctor">Save Doctor</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    this.searchQuery = '';
    const modal = document.getElementById('doctor-modal');
    const form = document.getElementById('doctor-form');
    const closeModal = () => modal?.classList.remove('active');

    document.getElementById('btn-open-add-doctor')?.addEventListener('click', () => {
      document.getElementById('doctor-modal-title').textContent = 'Add Doctor';
      form?.reset();
      document.getElementById('form-doctor-id').value = '';
      modal?.classList.add('active');
      document.getElementById('form-doctor-name')?.focus();
    });

    document.getElementById('btn-close-doctor-modal')?.addEventListener('click', closeModal);
    document.getElementById('btn-cancel-doctor')?.addEventListener('click', closeModal);
    modal?.addEventListener('click', e => {
      if (e.target === modal) closeModal();
    });

    let searchTimer;
    document.getElementById('doctor-search-input')?.addEventListener('input', e => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        this.searchQuery = e.target.value.trim();
        this.loadDoctors();
      }, 220);
    });

    form?.addEventListener('submit', async e => {
      e.preventDefault();
      await this.saveDoctor();
    });

    await this.loadDoctors();
  },

  async loadDoctors() {
    const slot = document.getElementById('doctors-list-slot');
    const patientId = api.getActivePatientId();
    const canManage = this.isOwnerPatient();
    if (!slot) return;

    if (!patientId) {
      slot.innerHTML = renderEmptyState({
        iconName: 'users',
        title: 'No Patient Selected',
        description: 'Select an authorized patient under Patients to view prescribing clinicians.',
        actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>',
      });
      return;
    }

    try {
      const res = await api.get('/doctors', {
        patientId,
        search: this.searchQuery,
      });
      const doctors = res.doctors || [];
      this.doctorsCache = doctors;

      if (doctors.length === 0) {
        slot.innerHTML = renderEmptyState({
          iconName: 'stethoscope',
          title: 'No Doctors Recorded',
          description: this.searchQuery
            ? 'No doctors matched your search.'
            : 'Add your prescribing doctors so medicines can link directly to their contact details.',
          actionsHtml: canManage
            ? '<button type="button" id="btn-empty-add-doctor" class="btn btn-primary btn-sm">Add Doctor</button>'
            : '',
        });
        document.getElementById('btn-empty-add-doctor')?.addEventListener('click', () => {
          document.getElementById('btn-open-add-doctor')?.click();
        });
        return;
      }

      slot.innerHTML = doctors.map(d => `
        <div class="med-card">
          <div>
            <div class="med-card-header">
              <div class="med-icon">${icon('stethoscope', 18)}</div>
              ${d.specialization ? `<span class="meta-chip">${escapeHtml(d.specialization)}</span>` : ''}
            </div>
            <div class="med-details" style="margin-top:12px;">
              <h3>${escapeHtml(d.name)}</h3>
              ${d.clinic_hospital ? `<p style="font-weight:500; color:var(--text-secondary); margin-top:4px;">${escapeHtml(d.clinic_hospital)}</p>` : ''}
              ${d.phone ? `<p style="font-size:12.5px; color:var(--text-muted); margin-top:6px;">Phone: ${escapeHtml(d.phone)}</p>` : ''}
              ${d.email ? `<p style="font-size:12.5px; color:var(--text-muted); margin-top:2px;">Email: ${escapeHtml(d.email)}</p>` : ''}
              ${d.address ? `<p style="font-size:12px; color:var(--text-muted); margin-top:4px;">${escapeHtml(d.address)}</p>` : ''}
              ${d.notes ? `<p style="font-size:12px; color:var(--text-secondary); margin-top:8px; border-top:1px solid var(--border-color); padding-top:8px;">${escapeHtml(d.notes)}</p>` : ''}
            </div>
          </div>

          ${canManage ? `
            <div style="display:flex; gap:6px; margin-top:14px;">
              <button type="button" class="btn btn-outline btn-sm btn-edit-doctor" data-id="${escapeHtml(d.id)}" style="flex:1;">${icon('edit', 14)} Edit</button>
              <button type="button" class="btn btn-danger btn-sm btn-delete-doctor" data-id="${escapeHtml(d.id)}">${icon('trash', 14)} Remove</button>
            </div>
          ` : ''}
        </div>
      `).join('');

      if (canManage) {
        slot.querySelectorAll('.btn-edit-doctor').forEach(btn => {
          btn.addEventListener('click', e => this.openEditModal(e.currentTarget.getAttribute('data-id')));
        });
        slot.querySelectorAll('.btn-delete-doctor').forEach(btn => {
          btn.addEventListener('click', e => this.confirmRemove(e.currentTarget.getAttribute('data-id')));
        });
      }
    } catch (err) {
      slot.innerHTML = renderErrorState({
        title: 'Unable to load doctors',
        message: err.message,
        retryId: 'btn-retry-doctors',
      });
      document.getElementById('btn-retry-doctors')?.addEventListener('click', () => this.loadDoctors());
    }
  },

  openEditModal(id) {
    const doctor = this.doctorsCache.find(d => d.id === id);
    if (!doctor) return;

    document.getElementById('doctor-modal-title').textContent = 'Edit Doctor';
    document.getElementById('form-doctor-id').value = doctor.id;
    document.getElementById('form-doctor-name').value = doctor.name || '';
    document.getElementById('form-doctor-spec').value = doctor.specialization || '';
    document.getElementById('form-doctor-clinic').value = doctor.clinic_hospital || '';
    document.getElementById('form-doctor-phone').value = doctor.phone || '';
    document.getElementById('form-doctor-email').value = doctor.email || '';
    document.getElementById('form-doctor-address').value = doctor.address || '';
    document.getElementById('form-doctor-notes').value = doctor.notes || '';
    document.getElementById('doctor-modal')?.classList.add('active');
    document.getElementById('form-doctor-name')?.focus();
  },

  async saveDoctor() {
    const id = document.getElementById('form-doctor-id').value;
    const submitBtn = document.getElementById('btn-save-doctor');
    const payload = {
      name: document.getElementById('form-doctor-name').value.trim(),
      specialization: document.getElementById('form-doctor-spec').value.trim() || null,
      clinic_hospital: document.getElementById('form-doctor-clinic').value.trim() || null,
      phone: document.getElementById('form-doctor-phone').value.trim() || null,
      email: document.getElementById('form-doctor-email').value.trim() || null,
      address: document.getElementById('form-doctor-address').value.trim() || null,
      notes: document.getElementById('form-doctor-notes').value.trim() || null,
    };

    if (submitBtn) submitBtn.disabled = true;
    try {
      if (id) {
        await api.put(`/doctors/${id}`, payload);
        window.app.showToast('Doctor updated.', 'success');
      } else {
        await api.post('/doctors', payload);
        window.app.showToast('Doctor added to directory.', 'success');
      }
      document.getElementById('doctor-modal')?.classList.remove('active');
      await this.loadDoctors();
    } catch (err) {
      window.app.showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  },

  async confirmRemove(id) {
    const doctor = this.doctorsCache.find(d => d.id === id);
    const ok = await openConfirmModal({
      title: 'Remove Doctor',
      message: `Remove ${doctor?.name || 'this doctor'} from your directory? Medicines linked to this doctor will keep their medication and dose history intact.`,
      confirmLabel: 'Remove Doctor',
      danger: true,
    });
    if (!ok) return;

    try {
      await api.delete(`/doctors/${id}`);
      window.app.showToast('Doctor removed. Medicine history preserved.', 'success');
      await this.loadDoctors();
    } catch (err) {
      window.app.showToast(err.message, 'error');
    }
  },
};
