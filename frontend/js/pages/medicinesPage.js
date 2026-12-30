import { api } from '../api.js';
import {
  escapeHtml,
  formatFoodTiming,
  icon,
  openPromptModal,
  renderEmptyState,
  renderErrorState,
  todayLocalIso,
} from '../utils.js';

export const medicinesPage = {
  currentStatus: 'active',
  searchQuery: '',
  prescriptionsCache: [],
  doctorsCache: [],

  async render() {
    return `
      <div class="section-header">
        <div>
          <h2 class="section-title">${icon('pill', 19)} Medicine Management</h2>
          <p class="section-subtitle">Configure prescribed medicines, intake schedules, prescription links, and stock thresholds.</p>
        </div>
        <button type="button" id="btn-open-add-med" class="btn btn-primary">${icon('plus', 15)} Add Medicine</button>
      </div>

      <div class="notice-banner notice-info">
        ${icon('info', 16)}
        <div><strong>Clinical Note:</strong> Enter only dosage instructions prescribed by a licensed clinician. Discontinuing a medicine stops future doses while keeping all history intact.</div>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; gap:14px; margin-bottom:18px; flex-wrap:wrap;">
        <div class="filter-bar" style="margin-bottom:0;">
          <button type="button" class="filter-pill active" data-status="active">Active</button>
          <button type="button" class="filter-pill" data-status="discontinued">Discontinued</button>
          <button type="button" class="filter-pill" data-status="all">All</button>
        </div>

        <div class="search-input-wrap">
          ${icon('search', 15)}
          <input type="text" id="med-search-input" class="form-control" placeholder="Search medicines..." />
        </div>
      </div>

      <div class="medicines-grid" id="medicines-list-slot">
        <div class="skeleton-dose-card skeleton-shimmer" style="height:200px;"></div>
        <div class="skeleton-dose-card skeleton-shimmer" style="height:200px;"></div>
      </div>

      <div class="modal-backdrop" id="med-modal">
        <div class="modal-content" style="max-width:650px;">
          <div class="modal-header">
            <h3 id="med-modal-title">Add Medicine</h3>
            <button type="button" class="btn-icon" id="btn-close-med-modal" aria-label="Close">${icon('x', 16)}</button>
          </div>
          <form id="med-form">
            <div class="modal-body">
              <input type="hidden" id="form-med-id" />

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-name">Generic / Medicine Name *</label>
                  <input type="text" id="form-med-name" class="form-control" placeholder="e.g. Metformin" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-brand">Brand Name (Optional)</label>
                  <input type="text" id="form-med-brand" class="form-control" placeholder="Optional brand" />
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-type">Form *</label>
                  <select id="form-med-type" class="form-select">
                    <option value="tablet">Tablet</option>
                    <option value="capsule">Capsule</option>
                    <option value="syrup">Syrup</option>
                    <option value="injection">Injection</option>
                    <option value="drops">Drops</option>
                    <option value="inhaler">Inhaler</option>
                    <option value="cream">Cream</option>
                    <option value="other">Other</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-dosage">Prescribed Dosage *</label>
                  <input type="text" id="form-med-dosage" class="form-control" placeholder="As printed on prescription" required />
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-frequency">Frequency</label>
                  <select id="form-med-frequency" class="form-select">
                    <option value="once_daily">Once daily</option>
                    <option value="twice_daily">Twice daily</option>
                    <option value="thrice_daily">Three times daily</option>
                    <option value="four_times_daily">Four times daily</option>
                    <option value="custom">Custom</option>
                    <option value="as_needed">As needed</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-food">Food Timing</label>
                  <select id="form-med-food" class="form-select">
                    <option value="after_food">After food</option>
                    <option value="before_food">Before food</option>
                    <option value="with_food">With food</option>
                    <option value="anytime">Anytime</option>
                  </select>
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-units">Units per Intake *</label>
                  <input type="number" id="form-med-units" class="form-control" value="1" min="0.25" step="0.25" required />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-grace">Grace Period (minutes)</label>
                  <input type="number" id="form-med-grace" class="form-control" value="30" min="0" max="720" />
                </div>
              </div>

              <div class="form-row" id="med-stock-fields-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-stock">Initial Stock</label>
                  <input type="number" id="form-med-stock" class="form-control" value="0" min="0" />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-threshold">Low-Stock Threshold</label>
                  <input type="number" id="form-med-threshold" class="form-control" value="10" min="0" />
                </div>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-start">Start Date</label>
                  <input type="date" id="form-med-start" class="form-control" value="${todayLocalIso()}" />
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-end">End Date (Optional)</label>
                  <input type="date" id="form-med-end" class="form-control" />
                </div>
              </div>

              <div class="form-group">
                <label class="form-label" for="form-med-times">Daily Scheduled Times (24-hour HH:MM, comma separated)</label>
                <input type="text" id="form-med-times" class="form-control" placeholder="08:00, 20:00" value="08:00" />
                <span class="form-hint">Leave empty only for as-needed medications.</span>
              </div>

              <div class="form-row">
                <div class="form-group">
                  <label class="form-label" for="form-med-doctor-id">Directory Doctor (Optional)</label>
                  <select id="form-med-doctor-id" class="form-select">
                    <option value="">Not linked</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="form-med-doctor">Prescribing Doctor Name</label>
                  <input type="text" id="form-med-doctor" class="form-control" placeholder="Optional override" />
                </div>
              </div>

              <div class="form-group">
                <label class="form-label" for="form-med-rx">Linked Prescription (Optional)</label>
                <select id="form-med-rx" class="form-select">
                  <option value="">None</option>
                </select>
              </div>

              <div class="form-group" style="margin-bottom:0;">
                <label class="form-label" for="form-med-instructions">Additional Instructions</label>
                <textarea id="form-med-instructions" class="form-control" rows="2" placeholder="Copy directly from the prescription label"></textarea>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" id="btn-cancel-med">Cancel</button>
              <button type="submit" class="btn btn-primary" id="btn-save-med">Save Medicine</button>
            </div>
          </form>
        </div>
      </div>
    `;
  },

  async init() {
    const modal = document.getElementById('med-modal');
    const form = document.getElementById('med-form');
    const closeModal = () => modal?.classList.remove('active');

    document.getElementById('btn-open-add-med')?.addEventListener('click', () => {
      document.getElementById('med-modal-title').textContent = 'Add Medicine';
      form?.reset();
      document.getElementById('form-med-id').value = '';
      document.getElementById('form-med-start').value = todayLocalIso();
      document.getElementById('med-stock-fields-row').style.display = 'grid';
      modal?.classList.add('active');
    });

    document.getElementById('btn-close-med-modal')?.addEventListener('click', closeModal);
    document.getElementById('btn-cancel-med')?.addEventListener('click', closeModal);

    document.querySelectorAll('.filter-pill').forEach(pill => {
      pill.addEventListener('click', e => {
        document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
        e.currentTarget.classList.add('active');
        this.currentStatus = e.currentTarget.getAttribute('data-status');
        this.loadMedicines();
      });
    });

    let searchTimer;
    document.getElementById('med-search-input')?.addEventListener('input', e => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        this.searchQuery = e.target.value.trim();
        this.loadMedicines();
      }, 220);
    });

    document.getElementById('form-med-doctor-id')?.addEventListener('change', e => {
      const selected = this.doctorsCache.find(d => d.id === e.currentTarget.value);
      const docNameInput = document.getElementById('form-med-doctor');
      if (selected && docNameInput && !docNameInput.value.trim()) {
        docNameInput.value = selected.name;
      }
    });

    form?.addEventListener('submit', async e => {
      e.preventDefault();
      await this.saveMedicine();
    });

    await Promise.all([
      this.loadPrescriptionsDropdown(),
      this.loadDoctorsDropdown(),
      this.loadMedicines(),
    ]);

    const pendingEditId = sessionStorage.getItem('meditrack_edit_med');
    if (pendingEditId) {
      sessionStorage.removeItem('meditrack_edit_med');
      await this.openEditModal(pendingEditId);
    }
  },

  async loadDoctorsDropdown() {
    const sel = document.getElementById('form-med-doctor-id');
    const patientId = api.getActivePatientId();
    if (!sel || !patientId) return;
    try {
      const res = await api.get('/doctors', { patientId });
      const doctors = res.doctors || [];
      this.doctorsCache = doctors;
      sel.innerHTML = `<option value="">Not linked</option>${doctors.map(d =>
        `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}${d.specialization ? ` (${escapeHtml(d.specialization)})` : ''}</option>`
      ).join('')}`;
    } catch {
      // Non-blocking
    }
  },

  async loadPrescriptionsDropdown() {
    const sel = document.getElementById('form-med-rx');
    const patientId = api.getActivePatientId();
    if (!sel || !patientId) return;
    try {
      const res = await api.get('/prescriptions', { patientId });
      const active = (res.prescriptions || []).filter(p => p.status !== 'revoked');
      this.prescriptionsCache = active;
      sel.innerHTML = `<option value="">None</option>${active.map(p =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.doctor_name ? `Dr. ${p.doctor_name}` : p.file_name || 'Prescription')} (${escapeHtml(p.prescription_date)})</option>`
      ).join('')}`;
    } catch {
      // Non-blocking
    }
  },

  async loadMedicines() {
    const slot = document.getElementById('medicines-list-slot');
    const patientId = api.getActivePatientId();
    if (!slot) return;

    if (!patientId) {
      slot.innerHTML = renderEmptyState({
        iconName: 'users',
        title: 'No Patient Selected',
        description: 'Select an authorized patient under Patients to manage medicines.',
        actionsHtml: '<a href="#patients" class="btn btn-primary btn-sm">Open Patients</a>',
      });
      return;
    }

    try {
      const res = await api.get('/medicines', {
        patientId,
        status: this.currentStatus,
        search: this.searchQuery,
      });
      const medicines = res.medicines || [];

      if (medicines.length === 0) {
        slot.innerHTML = renderEmptyState({
          iconName: 'pill',
          title: 'No Medicines Found',
          description: this.searchQuery
            ? 'No medicines matched your search filter.'
            : 'Add your first prescribed medicine to build a daily schedule.',
          actionsHtml: '<button type="button" id="btn-empty-add-med" class="btn btn-primary btn-sm">Add Medicine</button>',
        });
        document.getElementById('btn-empty-add-med')?.addEventListener('click', () => {
          document.getElementById('btn-open-add-med')?.click();
        });
        return;
      }

      slot.innerHTML = medicines.map(m => {
        const isDiscontinued = m.status === 'discontinued';
        const inv = Array.isArray(m.medicine_inventory) ? (m.medicine_inventory[0] || {}) : (m.medicine_inventory || {});
        const activeScheds = (m.medication_schedules || []).filter(s => s.is_active !== false);
        const timesStr = activeScheds.map(s => s.scheduled_time.slice(0, 5)).join(', ') || 'No active schedule';
        const stock = inv.current_stock !== undefined ? inv.current_stock : '—';
        const isLow = inv.current_stock !== undefined && Number(inv.current_stock) <= Number(inv.low_stock_threshold);

        return `
          <div class="med-card" style="${isDiscontinued ? 'opacity:0.78;' : ''}">
            <div>
              <div class="med-card-header">
                <div class="med-icon">${icon('pill', 18)}</div>
                <span class="status-badge status-${escapeHtml(m.status)}">${escapeHtml(m.status)}</span>
              </div>

              <div class="med-details" style="margin-top:12px;">
                <h3><a href="#medicine/${escapeHtml(m.id)}">${escapeHtml(m.name)}</a></h3>
                ${m.brand_name ? `<p style="font-weight:600; color:var(--primary-600); font-size:12.5px;">${escapeHtml(m.brand_name)}</p>` : ''}
                <p style="margin-top:6px;">${escapeHtml(m.prescribed_dosage)} • ${escapeHtml(formatFoodTiming(m.food_timing))}</p>
                <p style="font-size:12px; color:var(--text-muted); margin-top:4px;">${icon('clock', 13)} ${escapeHtml(timesStr)}</p>
                ${(m.doctors?.name || m.prescribing_doctor_name) ? `<p style="font-size:12px; color:var(--text-muted); margin-top:2px;">Prescriber: ${escapeHtml(m.doctors?.name || m.prescribing_doctor_name)}</p>` : ''}
                ${isDiscontinued && m.discontinuation_reason ? `<p style="font-size:12px; color:var(--status-missed-text); margin-top:6px;">Reason: ${escapeHtml(m.discontinuation_reason)}</p>` : ''}
              </div>
            </div>

            <div>
              <div class="med-stock-status">
                <span>Stock: <strong>${escapeHtml(stock)}</strong> ${escapeHtml(inv.unit_name || 'units')}</span>
                ${isLow ? '<span class="stock-tag-low">Low stock</span>' : '<span class="stock-tag-good">In stock</span>'}
              </div>

              <div style="display:flex; gap:6px; margin-top:12px; flex-wrap:wrap;">
                <a href="#medicine/${escapeHtml(m.id)}" class="btn btn-secondary btn-sm" style="flex:1;">${icon('eye', 14)} Details</a>
                ${!isDiscontinued ? `
                  <button type="button" class="btn btn-outline btn-sm btn-edit-med" data-id="${escapeHtml(m.id)}">${icon('edit', 14)} Edit</button>
                  <button type="button" class="btn btn-danger btn-sm btn-discontinue-med" data-id="${escapeHtml(m.id)}">Stop</button>
                ` : ''}
              </div>
            </div>
          </div>
        `;
      }).join('');

      slot.querySelectorAll('.btn-edit-med').forEach(btn => {
        btn.addEventListener('click', e => this.openEditModal(e.currentTarget.getAttribute('data-id')));
      });
      slot.querySelectorAll('.btn-discontinue-med').forEach(btn => {
        btn.addEventListener('click', e => this.promptDiscontinue(e.currentTarget.getAttribute('data-id')));
      });
    } catch (err) {
      slot.innerHTML = renderErrorState({
        title: 'Unable to load medicines',
        message: err.message,
        retryId: 'btn-retry-meds',
      });
      document.getElementById('btn-retry-meds')?.addEventListener('click', () => this.loadMedicines());
    }
  },

  async openEditModal(id) {
    try {
      const res = await api.get(`/medicines/${id}`);
      const m = res.medicine;
      const activeSchedules = (m.medication_schedules || []).filter(s => s.is_active !== false);
      const timesStr = activeSchedules.map(s => s.scheduled_time.slice(0, 5)).join(', ');

      document.getElementById('med-modal-title').textContent = 'Edit Medicine';
      document.getElementById('form-med-id').value = m.id;
      document.getElementById('form-med-name').value = m.name || '';
      document.getElementById('form-med-brand').value = m.brand_name || '';
      document.getElementById('form-med-type').value = m.medicine_type || 'tablet';
      document.getElementById('form-med-dosage').value = m.prescribed_dosage || '';
      document.getElementById('form-med-frequency').value = m.frequency || 'once_daily';
      document.getElementById('form-med-food').value = m.food_timing || 'after_food';
      document.getElementById('form-med-units').value = m.units_per_intake || 1;
      document.getElementById('form-med-grace').value = activeSchedules[0]?.grace_period_minutes ?? 30;
      document.getElementById('form-med-start').value = m.start_date || todayLocalIso();
      document.getElementById('form-med-end').value = m.end_date || '';
      document.getElementById('form-med-times').value = timesStr;
      document.getElementById('form-med-doctor-id').value = m.doctor_id || '';
      document.getElementById('form-med-doctor').value = m.prescribing_doctor_name || '';
      document.getElementById('form-med-rx').value = m.prescription_id || '';
      document.getElementById('form-med-instructions').value = m.additional_instructions || '';
      document.getElementById('med-stock-fields-row').style.display = 'none';

      document.getElementById('med-modal')?.classList.add('active');
    } catch (err) {
      window.app.showToast(err.message, 'error');
    }
  },

  async saveMedicine() {
    const id = document.getElementById('form-med-id').value;
    const units = Number(document.getElementById('form-med-units').value);
    const grace = Number(document.getElementById('form-med-grace').value || 30);
    const timesRaw = document.getElementById('form-med-times').value.trim();
    const times = timesRaw ? timesRaw.split(',').map(t => t.trim()).filter(Boolean) : [];
    const schedules = times.map(t => ({
      scheduled_time: t.length === 5 ? `${t}:00` : t,
      dose_quantity: units,
      grace_period_minutes: grace,
    }));

    const payload = {
      name: document.getElementById('form-med-name').value.trim(),
      brand_name: document.getElementById('form-med-brand').value.trim() || null,
      medicine_type: document.getElementById('form-med-type').value,
      prescribed_dosage: document.getElementById('form-med-dosage').value.trim(),
      frequency: document.getElementById('form-med-frequency').value,
      food_timing: document.getElementById('form-med-food').value,
      units_per_intake: units,
      start_date: document.getElementById('form-med-start').value || undefined,
      end_date: document.getElementById('form-med-end').value || null,
      doctor_id: document.getElementById('form-med-doctor-id').value || null,
      prescribing_doctor_name: document.getElementById('form-med-doctor').value.trim() || null,
      prescription_id: document.getElementById('form-med-rx').value || null,
      additional_instructions: document.getElementById('form-med-instructions').value.trim() || null,
      schedules,
    };

    if (!id) {
      payload.patientId = api.getActivePatientId();
      payload.initial_stock = Number(document.getElementById('form-med-stock').value || 0);
      payload.low_stock_threshold = Number(document.getElementById('form-med-threshold').value || 10);
    }

    try {
      if (id) {
        await api.put(`/medicines/${id}`, payload);
        window.app.showToast('Medicine updated.', 'success');
      } else {
        await api.post('/medicines', payload);
        window.app.showToast('Medicine added and schedule synced.', 'success');
      }
      document.getElementById('med-modal')?.classList.remove('active');
      await this.loadMedicines();
    } catch (err) {
      window.app.showToast(err.message, 'error');
    }
  },

  async promptDiscontinue(id) {
    const resPrompt = await openPromptModal({
      title: 'Discontinue Medicine',
      message: 'Future scheduled doses will stop immediately. All historical records will be preserved.',
      label: 'Clinical reason',
      placeholder: 'e.g. Course completed or switched by doctor',
      confirmLabel: 'Discontinue Medicine',
      danger: true,
    });
    if (!resPrompt) return;

    try {
      await api.post(`/medicines/${id}/discontinue`, { reason: resPrompt.value });
      window.app.showToast('Medicine discontinued safely.', 'success');
      await this.loadMedicines();
    } catch (err) {
      window.app.showToast(err.message, 'error');
    }
  },
};
